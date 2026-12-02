// 引擎层：监控循环 + 策略引擎
// 对应原 Go 项目 internal/engine/engine.go
// 纯函数策略 + 阿里云调用 + 幂等 + 通知 Outbox

import type { Account } from '../provider/aliyun';
import * as aliyun from '../provider/aliyun';
import * as store from '../store/store';
import { buildBodies, deliverEvent, hasActiveChannel, statusDot, type NotificationEvent, type NotifyConfig } from '../notify/service';
import { newToken, type Env } from '../security/security';
import { cyclePhase, dueWithin, intervalBucket, inTimeRange, localCycle, toZone, windowOver, zoneFields, type CyclePhase } from './time';

// 状态常量（与原 Go 项目一致）
const StatusStarting = 'Starting';
const StatusStopping = 'Stopping';
const StatusStopped = 'Stopped';
const StatusRunning = 'Running';
const StatusUnknown = 'Unknown';

// 定时开关机命中窗口（2 小时）：容忍外部 cron 延迟，幂等键保证一天只执行一次
const SCHEDULE_WINDOW_MS = 2 * 60 * 60 * 1000;

// P1-8：账单下次该刷新的时刻（按账号）。进程内状态，isolate 回收后自然回退到
// 「读一次缓存快照判断」，不会因此丢刷新，只是多一次读。账单不是毫秒级数据，
// 进程内记录不会造成跨实例不一致的问题（各实例各自按 TTL 刷新，结果都写同一份缓存）。
const billNextRefreshAt = new Map<number, number>();

export function masked(accessKeyId: string): string {
  return accessKeyId.length <= 7 ? accessKeyId + '***' : accessKeyId.slice(0, 7) + '***';
}

/**
 * 日志/告警里标识「这条记录属于哪个账号」的短标签：`备注（或账号名）｜脱敏 AK`。
 *
 * 为什么需要：日志里原本只写脱敏 AccessKeyId（如 `LTAI5tE***`），多个账号的前 7 位
 * 往往相同或极难分辨，于是「保活」「定时」「阈值」等日志在列表里长得一模一样，
 * 用户无法判断某条记录属于哪个账号——尤其是保活日志，一行一条、按账号混在一起时
 * 完全无法区分。反过来只写备注也不行：备注是用户自定义的、可能重复或为空，
 * 且丢失了与阿里云控制台对照的锚点。故两者都给，备注为空时回退账号名，
 * 再为空才退化为纯脱敏 AK（与历史日志观感一致）。
 */
export function accountTag(account: Pick<Account, 'accessKeyId' | 'remark' | 'name'>): string {
  // 先 trim 再判空：备注为纯空白（'   '）时若不 trim 会被当成有效标签，
  // 结果是「空白｜LTAIxxx」——既没有区分度，又丢掉了账号名兜底。
  const label = String(account.remark ?? '').trim() || String(account.name ?? '').trim();
  const id = masked(account.accessKeyId);
  return label ? `${label}｜${id}` : id;
}

// 停机模式解析：账号级设置优先于系统全局设置（等价原项目 resolveShutdownMode）
export function resolveShutdownMode(account: Account, config: store.Config): string {
  if (account.shutdownMode === 'KeepCharging' || account.shutdownMode === 'StopCharging') {
    return account.shutdownMode;
  }
  return config.shutdownMode === 'StopCharging' ? 'StopCharging' : 'KeepCharging';
}

function usagePercent(traffic: number, maxTraffic: number): number {
  if (maxTraffic <= 0) return 0;
  return Math.round((traffic / maxTraffic) * 10000) / 100;
}

/**
 * P2-1：保活是否对该账号生效 —— 全局开关 AND 账号级未关。
 * 这个表达式原本在 5 处各写一遍（其中 summary 里的 keepAliveBlocked 与 keepAliveOn
 * 是完全相同的表达式），语义一旦要调整就得同步改 5 处。收敛成单一函数。
 * 账号级保活是「收窄」开关：全局开着、账号关掉时保活完全不执行。
 */
export function isKeepAliveOn(config: { keepAlive: boolean }, account: Account): boolean {
  return config.keepAlive && account.keepAlive !== false;
}

/**
 * P2-2：账号的定时运行区间（带默认值兜底），供定时/保活/补偿共用。
 * 原 keepAliveWindowOk 用的是**未兜底**的 account.startTime/stopTime，
 * 而其他几处都写了 || '08:00' / || '23:00'。于是只填了开机时间、没填关机时间的账号，
 * inTimeRange(current, '08:00', '') 恒为 false（inTimeRange 对空串直接返回 false），
 * 保活被永久静默跳过 —— 且因为跳过路径当时不写日志，用户完全无从察觉。
 */
export function scheduleWindow(account: Account): { start: string; stop: string } {
  return { start: account.startTime || '08:00', stop: account.stopTime || '23:00' };
}

/**
 * 保活是否处于「允许运行」时段。返回 `''` 表示允许，否则返回人类可读的拦截原因。
 *
 * 规则（与用户诉求一致：**只有该开机的状态才保活**）：
 *  - 每日定时 → 落在 start~stop 运行窗口内；
 *  - N 天循环 → 处于开机相位（且已过基准时间、参数合法）；
 *  - 两种定时都没开 → 常开语义，任何时刻停止都该拉起。
 *
 * 为什么要抽成纯函数：这段判定原先只写在 processAccount 里，而 summary 展示
 * 「保活开/关」时看不到窗口与相位，于是界面出现「循环关机 + 保活开」这种自相矛盾的组合
 * ——用户据此以为保活会在关机相位把机器拉起来。判定与展示必须同源。
 */
export function keepAliveWindowReason(account: Account, hhmm: string, cycle: CyclePhase | null): string {
  if (account.scheduleEnabled) {
    const win = scheduleWindow(account);
    return inTimeRange(hhmm, win.start, win.stop) ? '' : '当前不在运行窗口内';
  }
  if (account.cycleEnabled) {
    if (!cycle || !cycle.started) return '循环参数未生效（基准时间未到或非法）';
    return cycle.on ? '' : '当前处于循环关机相位';
  }
  return '';
}

function transient(status: string): boolean {
  return status === StatusStarting || status === StatusStopping || status === 'Pending' || status === StatusUnknown;
}

/** 事件类型标识（B1）：与 newEvent 的 type 入参保持一致 */
export type NotifyEventType = 'threshold' | 'keepalive' | 'status' | 'manual_control' | 'schedule' | 'daily';

/**
 * 事件级通知开关（B1）：把「这类事件要不要发」收敛到一处判断。
 *
 * 为什么集中：散在各处写 `if`，新增事件时必然漏判，且与前端开关对不上号
 * （前端加了勾选框、后端没读，用户会认为开关坏了）。
 *
 * 复用既有键的取舍：status / manual_control 共用 enableStatusChangeNotify，
 * schedule 共用 enableScheduleMail —— 这两组在改造前就是同一语义，
 * 再拆一个新键会造成「两个开关控制一件事」的漂移风险。
 */
export function shouldNotify(config: store.Config, type: NotifyEventType): boolean {
  switch (type) {
    case 'threshold': return config.notifyOnThreshold;
    case 'keepalive': return config.notifyOnKeepalive;
    case 'status': return config.enableStatusChangeNotify;
    case 'manual_control': return config.enableStatusChangeNotify;
    case 'schedule': return config.enableScheduleMail;
    case 'daily': return config.notifyOnDaily;
    default: return true;
  }
}

// 地域 ID → 中文名（用于通知变量「地区」）
const REGION_NAMES: Record<string, string> = {
  'cn-hangzhou': '华东1（杭州）', 'cn-shanghai': '华东2（上海）', 'cn-beijing': '华北2（北京）',
  'cn-shenzhen': '华南1（深圳）', 'cn-qingdao': '华北1（青岛）', 'cn-zhangjiakou': '华北3（张家口）',
  'cn-huhehaote': '华北5（呼和浩特）', 'cn-wulanchabu': '华北6（乌兰察布）', 'cn-chengdu': '西南1（成都）',
  'cn-hongkong': '中国香港', 'ap-southeast-1': '新加坡', 'ap-southeast-2': '澳大利亚（悉尼）',
  'ap-southeast-3': '马来西亚（吉隆坡）', 'ap-southeast-5': '印度尼西亚（雅加达）', 'ap-northeast-1': '日本（东京）',
  'ap-northeast-2': '韩国（首尔）', 'ap-south-1': '印度（孟买）', 'us-west-1': '美国（硅谷）',
  'us-east-1': '美国（弗吉尼亚）', 'eu-west-1': '英国（伦敦）', 'eu-central-1': '德国（法兰克福）',
  'me-east-1': '阿联酋（迪拜）',
};

// 构造通知变量上下文：账号/地域/实例/时间/流量/金额等，供自定义模板渲染
function accountVars(
  account: Account,
  config: store.Config,
  ctx: { traffic: number; status: string; percentage: number; now: Date; timezone: string; balance: string; cost: string },
): Record<string, string> {
  const remaining = Math.max(0, account.maxTraffic - ctx.traffic);
  const fmtTime = (d: Date, tz: string) => {
    try {
      return d.toLocaleString('zh-CN', { timeZone: tz || 'Asia/Shanghai' });
    } catch { return d.toISOString(); }
  };
  return {
    '账号': masked(account.accessKeyId),
    '机器名': account.remark || account.name || '',
    '备注': account.remark || '',
    '地区': REGION_NAMES[account.regionId] || account.regionId || '',
    '地域ID': account.regionId || '',
    '实例': account.instanceId || '',
    '停机模式': resolveShutdownMode(account, config) === 'StopCharging' ? '节省停机' : '普通停机',
    // P2-2：展示值也走同一兜底，避免「界面显示空」与「判定按 08:00 算」不一致
    '定时模式': account.cycleEnabled ? 'N天循环' : (account.scheduleEnabled ? '每日定时' : '未启用'),
    '开机时间': account.cycleEnabled ? `循环模式（每 ${account.cycleDays || 10} 天交替）` : (account.scheduleEnabled ? scheduleWindow(account).start : '未启用'),
    '关机时间': account.cycleEnabled ? `循环模式（每 ${account.cycleDays || 10} 天交替）` : (account.scheduleEnabled ? scheduleWindow(account).stop : '未启用'),
    '循环基准时间': account.cycleEnabled ? (account.cycleAnchor || '') : '',
    '循环周期(天)': account.cycleEnabled ? String(account.cycleDays || 10) : '',
    '循环初始状态': account.cycleEnabled ? (account.cycleStartOn === false ? '关机' : '开机') : '',
    '已用流量': `${ctx.traffic.toFixed(2)} GB`,
    '流量上限': `${account.maxTraffic.toFixed(2)} GB`,
    '剩余流量': `${remaining.toFixed(2)} GB`,
    '使用率': `${ctx.percentage.toFixed(2)}%`,
    '阈值': `${config.trafficThreshold}%`,
    '实例状态': ctx.status,
    '账户余额': ctx.balance,
    '使用金额': ctx.cost,
    '时间': fmtTime(ctx.now, ctx.timezone),
    '时区': ctx.timezone || 'Asia/Shanghai',
  };
}

function newEvent(
  eventType: string,
  title: string,
  summary: string,
  accountId: number,
  fields: Record<string, string>,
): NotificationEvent {
  return { id: newToken(18), type: eventType, title, summary, accountId, fields, createdAt: new Date().toISOString() };
}

export interface MonitorResult {
  accountId: number;
  message: string;
  actions: string[];
  // 本轮是否真的刷新了阿里云数据（用于周期级心跳汇总，区分"空转"与"有效监控"）
  refreshed: boolean;
  status: string;
  statusChanged: boolean;
}

// 处理单个账号的监控，等价 processAccount()
// preloadedConfig：批量监控时复用已读取的配置，避免每个账号重复读 D1 + 解密
export async function processAccount(
  env: Env,
  account: Account,
  force = false,
  preloadedConfig?: store.Config,
): Promise<MonitorResult> {
  const config = preloadedConfig ?? await store.getConfig(env);
  const actions: string[] = [];
  let statusChangedBySchedule = false;
  const now = new Date();
  // 配置时区的“墙钟”时间（对齐原项目 time.Now().In(config.Timezone)）
  const local = toZone(now, config.timezone);
  const localFields = zoneFields(now, config.timezone);

  // 记录进入本轮时的实例状态，用于后面「状态变化」检测与通知。
  // 注意：不要在本函数内直接修改 account.instanceStatus，否则会把后续判断基准破坏掉。
  const previousStatus = account.instanceStatus;

  // 当前配置时区墙钟 HH:mm（定时/保活/补偿共用）
  const hhmm = `${String(localFields.hour).padStart(2, '0')}:${String(localFields.minute).padStart(2, '0')}`;

  // 「基准时间 + N 天循环开关机」当前相位（未启用则为 null）。
  // 与每日定时互斥（服务端在写入时保证不会同时开启），故两者最多只有一个生效。
  // 相位按配置时区判定，与每日定时「按配置时区开关机」语义一致。
  // 首个相位的状态由账号配置决定（cycleStartOn，缺省开机）；只给「基准时间 + N 天」
  // 无法定义循环从哪个状态起步，必须有这个显式初始状态。
  const cycle: CyclePhase | null = account.cycleEnabled
    ? cyclePhase(now, config.timezone, account.cycleAnchor, account.cycleDays, account.cycleStartOn !== false)
    : null;

  // 定时开关机
  // 命中窗口放宽到 2 小时：外部 cron（GitHub Actions 等）常有数分钟到数十分钟延迟，
  // 窗口过窄会整天错过；action_events 幂等键（含日期）保证同一天只执行一次
  // P1-1：两个动作必须互斥。窗口宽达 2 小时，若 start/stop 间隔 ≤ 2h（如误配 08:00 / 09:00），
  // 两个独立 if 会在同一轮内先 start 再 stop —— 实例被反复启停，且多耗 4~6 个 subrequest、
  // 触发阿里云 Throttling.User；幂等键带 action，两个键都算新键，幂等拦不住。
  // 故：本轮已成功执行了定时开机，就不再执行定时关机（关机留给下一轮窗口）。
  if (account.scheduleEnabled) {
    let scheduleActed = false;
    if (dueWithin(local, account.startTime, SCHEDULE_WINDOW_MS)) {
      scheduleActed = await executeScheduledAction(env, config, account, 'start', now);
      if (scheduleActed) actions.push('scheduled_start');
    }
    if (!scheduleActed && dueWithin(local, account.stopTime, SCHEDULE_WINDOW_MS)) {
      scheduleActed = await executeScheduledAction(env, config, account, 'stop', now);
      if (scheduleActed) actions.push('scheduled_stop');
    }
    statusChangedBySchedule = scheduleActed;
  }

  // 刷新频率判断
  let interval = config.apiInterval * 1000;
  if (transient(previousStatus)) interval = 60 * 1000;
  const updatedAt = account.updatedAt ? new Date(account.updatedAt).getTime() : 0;
  const due = force || updatedAt === 0 || Date.now() - updatedAt >= interval || localFields.minute === 0 || statusChangedBySchedule;

  let traffic = account.trafficUsed;
  let status = account.instanceStatus;
  if (due) {
    const [trafficResult, statusResult] = await Promise.allSettled([
      aliyun.getTraffic(account, account.accessKeySecret),
      aliyun.getInstanceStatus(account, account.accessKeySecret),
    ]);
    if (trafficResult.status === 'fulfilled') {
      traffic = trafficResult.value;
    } else {
      await store.addLog(env, 'error', `流量查询失败 [${accountTag(account)}]: ${trafficResult.reason}`);
    }
    if (statusResult.status === 'fulfilled' && statusResult.value) {
      status = statusResult.value;
    } else {
      await store.addLog(env, 'error', `实例状态查询失败 [${accountTag(account)}]: ${statusResult.status === 'rejected' ? statusResult.reason : ''}`);
    }
    if (statusChangedBySchedule) {
      if (actions.includes('scheduled_start')) status = StatusStarting;
      else if (actions.includes('scheduled_stop')) status = StatusStopping;
    }
    // 合并成一个 batch 写入：updateRuntime + addTrafficStat 原为两次独立 run()（2 个 subrequest），
    // 现在合成 writeRuntimeBatch（1 个 subrequest）。仅当流量查询成功才落流量采样。
    await store.writeRuntimeBatch(
      env, account.id, traffic, status, new Date().toISOString(),
      trafficResult.status === 'fulfilled', now.toISOString(),
    );
  }

  // 阈值判断
  const percentage = usagePercent(traffic, account.maxTraffic);
  const overThreshold = percentage >= config.trafficThreshold;
  const thresholdKey = `threshold:${account.id}:active`;
  // 读取账单缓存（余额/月度金额），供通知变量使用（未开启账单功能时为空）。
  // 关键：改成懒加载——只有真正要发通知（阈值/保活/状态变化）时才读，且只读一次。
  // 此前这里无条件读 2 次/账号/轮，而 accountVars 只在少数分支被调用，绝大多数轮次读完就丢，
  // 5 账号下叠加后最坏轮次会撞 Free 计划 50 subrequest 上限（详见第二轮审查 P0-R1）。
  let billingText: { balance: string; cost: string } | null = null;
  async function peekBillingText(): Promise<{ balance: string; cost: string }> {
    if (!config.enableBilling) return { balance: '', cost: '' };
    if (billingText) return billingText; // 已读过，同一轮内复用
    billingText = { balance: '', cost: '' };
    try {
      // P0-T1：改为一次查询取回 balance + instance_bill 两个 kind（billingSnapshot），
      // 替代两次独立 billingCache()，通知轮次每账号省 1 个 subrequest（详见第三轮审查）。
      const snap = await store.billingSnapshot<{ amount?: number; currency?: string; totalCost?: number }>(
        env, account.id, { balance: '', instance_bill: localCycle(now, config.timezone) }, 6);
      if (snap.balance?.hit && snap.balance.value) {
        billingText.balance = `${snap.balance.value.amount} ${snap.balance.value.currency || ''}`.trim();
      }
      if (snap.instance_bill?.hit && snap.instance_bill.value) {
        billingText.cost = `${snap.instance_bill.value.totalCost}`;
      }
    } catch { /* 账单读取失败不影响通知，保持空串 */ }
    return billingText;
  }
  // 阈值去抖键：只在「本次确实刷新过数据」的周期清理。
  // 未刷新数据的周期里阈值状态不可能变化，无条件 DELETE 纯属浪费 D1 操作。
  if (!overThreshold && due) {
    await store.deleteActionEvent(env, thresholdKey);
  }
  if (overThreshold && due) {
    const recorded = await store.recordActionEvent(env, thresholdKey, account.id, 'threshold', 'detected', `${percentage.toFixed(2)}%`);
    if (recorded) {
      if (config.thresholdAction === 'stop_and_notify' && status !== StatusStopped && status !== StatusStopping) {
        try {
          await aliyun.controlInstance(account, account.accessKeySecret, 'stop', resolveShutdownMode(account, config));
          status = StatusStopping;
          await store.updateRuntime(env, account.id, traffic, status, new Date().toISOString());
          actions.push('threshold_stop');
        } catch (err) {
          await store.deleteActionEvent(env, thresholdKey);
          await store.addLog(env, 'error', `阈值停机失败 [${accountTag(account)}]: ${err}`);
        }
      }
      const summary = `账号 ${accountTag(account)} 的流量使用率达到 ${percentage.toFixed(2)}%。`;
      // 关掉该事件的通知开关时，**止损动作与日志照常执行**：
      // 开关管的是"要不要打扰我"，不是"要不要保护流量"。
      if (shouldNotify(config, 'threshold')) {
        const vars = accountVars(account, config, {
          traffic, status, percentage, now,
          timezone: config.timezone,
          ...(await peekBillingText()),
        });
        const event = newEvent('threshold', '流量阈值告警', summary, account.id, {
          ...vars,
          '当前流量': `${traffic.toFixed(2)} GB`,
          '设定阈值': `${config.trafficThreshold}%`,
        });
        await store.addOutbox(env, 'notify', event);
      }
      await store.addLog(env, 'warning', summary);
    }
  }

  // 错过窗口补偿：关机窗口内没有任何触发源成功执行时（外部触发断档、服务重启等），
  // 恢复后的第一轮监控把漏掉的定时关机补上——否则实例会一直运行，持续产生费用。
  // 触发条件（全部满足）：定时启用、当前不在运行窗口、实例仍在 Running、今天关机窗口已结束。
  // 幂等：复用与窗口内执行相同的 action_events 键（schedule:{id}:{date}:stop:{stopTime}），
  // 窗口内已成功执行过则此处直接跳过；补偿执行失败会删键、下轮自动重试。
  // 语义说明：定时启用时，窗口外的 Running 实例一律会被关回（含手动开机的场景）；
  // 跨天后不再追溯（隔天仍 Running 视为手动/保活意图）。
  if (account.scheduleEnabled && !statusChangedBySchedule && status === StatusRunning) {
    const win = scheduleWindow(account); // P2-2：统一兜底，避免空串让窗口判断恒假
    if (!inTimeRange(hhmm, win.start, win.stop)
        && windowOver(localFields, win.stop, SCHEDULE_WINDOW_MS)) {
      const changed = await executeScheduledAction(env, config, account, 'stop', now);
      if (changed) {
        actions.push('scheduled_stop_compensated');
        // 只改局部变量 status：account 是调用方持有的共享对象（config.accounts 同一引用），
        // 写它会污染 runMonitorCycle 批次间状态。
        status = StatusStopping;
        statusChangedBySchedule = true;
        await store.updateRuntime(env, account.id, traffic, status, new Date().toISOString());
        await store.addLog(env, 'warning', `定时关机窗口曾被错过，已补偿执行关机 [${accountTag(account)}]`);
      }
    }
  }

  // 错过窗口补偿（开机方向，与上面的关机补偿对称）：开机窗口（start ± 2h）内没有任何
  // 成功执行（窗口内监控断档、部署重启、指令失败等），而当前已处于运行窗口内、
  // 实例仍是 Stopped —— 说明今天该开的开没开，补发开机指令，
  // 否则按量付费实例会一直停机，用户购买的时间窗白白浪费一整天。
  // 幂等：复用与窗口内执行相同的 action_events 键（schedule:{id}:{date}:start:{startTime}）。
  //   今天窗口内已成功开过机的（含之后被手动关机的场景）键已存在，recordActionEvent
  //   返回 false，不会违背用户手动关机的意图重复拉起；补偿失败会删键、下轮自动重试。
  // 跨天窗口（如 16:00–02:00）的凌晨段不补偿：开机窗口属于昨天，日期归属复杂且价值低，
  // 交由保活兜底；此处只在「今天的开机窗口已过、且仍在今天窗口内」时补。
  if (account.scheduleEnabled && !statusChangedBySchedule && status === StatusStopped) {
    const win = scheduleWindow(account); // P2-2：统一兜底，避免空串让窗口判断恒假
    if (inTimeRange(hhmm, win.start, win.stop)
        && !dueWithin(local, win.start, SCHEDULE_WINDOW_MS)
        && windowOver(localFields, win.start, SCHEDULE_WINDOW_MS)) {
      const changed = await executeScheduledAction(env, config, account, 'start', now);
      if (changed) {
        actions.push('scheduled_start_compensated');
        status = StatusStarting;
        statusChangedBySchedule = true;
        await store.updateRuntime(env, account.id, traffic, status, new Date().toISOString());
        await store.addLog(env, 'warning', `定时开机窗口曾被错过，已补偿执行开机 [${accountTag(account)}]`);
      }
    }
  }

  // 「基准时间 + N 天循环开关机」执行：目标状态由相位推导
  // （首个相位取配置的初始状态 cycleStartOn，之后每 N 天翻转一次）。
  // 只在「当前状态与目标不符」时下发指令，并用「相位边界 + 动作」幂等键保证同一相位只成功执行
  // 一次；失败删键、下一轮自动重试（与每日定时的补偿语义一致）。
  // 断档容忍：相位是持续态（不像每日定时依赖 ±2h 窗口），监控在切换点宕机后恢复，
  // 只要状态与目标不符就会补执行，不会漏掉整段相位。
  // 放在刷新之后执行，用的是本轮最新的实例状态（与两个补偿块同源）。
  // 超流量停机优先于循环开机：阈值停机是**止损**动作（键 threshold:{id}:active 不带日期，
  // 只要仍超限就不会重复停机），若循环开机相位把它拉回来，实例会一直跑到流量自然回落为止，
  // 直接违背「逼近上限自动停机规避超额费用」的核心目标。故超限期间循环相位一律不下发开机。
  // overThreshold 定义在 engine.ts:230，与此处同作用域。
  if (cycle && cycle.started && !statusChangedBySchedule && !overThreshold
      && (status === StatusRunning || status === StatusStopped)) {
    const wantStart = cycle.on;
    const mismatched = wantStart ? status === StatusStopped : status === StatusRunning;
    if (mismatched) {
      const action = wantStart ? 'start' : 'stop';
      const outcome = await executeCycleAction(env, config, account, action, cycle, now);
      if (outcome === 'done') {
        actions.push(wantStart ? 'cycle_start' : 'cycle_stop');
        status = wantStart ? StatusStarting : StatusStopping;
        statusChangedBySchedule = true; // 抑制本轮保活，避免与刚下发的循环指令冲突
      } else if (outcome === 'duplicate') {
        // 本相位已成功执行过一次（幂等键命中），但状态仍偏离目标：期间被手动开/关机，
        // 或指令发出后并未真正生效。若只靠相位级幂等键，这种偏离会一直挂着直到下一个相位
        // （与上面「断档补执行」的设计意图相悖，且界面上表现为「循环没按时执行」）。
        // 故再给一次收敛机会：按「相位 + 日期」去重，同一相位每天最多补发一次，
        // 既不会每分钟狂发指令，也不会让实例在整个相位里一直停着/开着。
        const ymd = `${localFields.year}${String(localFields.month).padStart(2, '0')}${String(localFields.day).padStart(2, '0')}`;
        const fixKey = `cycle-fix:${account.id}:${cycle.boundaryKey}:${action}:${ymd}`;
        const fresh = await store.recordActionEvent(env, fixKey, account.id, 'cycle_fix_' + action, 'attempting', '');
        if (fresh) {
          try {
            await aliyun.controlInstance(account, account.accessKeySecret, action, resolveShutdownMode(account, config));
            status = wantStart ? StatusStarting : StatusStopping;
            statusChangedBySchedule = true;
            actions.push(wantStart ? 'cycle_start_fixed' : 'cycle_stop_fixed');
            await store.addLog(env, 'warning',
              `循环相位内状态偏离已修正 [${accountTag(account)}]：本相位目标为${wantStart ? '开机' : '关机'}，补发${wantStart ? '开机' : '关机'}指令（相位起始 ${cycle.boundaryDate}，每 ${account.cycleDays || 10} 天交替）`);
          } catch (err) {
            await store.deleteActionEvent(env, fixKey); // 失败删键，下一轮可再试
            await store.addLog(env, 'error', `循环相位修正失败 [${accountTag(account)}]: ${err}`);
          }
        }
      }
      // outcome === 'failed'：本轮执行失败，键已删除，下一轮自动重试
    }
  }

  // 循环参数非法（脏数据 / 绕过前端直接写 API）时会静默失效：用户以为配好了，
  // 实际一次都不会执行，且日志里毫无痕迹——这是最难排查的一类「循环没生效」报障。
  // 按天去抖告警一次，提示去修正基准时间或周期天数。
  if (account.cycleEnabled && cycle && !cycle.started) {
    const anchorOk = /^(\d{4})-(\d{2})-(\d{2})(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/.test(String(account.cycleAnchor || '').trim());
    const daysOk = Number(account.cycleDays) >= 1;
    if (!anchorOk || !daysOk) {
      const ymd = `${localFields.year}${String(localFields.month).padStart(2, '0')}${String(localFields.day).padStart(2, '0')}`;
      const badKey = `cycle-badcfg:${account.id}:${ymd}`;
      const fresh = await store.recordActionEvent(env, badKey, account.id, 'cycle_bad_config', 'detected',
        `anchor=${account.cycleAnchor || ''} days=${account.cycleDays}`);
      if (fresh) {
        await store.addLog(env, 'warning',
          `账号「${accountTag(account)}」已启用 N 天循环开关机，但基准时间或周期天数无效，循环不会执行，请到账号配置里修正`);
      }
    }
  }

  // 保活：全局开关 AND 账号级开关（accounts.keep_alive 此前只写不读，属死字段）
  const keepAliveOn = isKeepAliveOn(config, account); // P2-1：与 summary/控制路径共用同一判定
  // 保活只在「定时/循环允许运行的时段」内生效：
  //   每日定时 → 落在 start~stop 运行窗口内；
  //   N 天循环 → 处于开机相位（且已过基准时间）。
  // 否则循环的关机相位会被保活反复拉起，导致启停互相打架。
  // 判定收敛到 keepAliveWindowReason：summary 展示「保活是否真的会生效」用同一个函数，
  // 避免界面说「保活开」而引擎在关机相位根本不执行。
  const keepAlivePlanReason = keepAliveWindowReason(account, hhmm, cycle);
  const keepAliveWindowOk = keepAlivePlanReason === '';
  // 保活可观测性：实例确已停止却没能启动，说明存在阻断因素，必须留痕。
  // 此前只有「保活启动成功」会写日志，而自定义变量恰恰想知道的是「为什么这次没保活」，
  // 结果整个跳过路径完全黑盒（定时时段外/阈值超限/与定时策略冲突都无声无息）。
  //
  // 去抖粒度 = 「监控触发时效」（config.monitorInterval）：保活本就随每轮监控检查一次，
  // 日志也必须同频——间隔 5 分钟 → 每 5 分钟一条；间隔 60 分钟 → 每小时一条。
  // 旧实现硬编码按小时去抖（keepalive-skip:{id}:{YYYYMMDDHH}），监控明明 5 分钟一轮，
  // 日志却 60 分钟才落一行，看起来像「保活是小时级、没跟着监控走」（用户报障）。
  // 直接按分钟去重又会把持续停止的实例刷成上万行/天，故取监控间隔（intervalBucket）。
  if (keepAliveOn && status === StatusStopped) {
    const blockedReason = overThreshold ? `流量已达阈值（${percentage.toFixed(2)}%），跳过保活`
      : statusChangedBySchedule ? '本轮状态由定时策略变更，跳过保活避免冲突'
        : !keepAliveWindowOk ? `${keepAlivePlanReason}，跳过保活`
          : ''; // 空串代表所有前置条件都满足（仅剩去抖键占用），属正常节流，不打扰
    if (blockedReason) {
      // 与监控触发时效同频分桶：把毫秒时间戳对齐到 monitorInterval 分钟一个格子。
      // 同一格内（即同一轮监控窗口）最多留一条，跨格即可再次留痕。
      const skipBucket = intervalBucket(now.getTime(), config.monitorInterval);
      const skipKey = `keepalive-skip:${account.id}:${skipBucket}`;
      const skipFresh = await store.recordActionEvent(env, skipKey, account.id, 'keepalive', 'skipped', blockedReason);
      if (skipFresh) {
        await store.addLog(env, 'keepalive', `实例已停止但保活未执行 [${accountTag(account)}]：${blockedReason}`);
      }
    }
  }
  if (keepAliveOn && !overThreshold && !statusChangedBySchedule && status === StatusStopped && keepAliveWindowOk) {
    const key = `keepalive:${account.id}:${localFields.year}${String(localFields.month).padStart(2, '0')}${String(localFields.day).padStart(2, '0')}${String(localFields.hour).padStart(2, '0')}${String(localFields.minute).padStart(2, '0')}`;
    const fresh = await store.recordActionEvent(env, key, account.id, 'keepalive', 'attempting', '');
    if (fresh) {
      try {
        await aliyun.controlInstance(account, account.accessKeySecret, 'start', resolveShutdownMode(account, config));
        status = StatusStarting;
        await store.updateRuntime(env, account.id, traffic, status, new Date().toISOString());
        actions.push('keepalive_start');
        await store.addLog(env, 'keepalive', `实例保活启动 [${accountTag(account)}]：检测到实例在允许运行时段意外停止，已发送启动指令。`);
        if (shouldNotify(config, 'keepalive')) {
          const event = newEvent('keepalive', '实例保活启动', '检测到实例在允许运行时段意外停止，已发送启动指令。', account.id, {
            ...accountVars(account, config, {
              traffic, status, percentage, now,
              timezone: config.timezone, ...(await peekBillingText()),
            }),
          });
          await store.addOutbox(env, 'notify', event);
        }
      } catch (err) {
        await store.deleteActionEvent(env, key);
        await store.addLog(env, 'error', `保活启动失败 [${accountTag(account)}]: ${err}`);
      }
    }
  }

  // 账单：余额 + 本月消费，随监控周期刷新（缓存 10 分钟，近似实时）
  if (config.enableBilling) {
    // 账单 TTL 抖动：基础 10 分钟 + 每账号偏移（accountId % 7 分钟）。
    // 5 个账号若都用同一个 TTL，会在同一轮同时 miss 并各自发起 2 次阿里云 fetch + 2 次写缓存，
    // 形成尖峰（+10 subrequest）直接撞 Free 计划的 50 上限；抖动后 miss 被分散到不同轮次。
    const BILL_TTL_HOURS = (10 + (account.id % 7)) / 60;
    const BILL_TTL_MS = BILL_TTL_HOURS * 3600 * 1000;
    const cycle = localCycle(now, config.timezone); // 配置时区月份 YYYY-MM

    // P1-8：原实现每轮每账号都无条件读一次缓存快照，而本轮 processAccount 并不使用它的
    // 返回值（真正给通知用的是懒加载的 peekBillingText）。命中缓存的那些轮次，这个读唯一的
    // 作用是把「不查」变成一次 D1 往返 —— 5 账号 × 288 轮/天 ≈ 1440 个纯读开销。
    // 改为进程内记住「下次该刷新的时刻」：稳态下不再读缓存，直接按 TTL 判断要不要刷新。
    // 冷 isolate（nextAt 未知）时回退到读一次快照，避免重启就无条件打阿里云。
    const nextAt = billNextRefreshAt.get(account.id);
    if (nextAt === undefined || now.getTime() >= nextAt) {
      // 冷 isolate 时先读一次快照判断是否真的过期，避免重启就无条件打阿里云；
      // 之后进程内已记住时刻，直接按 TTL 判定，不再为「判断要不要查」付一次 D1 读。
      let shouldRefresh = true;
      if (nextAt === undefined) {
        // 一次查询取回 balance + instance_bill 两个 kind，替代两次 billingCache()（省 1 subrequest）
        const snap = await store.billingSnapshot<{ amount?: number; currency?: string; totalCost?: number }>(
          env, account.id, { balance: '', instance_bill: cycle }, BILL_TTL_HOURS,
        );
        shouldRefresh = !(snap.balance?.hit && snap.instance_bill?.hit);
      }
      if (shouldRefresh) {
        try {
          const balance = await aliyun.getAccountBalance(account, account.accessKeySecret);
          await store.setBillingCache(env, account.id, 'balance', '', balance);
        } catch (err) {
          await store.addLog(env, 'error', `余额查询失败 [${accountTag(account)}]: ${err}`);
        }
        try {
          // 先按实例查；无数据时回退到账号级（当月账单延迟出账、或包年包月实例无账单时）
          let bill = await aliyun.getInstanceBill(account, account.accessKeySecret, cycle);
          let scope = '实例';
          if ((!bill.totalCost || !bill.itemCount) && account.instanceId) {
            const accountBill = await aliyun.getInstanceBill(account, account.accessKeySecret, cycle, '');
            if (accountBill.totalCost > 0) {
              bill = accountBill;
              scope = '账号';
            }
          }
          await store.setBillingCache(env, account.id, 'instance_bill', cycle, bill);
          await store.addLog(env, 'info',
            `账单已刷新 [${accountTag(account)}] ${cycle} ${scope}账单 ¥${bill.totalCost}（${bill.itemCount ?? 0} 条）`);
        } catch (err) {
          await store.addLog(env, 'error', `账单查询失败 [${accountTag(account)}]: ${err}`);
        }
      }
      // 无论刷新成功与否都推进下次时刻：失败时按 TTL 退避，避免持续故障下每轮都打阿里云
      billNextRefreshAt.set(account.id, now.getTime() + BILL_TTL_MS);
    }
  }

  let message = `[${accountTag(account)}] 流量 ${traffic.toFixed(2)}GB / ${account.maxTraffic.toFixed(2)}GB (${percentage.toFixed(2)}%) · 状态 ${status}`;
  if (actions.length > 0) message += ' · 动作 ' + actions.join(',');

  // 状态变化通知：当实例到达稳定状态 Running/Stopped 时触发。
  // 包含自然变化（Running<->Stopped），也包含从过渡态/Unknown 恢复到稳定态的情况，
  // 这样手动/定时控制后 Starting/Stoppings -> Running/Stopped 也能通知到用户。
  // 去重：与定时/阈值/保活等已发专项通知的场景不再重复发送。
  const statusChanged = status !== previousStatus;
  const hasActionNotification = actions.some((a) =>
    a === 'scheduled_start' || a === 'scheduled_stop' || a === 'cycle_start' || a === 'cycle_stop'
    || a === 'threshold_stop' || a === 'keepalive_start',
  );
  const stableChanged = statusChanged &&
    (status === StatusRunning || status === StatusStopped) &&
    !hasActionNotification;
  if (stableChanged && shouldNotify(config, 'status')) {
    const title = status === StatusRunning ? '实例已启动' : '实例已停止';
    const summary = `账号 ${accountTag(account)} 的实例状态变为 ${status}。`;
    const event = newEvent('status', title, summary, account.id, {
      ...accountVars(account, config, {
        traffic, status, percentage, now,
        timezone: config.timezone, ...(await peekBillingText()),
      }),
      '变化前状态': previousStatus || 'Unknown',
      '变化后状态': status,
    });
    await store.addOutbox(env, 'notify', event);
    await store.addLog(env, 'info', summary);
  }

  // 状态变化在「告警」标签也留一条，避免用户只在 heartbeat（监控标签）里找。
  if (statusChanged && (status === StatusRunning || status === StatusStopped)) {
    await store.addLog(env, 'warning', `实例状态变化 [${accountTag(account)}]: ${previousStatus || 'Unknown'} → ${status}`);
  }

  // heartbeat：这里只记「本轮真的做了事」的情况，避免 5 账号 × 288 轮 ≈ 1440 条/天的重复噪声。
  // 「每周期仍在监控」的心跳由 runMonitorCycle 在末尾汇总成一条写。
  if (actions.length > 0 || statusChanged) {
    await store.addLog(env, 'heartbeat', message);
  }
  return { accountId: account.id, message, actions, refreshed: due, status, statusChanged };
}

async function executeScheduledAction(
  env: Env,
  config: store.Config,
  account: Account,
  action: 'start' | 'stop',
  now: Date,
): Promise<boolean> {
  // key 对齐原项目 scheduleActionKey：schedule:{id}:{YYYYMMDD}:{action}:{配置时间}
  // 注意：时间维度必须用「配置的固定时间」而非「当前墙钟分钟」——
  // 否则 2 小时命中窗口内每分钟 key 都不同，去重失效，导致重复调用启停 API。
  const win = scheduleWindow(account); // P2-2：与判定侧同源，避免幂等键与判定用不同兜底值
  const configuredTime = action === 'start' ? win.start : win.stop;
  const f = zoneFields(now, config.timezone);
  let dateStr = `${f.year}${String(f.month).padStart(2, '0')}${String(f.day).padStart(2, '0')}`;
  // 跨午夜窗口归属：若 now 的墙钟早于配置时间（即命中的是「昨天」该时刻的窗口，
  // 如 stopTime=23:00 窗口延续到次日 00:30），则 key 的日期应回退到昨天，
  // 避免同一次逻辑关机因跨天被拆成两天、重复执行。
  {
    const [h, m] = configuredTime.split(':').map(Number);
    if (!isNaN(h) && !isNaN(m)) {
      const targetMin = h * 60 + m;
      const nowMin = f.hour * 60 + f.minute;
      if (nowMin < targetMin) {
        // 现在是次日凌晨，属于昨天配置时间的窗口 → 日期减一天
        const d = new Date(Date.UTC(f.year, f.month - 1, f.day));
        d.setUTCDate(d.getUTCDate() - 1);
        dateStr = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
      }
    }
  }
  const key = `schedule:${account.id}:${dateStr}:${action}:${configuredTime}`;
  const fresh = await store.recordActionEvent(env, key, account.id, 'schedule_' + action, 'attempting', '');
  if (!fresh) return false;
  try {
    await aliyun.controlInstance(account, account.accessKeySecret, action, resolveShutdownMode(account, config));
  } catch (err) {
    await store.deleteActionEvent(env, key);
    await store.addLog(env, 'error', `定时${action === 'start' ? '开机' : '关机'}失败 [${accountTag(account)}]: ${err}`);
    return false;
  }
  const status = action === 'start' ? StatusStarting : StatusStopping;
  await store.updateRuntime(env, account.id, account.trafficUsed, status, new Date().toISOString());
  await store.addLog(env, 'info', `执行定时${action === 'start' ? '开机' : '关机'} [${accountTag(account)}]`);
  if (shouldNotify(config, 'schedule')) {
    const event = newEvent('schedule', '定时任务已执行', `实例定时${action === 'start' ? '开机' : '关机'}指令已发送。`, account.id, {
      ...accountVars(account, config, {
        traffic: account.trafficUsed, status, percentage: usagePercent(account.trafficUsed, account.maxTraffic), now,
        timezone: config.timezone, balance: '', cost: '',
      }),
    });
    await store.addOutbox(env, 'notify', event);
  }
  return true;
}

// 「基准时间 + N 天循环开关机」的动作执行（与 executeScheduledAction 同构，供相位切换使用）。
// 幂等键：cycle:{id}:{相位起始 YYYYMMDD}:{action}——同一相位边界只成功执行一次；
// 相位转换点每 N 天才出现一次，键天然稀疏，几乎不占 D1 写入。
async function executeCycleAction(
  env: Env,
  config: store.Config,
  account: Account,
  action: 'start' | 'stop',
  phase: CyclePhase,
  now: Date,
): Promise<'done' | 'duplicate' | 'failed'> {
  const key = `cycle:${account.id}:${phase.boundaryKey}:${action}`;
  const fresh = await store.recordActionEvent(env, key, account.id, 'cycle_' + action, 'attempting', '');
  // 区分「本相位已执行过」与「本次执行失败」：前者需要走按天去抖的收敛补发，
  // 后者键已被删除、下一轮重试即可，两者混为一谈会导致失败后同轮重复下发指令。
  if (!fresh) return 'duplicate';
  try {
    await aliyun.controlInstance(account, account.accessKeySecret, action, resolveShutdownMode(account, config));
  } catch (err) {
    await store.deleteActionEvent(env, key); // 失败删键，下一轮重试
    await store.addLog(env, 'error', `循环${action === 'start' ? '开机' : '关机'}失败 [${accountTag(account)}]: ${err}`);
    return 'failed';
  }
  const status = action === 'start' ? StatusStarting : StatusStopping;
  await store.updateRuntime(env, account.id, account.trafficUsed, status, new Date().toISOString());
  await store.addLog(env, 'info',
    `执行循环${action === 'start' ? '开机' : '关机'} [${accountTag(account)}]：周期每 ${account.cycleDays || 10} 天交替，相位起始 ${phase.boundaryDate}，第 ${phase.phaseDay} 天`);
  if (shouldNotify(config, 'schedule')) {
    const event = newEvent('schedule', '循环开关机已执行', `实例按「基准时间 + N 天循环」${action === 'start' ? '开机' : '关机'}指令已发送。`, account.id, {
      ...accountVars(account, config, {
        traffic: account.trafficUsed, status, percentage: usagePercent(account.trafficUsed, account.maxTraffic), now,
        timezone: config.timezone, balance: '', cost: '',
      }),
    });
    await store.addOutbox(env, 'notify', event);
  }
  return 'done';
}

// 手动控制，等价 control()
export async function control(
  env: Env,
  accountId: number,
  action: 'start' | 'stop',
  source: string,
): Promise<string> {
  const config = await store.getConfig(env);
  const account = config.accounts.find((a) => a.id === accountId);
  if (!account) throw new Error('account not found');
  if (action !== 'start' && action !== 'stop') throw new Error('action must be start or stop');
  // 仅阻断真正的过渡态（Starting/Stopping/Pending）。
  // Unknown（查询失败/超时等导致的状态缺失）不再阻断手动启停：
  // 否则新添加的账号（初始状态即 Unknown）会永远无法手动控制。
  if (account.instanceStatus === StatusStarting || account.instanceStatus === StatusStopping
      || account.instanceStatus === 'Pending') {
    throw new Error(`instance is currently ${account.instanceStatus}`);
  }
  // 与前端按钮禁用状态(keepAliveBlocked)保持同一语义：账号级保活关闭时手动关机必须放行。
  // 此前这里只看全局开关，导致「关掉账号保活 → 前端解禁关机按钮 → 点下去被后端拒绝」，
  // 且错误文案还提示用户去关保活，与他刚刚做过的操作完全相反。
  if (isKeepAliveOn(config, account) && action === 'stop') {
    throw new Error('manual shutdown is disabled while keep-alive is enabled');
  }
  await aliyun.controlInstance(account, account.accessKeySecret, action, resolveShutdownMode(account, config));
  const status = action === 'start' ? StatusStarting : StatusStopping;
  await store.updateRuntime(env, account.id, account.trafficUsed, status, new Date().toISOString());
  const message = `${source}控制实例 [${accountTag(account)}]：${action}`;
  await store.addLog(env, 'audit', message);

  // 手动控制通知：用户在前台或 API 触发开关机后，立即收到一条确认通知。
  // 复用 enableStatusChangeNotify 开关（与状态变化通知同源）；未开启时仅保留 audit 日志。
  if (shouldNotify(config, 'manual_control')) {
    const title = action === 'start' ? '手动开机已执行' : '手动关机已执行';
    const summary = `账号 ${accountTag(account)} 的${source}控制指令已发送：${action === 'start' ? '开机' : '关机'}。`;
    const event = newEvent('manual_control', title, summary, account.id, {
      ...accountVars(account, config, {
        traffic: account.trafficUsed,
        status,
        percentage: usagePercent(account.trafficUsed, account.maxTraffic),
        now: new Date(),
        timezone: config.timezone,
        balance: '',
        cost: '',
      }),
      '操作前状态': account.instanceStatus,
      '目标操作': action === 'start' ? '开机' : '关机',
      '控制来源': source,
    });
    await store.addOutbox(env, 'notify', event);
  }
  return message;
}

// 汇总状态，等价 Summary()
export type StopReason = '' | 'threshold' | 'cycle' | 'schedule' | 'unexpected' | 'manual';

/**
 * 停机原因（A1）：**纯展示派生**，不参与任何判定、不写库、不调阿里云。
 *
 * 为什么放后端算：判定依赖配置时区墙钟、定时窗口与循环相位；前端只有
 * startTime/stopTime 字符串，重复实现必然与引擎语义漂移（P2-2 的教训）。
 *
 * 优先级说明：
 *  - threshold 最优先——超限期间引擎明确禁止保活与循环开机把实例拉回来；
 *  - cycle 看相位是否为「关机相位」；
 *  - schedule 看当前是否落在每日窗口外；
 *  - 到了这里说明「本该运行却停着」，保活开着即为意外停止，否则视为手动停机。
 * 只对 Stopped 给原因，其余状态返回空串（中间态/运行态显示原因没有意义）。
 */
function deriveStopReason(
  account: Account, config: store.Config, status: string, overThreshold: boolean, now: Date,
): StopReason {
  if (status !== StatusStopped) return '';
  if (overThreshold) return 'threshold';
  const f = zoneFields(now, config.timezone);
  const hhmm = `${String(f.hour).padStart(2, '0')}:${String(f.minute).padStart(2, '0')}`;
  const phase = account.cycleEnabled
    ? cyclePhase(now, config.timezone, account.cycleAnchor, account.cycleDays, account.cycleStartOn !== false)
    : null;
  // 复用保活/执行侧同一套「是否在允许运行时段」判定：这条规则只应存在一处，
  // 否则会出现「界面说是定时停机、引擎按循环相位处理」这类无法自证的偏差。
  if (keepAliveWindowReason(account, hhmm, phase) !== '') {
    return account.scheduleEnabled ? 'schedule' : 'cycle';
  }
  return isKeepAliveOn(config, account) ? 'unexpected' : 'manual';
}

export async function summary(env: Env) {
  const config = await store.getConfig(env);
  const cycle = localCycle(new Date(), config.timezone); // 配置时区月份，与账单缓存键一致
  // P1-9：账单快照**批量**取回（D1 的 account_id IN 只算 1 个 subrequest），
  // 替代原先「账号循环内逐个查询」的 N+1 —— 5 账号时每次刷新 7 → 3。
  // TTL 传大值表示"取缓存即可"。取不到时退化为全未命中，不影响其余字段。
  const snaps = config.enableBilling
    ? await store.billingSnapshotMany<{ amount?: number; currency?: string; totalCost?: number }>(
        env, config.accounts.map((a) => a.id), { balance: '', instance_bill: cycle }, 8760,
      ).catch(() => new Map<number, Record<string, { hit: boolean; value?: { amount?: number; currency?: string; totalCost?: number } }>>())
    : new Map<number, Record<string, { hit: boolean; value?: { amount?: number; currency?: string; totalCost?: number } }>>();
  const result = [];
  for (const account of config.accounts) {
    const percentage = usagePercent(account.trafficUsed, account.maxTraffic);
    // 与引擎同源的窗口兜底（空串按 08:00/23:00 处理），避免前端自己拍默认值
    const win = scheduleWindow(account);
    const overThreshold = percentage >= config.trafficThreshold;
    const nowForView = new Date();
    // 当前循环相位的目标状态：null = 未启用或参数非法。前端据此画相位条，无需自己算时区。
    const phaseNow = account.cycleEnabled
      ? cyclePhase(nowForView, config.timezone, account.cycleAnchor, account.cycleDays, account.cycleStartOn !== false)
      : null;
    const cycleOn = phaseNow?.started ? phaseNow.on : null;
    // 配置时区的墙钟分钟数：前端画运行窗口游标要用「配置时区」而不是浏览器时区，
    // 否则用户人在东京看上海的实例，游标会偏 1~2 小时。由后端算好，前端只负责画。
    const zf = zoneFields(nowForView, config.timezone);
    const nowMinutes = zf.hour * 60 + zf.minute;
    const hhmmNow = `${String(zf.hour).padStart(2, '0')}:${String(zf.minute).padStart(2, '0')}`;
    // 保活此刻是否真的会执行：开关打开 **且** 当前处于允许运行时段。
    // 二者分开下发，前端才不会在循环关机相位显示「保活开」误导用户。
    const keepAliveOnAccount = isKeepAliveOn(config, account);
    const keepAliveActive = keepAliveOnAccount
      && keepAliveWindowReason(account, hhmmNow, phaseNow) === '';
    // 账户余额 / 本月消费：读账单缓存（未开启账单则为 null）
    let balance: number | null = null;
    let cost: number | null = null;
    let currency = 'CNY';
    if (config.enableBilling) {
      const snap = snaps.get(account.id);
      if (snap?.balance?.hit && snap.balance.value) {
        balance = snap.balance.value.amount ?? null;
        currency = snap.balance.value.currency || 'CNY';
      }
      if (snap?.instance_bill?.hit && snap.instance_bill.value) cost = snap.instance_bill.value.totalCost ?? null;
    }
    result.push({
      id: account.id,
      name: account.remark || masked(account.accessKeyId),
      account: account.accessKeyId || masked(account.accessKeyId),
      status: account.instanceStatus,
      used: Math.round(account.trafficUsed * 100) / 100,
      total: account.maxTraffic,
      percentage,
      threshold: config.trafficThreshold,
      overThreshold,
      updatedAt: account.updatedAt,
      regionId: account.regionId,
      // 地域中文名（前端卡片展示用，避免前端再维护一份映射表）
      regionName: REGION_NAMES[account.regionId] || account.regionId || '',
      instanceId: account.instanceId,
      shutdownMode: resolveShutdownMode(account, config),
      scheduleEnabled: account.scheduleEnabled,
      // 有效开关机时刻（已做兜底）：前端画运行窗口时间轴直接用，不再二次兜底
      startTime: win.start,
      stopTime: win.stop,
      nowMinutes,
      // 停机原因与「当前循环相位目标」，均为纯展示派生字段
      stopReason: deriveStopReason(account, config, account.instanceStatus, overThreshold, nowForView),
      // 「基准时间 + N 天循环开关机」：与每日定时互斥，前端据此展示与校验
      cycleEnabled: !!account.cycleEnabled,
      cycleAnchor: account.cycleAnchor || '',
      cycleDays: account.cycleDays || 10,
      cycleStartOn: account.cycleStartOn !== false,
      cycleOn,
      // 当前相位已进行到第几天（1..cycleDays），0 表示未生效；前端画相位进度条用
      cyclePhaseDay: phaseNow?.started ? phaseNow.phaseDay : 0,
      // 保活开启时后端会拒绝手动关机（config.keepAlive && 账号级保活未关），
      // 前端据此禁用按钮并给出原因，避免"点了没反应"的困惑
      keepAliveBlocked: keepAliveOnAccount,
      // 保活对该账号是否真的生效（全局开关 AND 账号级未关）。
      // 账号级保活是「收窄」开关：全局开着、账号关掉时保活完全不执行，而上一版的跳过
      // 日志也卡在同一个条件上，于是整个「没保活」路径彻底静默——日志里既看不到保活启动，
      // 也看不到跳过原因，用户无法分辨「保活没开」还是「保活坏了」。必须在界面上显性化。
      keepAliveOn: keepAliveOnAccount,
      // 此刻保活是否会真正拉起：开关开着但处于关机相位/窗口外时为 false。
      keepAliveActive,
      balance,
      cost,
      currency,
    });
  }
  return result;
}

// 日报「今日已处理」的 isolate 内记忆：命中即零 D1 读；冷启动由 action_events 兜底。
const dailyReportHandled = new Map<string, string>();

/**
 * 每日汇总日报（B2）。
 *
 * 触发方式：不改 Cron 表达式（运行中的 Worker 改不了），改为「到点判定 + 落库去重」。
 * 只在配置时区 23:50–23:59 尝试——监控间隔通常 5 分钟，这段窗口必然覆盖至少一轮；
 * 其余时段在时间判断处就返回，**零 D1 开销**。
 *
 * 去重三层（缺一层就会出现重复或漏发）：
 *   ① isolate 内存 lastYmd —— 稳态零成本；
 *   ② action_events 键 daily_report:{YYYYMMDD} —— 多 isolate / 冷启动不重复发；
 *   ③ 生成失败时删键 —— 否则「键占了、消息没发」会整天不再重试。
 */
/** 日报触发窗口：配置时区 23:50–23:59（纯函数，便于单测边界） */
export function isDailyReportWindow(hour: number, minute: number): boolean {
  return hour === 23 && minute >= 50;
}

export async function maybeSendDailyReport(env: Env, config: store.Config): Promise<void> {
  if (!shouldNotify(config, 'daily')) return;
  const now = new Date();
  const f = zoneFields(now, config.timezone);
  if (!isDailyReportWindow(f.hour, f.minute)) return;
  const p2 = (n: number) => String(n).padStart(2, '0');
  const ymd = `${f.year}${p2(f.month)}${p2(f.day)}`;
  if (dailyReportHandled.get(config.timezone) === ymd) return;

  const key = `daily_report:${ymd}`;
  const fresh = await store.recordActionEvent(env, key, 0, 'daily_report', 'attempting', '');
  // 已有记录 = 其它 isolate 或更早一轮已处理 → 记进内存，后续本轮不再查库
  if (!fresh) { dailyReportHandled.set(config.timezone, ymd); return; }

  try {
    // 账单走批量快照（D1 的 IN 查询只算 1 个 subrequest），与 summary 同一套缓存
    const cycle = localCycle(now, config.timezone);
    const snaps = config.enableBilling
      ? await store.billingSnapshotMany<{ amount?: number; currency?: string; totalCost?: number }>(
          env, config.accounts.map((a) => a.id), { balance: '', instance_bill: cycle }, 8760,
        ).catch(() => new Map<number, Record<string, { hit: boolean; value?: { amount?: number; currency?: string; totalCost?: number } }>>())
      : new Map<number, Record<string, { hit: boolean; value?: { amount?: number; currency?: string; totalCost?: number } }>>();

    const lines: string[] = [`【CDT Monitor】每日汇总 ${f.year}-${p2(f.month)}-${p2(f.day)}`];
    let sumUsed = 0;
    let sumCap = 0;
    let sumCost = 0;
    let hasCost = false;
    let currency = 'CNY';

    for (const a of config.accounts) {
      const pct = usagePercent(a.trafficUsed, a.maxTraffic);
      sumUsed += a.trafficUsed;
      sumCap += a.maxTraffic;
      let balanceText = '';
      let costText = '';
      const snap = snaps.get(a.id);
      if (snap?.balance?.hit && snap.balance.value) {
        balanceText = `${snap.balance.value.amount} ${snap.balance.value.currency || ''}`.trim();
        currency = snap.balance.value.currency || currency;
      }
      if (snap?.instance_bill?.hit && snap.instance_bill.value) {
        costText = `¥${snap.instance_bill.value.totalCost}`;
        sumCost += Number(snap.instance_bill.value.totalCost) || 0;
        hasCost = true;
      }
      lines.push('—');
      lines.push(`${a.remark || a.name || masked(a.accessKeyId)}（${REGION_NAMES[a.regionId] || a.regionId || '未知地区'}）`);
      lines.push(`${statusDot(a.instanceStatus)} ${a.instanceStatus || 'Unknown'} · 流量 ${a.trafficUsed.toFixed(2)} / ${a.maxTraffic.toFixed(2)} GB（${pct.toFixed(1)}%）`);
      const moneyPart = [costText ? `本月 ${costText}` : '', balanceText ? `余额 ${balanceText}` : ''].filter(Boolean).join(' · ');
      if (moneyPart) lines.push(moneyPart);
      if (a.scheduleEnabled) lines.push(`定时 ${a.cycleEnabled ? `每 ${a.cycleDays || 10} 天循环` : `${a.startTime || '08:00'}–${a.stopTime || '23:00'}`}`);
      else if (a.cycleEnabled) lines.push(`循环 每 ${a.cycleDays || 10} 天交替`);
    }

    lines.push('—');
    const totalPct = sumCap > 0 ? (sumUsed / sumCap) * 100 : 0;
    lines.push(`合计　流量 ${sumUsed.toFixed(2)} / ${sumCap.toFixed(2)} GB（${totalPct.toFixed(1)}%）`);
    if (hasCost) {
      const budget = config.monthlyBudget > 0 ? ` / 预算 ¥${config.monthlyBudget}` : '';
      lines.push(`费用　本月 ${currency === 'CNY' ? '¥' : ''}${sumCost.toFixed(2)}${budget}${config.monthlyBudget > 0 && sumCost > config.monthlyBudget ? '（已超预算）' : ''}`);
    }

    const text = lines.join('\n');
    const event: NotificationEvent = {
      id: newToken(18),
      type: 'daily',
      title: '每日汇总日报',
      summary: text,
      accountId: 0,
      fields: {},
      createdAt: now.toISOString(),
      // 多账号日报无法用单账号 fields 表达，直接给最终正文
      text,
    };
    await store.addOutbox(env, 'notify', event);
    await store.addLog(env, 'info', `每日汇总日报已入队（${config.accounts.length} 个账号）`);
    dailyReportHandled.set(config.timezone, ymd);
  } catch (err) {
    // 失败删键：否则今天再也不会重试，用户整天收不到日报
    await store.deleteActionEvent(env, key);
    await store.addLog(env, 'error', `每日汇总日报生成失败: ${err}`);
  }
}

// 消费通知队列：把 outbox 中待发事件发往所有已配置通道
// 全部通道成功 → sent；任一失败 → 5 分钟后重试，入队超 24 小时仍失败则放弃
// 每次监控周期末尾调用一次（外部触发即消费节奏）
export async function flushOutbox(env: Env, config: store.Config): Promise<void> {
  if (!hasActiveChannel(config.notifications as unknown as NotifyConfig)) return;
  let rows;
  try {
    rows = await store.listPendingOutbox(env, 10);
  } catch {
    return;
  }
  for (const row of rows) {
    let event: NotificationEvent;
    try {
      event = JSON.parse(row.payload) as NotificationEvent;
    } catch {
      await store.markOutboxSent(env, row.id); // 无法解析的脏数据直接丢弃
      continue;
    }
    const notifyCfg = config.notifications as unknown as NotifyConfig;
    // 双版本正文（B5）：纯文本 + Telegram HTML + 邮件 HTML。自定义模板时 buildBodies 只返回纯文本。
    const results = await deliverEvent(notifyCfg, event, undefined, buildBodies(notifyCfg, event));
    const failures = results.filter((r) => !r.ok);
    const delivered = results.filter((r) => r.ok).map((r) => r.channel);
    const tag = `[${event.title} · 账号#${event.accountId}]`;
    if (failures.length === 0) {
      await store.markOutboxSent(env, row.id);
      // 投递留痕：日志页可核对"哪条通知发给了哪个账号、走的哪些通道"，排查漏发/串号
      await store.addLog(env, 'info', `通知已投递 ${tag} → ${delivered.join('、') || '无通道'}`);
      continue;
    }
    const detail = failures.map((f) => `${f.channel}: ${f.error}`).join('; ');
    const outcome = await store.markOutboxRetry(env, row.id, detail, 300, 24 * 3600);
    if (outcome === 'failed') {
      await store.addLog(env, 'error', `通知发送失败已放弃(#${row.id}) ${tag}: ${detail}`);
    } else if (delivered.length > 0) {
      // 部分成功必须与「全失败」区分：用户要知道到底是"一条都没收到"还是"只差某个通道"。
      // 注：outbox 是整条重投，重试时已成功通道可能再收一次（既有语义，改表结构属 C 区不动）。
      await store.addLog(env, 'warning',
        `通知部分通道失败 ${tag}（已送达 ${delivered.join('、')}；待重试 ${failures.map((f) => f.channel).join('、')}）: ${detail}`);
    } else {
      await store.addLog(env, 'warning', `通知全部通道失败，5 分钟后重试 ${tag}: ${detail}`);
    }
  }
}
