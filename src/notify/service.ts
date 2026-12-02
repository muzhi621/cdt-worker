// 通知层：Telegram / 通用 Webhook / Server酱 / PushPlus / SMTP 邮件
// 对应原 Go 项目 internal/notify/service.go；MailChannels 已于 2024-06 终止，移除
// 邮件改为 CF Workers TCP socket 直连 SMTP（465 implicit TLS）

import { sendSmtpMail } from './smtp';

// 单通道投递超时。通知队列是在监控周期末尾同步消费的：若某个通道网络抖动一直挂住，
// 整个周期就被拖长，外部触发方（GitHub Actions / cron-job.org）可能超时重试 → 重复执行。
const NOTIFY_TIMEOUT_MS = 8000;

// Telegram 官方上限 4096 字符，留出余量。超长会被直接 400 拒收，整条通知丢失。
const TELEGRAM_MAX_CHARS = 4000;
// 单轮内的尝试次数（含首次）。不在这里死磕：outbox 本身已有 5 分钟重试队列，
// 单轮只看「一次快速重试」能否救回来，避免把监控周期拖长。
const TELEGRAM_MAX_ATTEMPTS = 2;
// 错误信息落库前的截断长度（避免超长响应体把 D1 行撑爆）
const MAX_ERROR_CHARS = 300;

export interface NotificationEvent {
  id: string;
  type: string;
  title: string;
  summary: string;
  accountId: number;
  fields: Record<string, string>;
  createdAt: string;
  /**
   * 自带正文（可选）。用于「一条消息覆盖多个账号」的事件（如每日汇总日报）：
   * 这类事件无法用单账号的 fields 结构表达，由产生方直接给最终文本。
   * 存在时优先于自定义模板与默认结构化正文。
   */
  text?: string;
}

export interface NotifyConfig {
  telegram: { enabled: boolean; token: string; chatId: string; proxyType: string; proxyUrl: string };
  webhook: { enabled: boolean; url: string; method: string; type: string; provider: string; headers: string; secret: string; body: string };
  serverchan: { enabled: boolean; sendKey: string };
  pushplus: { enabled: boolean; token: string };
  smtp: { enabled: boolean; host: string; port: number; username: string; password: string; from: string; to: string };
  // 自定义通知内容模板：支持 {{变量名}} 占位符，留空则用默认格式
  template: { body: string };
}

// 渲染自定义模板：把 {{变量名}} 替换为事件上下文中的值
export function renderTemplate(body: string, event: NotificationEvent): string {
  const tpl = (body || '').trim();
  if (!tpl) return eventText(event);
  return tpl.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, key) => {
    const k = String(key).trim();
    return event.fields[k] !== undefined ? event.fields[k] : '';
  });
}

// 各通道是否已完整配置（决定 outbox 是否尝试该通道）
export function activeChannels(config: NotifyConfig): string[] {
  const channels: string[] = [];
  if (config.telegram?.enabled && config.telegram.token && config.telegram.chatId) channels.push('telegram');
  if (config.webhook?.enabled && config.webhook.url) channels.push('webhook');
  if (config.serverchan?.enabled && config.serverchan.sendKey) channels.push('serverchan');
  if (config.pushplus?.enabled && config.pushplus.token) channels.push('pushplus');
  if (config.smtp?.enabled && config.smtp.host && config.smtp.to) channels.push('smtp');
  return channels;
}

// 状态三色球：纯文本通道里唯一能一眼分辨运行/停机/中间态的手段
export function statusDot(status: string): string {
  if (/^Running$/i.test(status)) return '🟢';
  if (/^Stopped$/i.test(status)) return '⚪';
  return '🔵';
}

// 已在结构化块里单独成行的字段，不再作为尾部「补充字段」重复输出
const BASE_FIELDS = new Set([
  '机器名', '账号', '地区', '地域ID', '实例', '实例状态',
  '已用流量', '流量上限', '剩余流量', '使用率', '当前流量',
  '停机模式', '定时模式', '开机时间', '关机时间', '时间',
  '账户余额', '使用金额',
]);

/**
 * 默认正文（A6）：结构化实例块。
 *
 * 改造前是扁平的 `k: v` 逐行堆叠，10+ 个字段平铺，扫读时抓不到"哪台机器、现在什么状态、
 * 流量到哪了"。改为「标题 → 身份 → 状态 → 关键指标 → 补充字段 → 摘要」的固定结构：
 * 每台实例的信息顺序恒定，多台机器的告警放一起也能一眼对齐。
 *
 * 兼容性：只有用户**没填**自定义模板时才走到这里（见 renderTemplate），
 * 填了模板的用户行为完全不变。
 */
function eventText(event: NotificationEvent): string {
  const f = event.fields;
  const lines: string[] = [`【CDT Monitor】${event.title}`];

  const name = (f['机器名'] || '').trim();
  const ak = (f['账号'] || '').trim();
  if (name || ak) lines.push([name, ak].filter(Boolean).join(' · '));

  const status = (f['实例状态'] || '').trim();
  if (status) lines.push(`${statusDot(status)} ${status}`);

  const region = (f['地区'] || '').trim();
  const regionId = (f['地域ID'] || '').trim();
  if (region) lines.push(`地区　${region}${regionId ? `（${regionId}）` : ''}`);
  const instance = (f['实例'] || '').trim();
  if (instance) lines.push(`实例　${instance}`);

  const used = (f['已用流量'] || '').trim();
  const cap = (f['流量上限'] || '').trim();
  const pct = (f['使用率'] || '').trim();
  if (used || cap) {
    lines.push(`流量　${used || '—'} / ${cap || '—'}${pct ? `（${pct}）` : ''}`);
  }
  const left = (f['剩余流量'] || '').trim();
  if (left) lines.push(`剩余　${left}`);

  const balance = (f['账户余额'] || '').trim();
  const cost = (f['使用金额'] || '').trim();
  if (balance || cost) {
    lines.push([balance ? `余额 ${balance}` : '', cost ? `本月 ${cost}` : ''].filter(Boolean).join(' · '));
  }

  const shutdown = (f['停机模式'] || '').trim();
  if (shutdown) lines.push(`停机　${shutdown}`);

  const scheduleMode = (f['定时模式'] || '').trim();
  if (scheduleMode) {
    const start = (f['开机时间'] || '').trim();
    const stop = (f['关机时间'] || '').trim();
    lines.push(`定时　${scheduleMode}${start || stop ? ` ${start || '—'}–${stop || '—'}` : ''}`);
  }

  const at = (f['时间'] || '').trim();
  if (at) lines.push(`时间　${at}`);

  // 事件特有的补充字段（如「变化前状态」「设定阈值」），按原顺序追加
  const extras = Object.entries(f).filter(([k, v]) => !BASE_FIELDS.has(k) && String(v ?? '').trim() !== '');
  if (extras.length) {
    lines.push('—');
    for (const [k, v] of extras) lines.push(`${k}：${v}`);
  }

  if (event.summary) {
    lines.push('—');
    lines.push(event.summary);
  }
  return lines.join('\n');
}

/**
 * 凭据脱敏（A7）。
 *
 * 为什么必须有：Telegram 的 bot token 直接写在请求 URL 的 `/bot<token>/sendMessage` 路径里，
 * 而投递失败时我们会把 `err.message` 原样写进 `notification_outbox.error` —— 等于把 token
 * 明文落库（D1 可被任何读到库的途径看到）。webhook 的 url 同理常带 `access_token`。
 *
 * 双层策略：
 *   ① 按配置值精确替换（长度 ≥ 6 才替换，避免把 "1"、"on" 这类短值替换得满屏 ***）；
 *   ② 正则兜底，覆盖「配置值已轮换 / 报错来自未加载配置的路径」的场景。
 */
export function redactSecrets(text: string, config?: NotifyConfig): string {
  let out = String(text ?? '');
  const secrets: string[] = [];
  const push = (v: unknown) => {
    const s = String(v ?? '').trim();
    // 太短的值替换会造成大量误伤（如 chatId 里的纯数字片段），只替换有长度的密钥
    if (s.length >= 6) secrets.push(s);
  };
  if (config) {
    push(config.telegram?.token);
    push(config.webhook?.url);
    push(config.webhook?.secret);
    push(config.serverchan?.sendKey);
    push(config.pushplus?.token);
    push(config.smtp?.password);
  }
  // 长值优先替换：避免短密钥先替换后把长密钥拆碎
  for (const s of secrets.sort((a, b) => b.length - a.length)) out = out.split(s).join('***');
  // ② Telegram bot token 形态：<bot_id>:<secret>（在 /bot 路径里最常见）
  out = out.replace(/\/bot\d+:[A-Za-z0-9_-]+/g, '/bot***');
  out = out.replace(/\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g, '***');
  // ② 常见密钥类查询参数 / 表单字段
  out = out.replace(/([?&](?:access_token|token|sendkey|send_key|secret|password|key)=)[^&\s"']+/gi, '$1***');
  return out.length > MAX_ERROR_CHARS ? `${out.slice(0, MAX_ERROR_CHARS)}…` : out;
}

/** 投递异常 → 可安全落库的短错误串（脱敏 + 截断） */
function safeError(err: unknown, config: NotifyConfig): string {
  const raw = (err as Error)?.message ?? String(err);
  return redactSecrets(raw, config);
}

/**
 * 按「行」截断（A8）。
 *
 * 不能按字符硬切：正文可能含 HTML 标签（Telegram parse_mode），切在标签中间会让
 * 整条消息解析失败。按行累积，超限即停，并在末尾加省略提示。
 * 极端情况（单行本身超限）退化为字符截断 —— 宁可难看，也要把消息发出去。
 */
export function truncateByLines(text: string, max: number): string {
  const src = String(text ?? '');
  if (src.length <= max) return src;
  const out: string[] = [];
  let len = 0;
  for (const line of src.split('\n')) {
    // +1 是换行符本身
    if (len + line.length + 1 > max) break;
    out.push(line);
    len += line.length + 1;
  }
  if (out.length === 0) return `${src.slice(0, Math.max(0, max - 1))}…`;
  return `${out.join('\n')}\n…（内容过长已截断）`;
}

/** 该 HTTP 状态是否值得在本轮内重试：限流与服务端错误可重试，4xx 参数/鉴权错误重试无意义 */
function retriableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendTelegram(
  config: NotifyConfig['telegram'], event: NotificationEvent, text: string, html?: string,
): Promise<void> {
  // 支持自定义 HTTPS 反代（proxyType === 'custom'），SOCKS5 已不支持
  let baseUrl = 'https://api.telegram.org';
  if (config.proxyType === 'custom' && config.proxyUrl) {
    baseUrl = config.proxyUrl.replace(/\/+$/, '');
  }
  const endpoint = `${baseUrl}/bot${config.token}/sendMessage`;

  // 单次 POST（带本轮内快速重试）。返回结构化结果而非抛错，
  // 好让调用方区分「HTML 解析失败(400) 需降级」与「其它失败直接放弃」。
  const post = async (bodyText: string, parseMode: string | null): Promise<{ ok: boolean; status: number; error: string }> => {
    let lastStatus = 0;
    let lastError = '';
    for (let attempt = 1; attempt <= TELEGRAM_MAX_ATTEMPTS; attempt++) {
      const form: Record<string, string> = {
        chat_id: config.chatId,
        text: bodyText,
        disable_web_page_preview: 'true',
      };
      if (parseMode) form.parse_mode = parseMode;
      let resp: Response;
      try {
        resp = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(form),
          signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
        });
      } catch (err) {
        lastStatus = 0;
        lastError = `telegram 网络错误: ${(err as Error)?.message ?? String(err)}`;
        if (attempt < TELEGRAM_MAX_ATTEMPTS) { await sleep(800); continue; }
        break;
      }
      if (resp.status === 200) return { ok: true, status: 200, error: '' };
      lastStatus = resp.status;
      lastError = `telegram HTTP ${resp.status}: ${await resp.text().catch(() => '')}`;
      // 4xx（限流 429 除外）重试无意义：token 错、chat_id 错、参数错都不会自愈
      if (!retriableStatus(resp.status)) break;
      if (attempt < TELEGRAM_MAX_ATTEMPTS) await sleep(800);
    }
    return { ok: false, status: lastStatus, error: lastError };
  };

  // 有 HTML 正文时优先发富文本；仅当 400（HTML 解析失败）才降级纯文本重发一次。
  // 为什么按 400 降级：正文里的实例名/备注是用户自由输入，可能含 < > & 等未转义字符，
  // 一旦 Telegram 的 HTML 解析器报错，整条告警就丢了 —— 降级纯文本至少保证送达。
  const clippedHtml = html ? truncateByLines(html, TELEGRAM_MAX_CHARS) : '';
  if (clippedHtml) {
    const rich = await post(clippedHtml, 'HTML');
    if (rich.ok) return;
    if (rich.status !== 400) throw new Error(rich.error);
  }
  const plain = await post(truncateByLines(text, TELEGRAM_MAX_CHARS), null);
  if (!plain.ok) throw new Error(plain.error);
}

/** HMAC-SHA256 十六进制摘要：供 webhook 请求签名使用（P1-12） */
async function hmacHex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sendWebhook(config: NotifyConfig['webhook'], event: NotificationEvent, text: string): Promise<void> {
  let endpoint = replaceTemplate(config.url, replacements(event, text), true);
  const method = (config.method || 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST';
  let body: string | undefined;
  let contentType = 'application/json';

  if (method === 'GET') {
    const url = new URL(endpoint);
    url.searchParams.set('title', event.title);
    url.searchParams.set('message', text);
    endpoint = url.toString();
  } else {
    if (config.body) {
      body = replaceTemplate(config.body, replacements(event, text), config.type === 'FORM');
      contentType = config.type === 'FORM' ? 'application/x-www-form-urlencoded' : 'application/json';
    } else if (config.type === 'FORM') {
      body = new URLSearchParams({ title: event.title, summary: text, type: event.type }).toString();
      contentType = 'application/x-www-form-urlencoded';
    } else {
      body = JSON.stringify({ title: event.title, summary: event.summary, type: event.type, fields: event.fields, created_at: event.createdAt });
    }
  }

  const headers: Record<string, string> = { 'Content-Type': contentType };
  if (config.headers) {
    try {
      Object.assign(headers, JSON.parse(config.headers));
    } catch { /* 忽略无效 headers */ }
  }
  // P1-12：webhook.secret 此前是「死密钥」——声明并加密存储了，投递时却从未使用，
  // 用户以为配了签名，实际请求是未签名的，接收方无法鉴别来源。
  // 这里补上 HMAC-SHA256 签名：签名载荷 = "<时间戳>.<请求体>"，时间戳一并入签，
  // 接收方既能验真伪、也能用时间戳拒绝重放。未配置 secret 时不加签名头（向后兼容）。
  if (config.secret) {
    const ts = Math.floor(Date.now() / 1000).toString();
    const sig = await hmacHex(config.secret, `${ts}.${body ?? ''}`);
    headers['X-CDT-Timestamp'] = ts;
    headers['X-CDT-Signature'] = `sha256=${sig}`;
  }
  const resp = await fetch(endpoint, { method, headers, body, signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS) });
  if (resp.status >= 400) {
    throw new Error(`webhook HTTP ${resp.status}: ${await resp.text()}`);
  }
}

// Server酱·Turbo：推送到微信
async function sendServerChan(config: NotifyConfig['serverchan'], event: NotificationEvent, text: string): Promise<void> {
  const resp = await fetch(`https://sctapi.ftqq.com/${encodeURIComponent(config.sendKey)}.send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    body: new URLSearchParams({
      title: `[CDT] ${event.title}`,
      desp: text,
    }),
  });
  if (resp.status >= 400) throw new Error(`serverchan HTTP ${resp.status}: ${await resp.text()}`);
  const data = await resp.json().catch(() => ({}) as Record<string, unknown>) as Record<string, unknown>;
  if (data && Number(data.code) !== 0) throw new Error(`serverchan: ${JSON.stringify(data)}`);
}

// PushPlus：推送到微信
async function sendPushPlus(config: NotifyConfig['pushplus'], event: NotificationEvent, text: string): Promise<void> {
  const resp = await fetch('https://www.pushplus.plus/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    body: JSON.stringify({
      token: config.token,
      title: `[CDT] ${event.title}`,
      content: `<pre style="white-space:pre-wrap;font-family:inherit">${escapeHtml(text)}</pre>`,
      template: 'html',
    }),
  });
  if (resp.status >= 400) throw new Error(`pushplus HTTP ${resp.status}: ${await resp.text()}`);
  const data = await resp.json().catch(() => ({}) as Record<string, unknown>) as Record<string, unknown>;
  if (data && Number(data.code) !== 200) throw new Error(`pushplus: ${JSON.stringify(data)}`);
}

// SMTP 邮件
async function sendSmtp(
  config: NotifyConfig['smtp'], event: NotificationEvent, text: string, emailHtml?: string,
): Promise<void> {
  await sendSmtpMail(
    { host: config.host, port: Number(config.port) || 465, username: config.username, password: config.password, from: config.from || config.username, to: config.to },
    `CDT Monitor · ${event.title}`,
    // 有结构化邮件 HTML 时优先用，否则回落到「纯文本转段落」的旧渲染
    emailHtml || renderEmail(event, text),
  );
}

export interface ChannelResult {
  channel: string;
  ok: boolean;
  error?: string;
}

// 一份事件的多形态正文。三个字段分开是因为各通道的标记语法互不兼容：
// Telegram 只认极小的标签子集（<b>/<i>/<code>/<pre>/<a>），邮件则需要完整 HTML 文档。
export interface EventBodies {
  /** 纯文本：Server酱 / PushPlus / Webhook，也是 Telegram 的降级形态 */
  text?: string;
  /** Telegram HTML（仅限 Telegram 支持的标签子集） */
  telegramHtml?: string;
  /** 邮件 HTML（完整文档） */
  emailHtml?: string;
}

/**
 * 生成一份事件的全部正文形态（B5）。
 *
 * 分工：
 *  - text：所有通道的兜底，也是 Telegram 400 时降级用的文本；
 *  - telegramHtml：仅用 Telegram 支持的标签子集（<b>），第一个标签必须成对闭合，
 *    否则整条消息会被 400 拒收（A8 的降级路径兜底）；
 *  - emailHtml：完整 HTML 文档，邮件客户端不认 Telegram 标签。
 *
 * 兼容性红线：用户填了自定义模板时**不做 HTML**，仍然只发纯文本。
 * 原因：模板是用户自由文本，可能含 < > & 或 Telegram 不认识的标签，
 * 强行包一层 HTML 会让原本能发的消息变成 400。
 */
export function buildBodies(config: NotifyConfig, event: NotificationEvent): EventBodies {
  const custom = String(config.template?.body ?? '').trim();
  const text = event.text ?? (custom ? renderTemplate(custom, event) : eventText(event));
  // 日报等自带正文的事件仍可享受富文本；只有「用户自定义模板」保持纯文本
  if (custom && !event.text) return { text };
  return { text, telegramHtml: toTelegramHtml(text), emailHtml: toEmailHtml(event, text) };
}

/** 纯文本 → Telegram HTML：首行加粗，其余逐行转义（不改变原有换行结构） */
export function toTelegramHtml(text: string): string {
  const lines = String(text ?? '').split('\n');
  if (lines.length === 0) return '';
  const head = `<b>${escapeHtml(lines[0])}</b>`;
  const rest = lines.slice(1).map((l) => escapeHtml(l)).join('\n');
  return rest ? `${head}\n${rest}` : head;
}

/** 纯文本 → 邮件 HTML：保留换行与空格，避免把结构化正文压成一坨 */
export function toEmailHtml(event: NotificationEvent, text: string): string {
  const body = escapeHtml(text).replace(/\n/g, '<br>');
  return `<!doctype html><html><body style="margin:0;background:#f2f2f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1c1c1e"><table width="100%"><tr><td align="center" style="padding:40px 20px"><table width="100%" style="max-width:560px;background:#ffffff;border:1px solid #e5e5ea;border-radius:24px"><tr><td style="padding:32px"><div style="font-size:11px;font-weight:800;letter-spacing:.16em;color:#6e6e73">CDT MONITOR</div><h1 style="font-size:22px;margin:10px 0 18px">${escapeHtml(event.title)}</h1><div style="font-size:14px;line-height:1.85;white-space:normal">${body}</div></td></tr></table></td></tr></table></body></html>`;
}

// 把事件发往所有已配置且启用的通道（only 指定时只发该通道），返回各通道结果（不抛错）
// bodies 不传时各通道只用纯文本（向后兼容旧调用）
export async function deliverEvent(
  config: NotifyConfig, event: NotificationEvent, only?: string, bodies?: EventBodies,
): Promise<ChannelResult[]> {
  const channels = activeChannels(config);
  const results: ChannelResult[] = [];
  // 统一渲染一次正文：自定义模板（若有）→ 各通道共用
  const text = bodies?.text ?? renderTemplate(config.template?.body, event);
  for (const channel of channels) {
    if (only && channel !== only) continue;
    try {
      if (channel === 'telegram') await sendTelegram(config.telegram, event, text, bodies?.telegramHtml);
      else if (channel === 'webhook') await sendWebhook(config.webhook, event, text);
      else if (channel === 'serverchan') await sendServerChan(config.serverchan, event, text);
      else if (channel === 'pushplus') await sendPushPlus(config.pushplus, event, text);
      else if (channel === 'smtp') await sendSmtp(config.smtp, event, text, bodies?.emailHtml);
      results.push({ channel, ok: true });
    } catch (err) {
      // 必须脱敏：错误串会落 D1（outbox.error），里面可能夹带 bot token / webhook url
      results.push({ channel, ok: false, error: safeError(err, config) });
    }
  }
  return results;
}

export function hasActiveChannel(config: NotifyConfig): boolean {
  return activeChannels(config).length > 0;
}

function renderEmail(event: NotificationEvent, text: string): string {
  // 逐行渲染：把自定义/默认文本按行展示，其余事件字段作为表格
  const lines = String(text || '').split('\n').filter((l) => l.trim() !== '');
  let bodyHtml = '';
  for (const line of lines) {
    bodyHtml += `<p style="margin:0 0 8px;color:#1c1c1e">${escapeHtml(line)}</p>`;
  }
  let rows = '';
  for (const [k, v] of Object.entries(event.fields)) {
    rows += `<tr><td style="padding:12px 0;color:#8e8e93;border-bottom:1px solid #eee">${escapeHtml(k)}</td><td style="padding:12px 0;text-align:right;font-weight:700;border-bottom:1px solid #eee">${escapeHtml(v)}</td></tr>`;
  }
  return `<!doctype html><html><body style="margin:0;background:#f2f2f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1c1c1e"><table width="100%"><tr><td align="center" style="padding:40px 20px"><table width="100%" style="max-width:560px;background:rgba(255,255,255,.92);border:1px solid #fff;border-radius:28px;box-shadow:0 24px 48px -12px rgba(0,0,0,.08)"><tr><td style="padding:36px"><div style="font-size:11px;font-weight:800;letter-spacing:.16em;color:#6e6e73">CDT MONITOR</div><h1 style="font-size:26px;margin:10px 0">${escapeHtml(event.title)}</h1>${bodyHtml}<table width="100%" style="margin-top:24px;border-top:1px solid #eee">${rows}</table></td></tr></table></td></tr></table></body></html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function replacements(event: NotificationEvent, text: string): Record<string, string> {
  const traffic = (event.fields['当前流量'] ?? '').replace(/GB$/, '').trim();
  const threshold = (event.fields['设定阈值'] ?? '').replace(/%$/, '').trim();
  // 流量上限：从「流量上限」字段取（去 GB），与阈值分开——此前误把阈值当上限
  const maxTraffic = (event.fields['流量上限'] ?? '').replace(/GB$/, '').trim();
  const createdAt = new Date(event.createdAt).toISOString();
  return {
    '#TITLE#': event.title,
    '#MSG#': text,
    '#ACCOUNT#': String(event.accountId),
    '#ACCOUNT_ID#': String(event.accountId),
    '#TRAFFIC#': traffic,
    '#TRAFFIC_GB#': traffic,
    '#MAX_TRAFFIC#': maxTraffic,
    '#THRESHOLD_PERCENT#': threshold,
    '#INSTANCE#': event.fields['实例'] ?? '',
    '#STATUS#': event.fields['实例状态'] ?? '',
    '#TYPE#': event.type,
    '#CREATED_AT#': createdAt,
    '#TIME#': createdAt,
  };
}

function replaceTemplate(input: string, reps: Record<string, string>, urlEncode: boolean): string {
  let out = input;
  for (const [k, v] of Object.entries(reps)) {
    // 非 urlEncode（JSON body）分支：JSON.stringify 已经把 " \ 换行等都转义好了，
    // 模板里占位符本身写在引号内（如 {"msg":"{{message}}"}}），所以只需剥掉首尾那对引号。
    // 实测：值含引号/反斜杠/换行/制表符时，插入后 JSON.parse 均合法——**不要**在这里再做二次转义，
    // 那会把 \" 变成 \\\" 反而破坏 JSON。slice 比 /^"|"$/g 更直白地表达「去首尾引号」。
    out = out.split(k).join(urlEncode ? encodeURIComponent(v) : JSON.stringify(v).slice(1, -1));
  }
  return out;
}
