/**
 * 面板展示层回归测试（A1/A2/A3/A5）。
 *
 * 前端是单文件内联脚本、无模块导出，沿用 test/web-forms.test.ts 的做法：
 * 从真实源码里切出目标函数，放进 vm 里执行，测的是源码而不是副本。
 *
 * 锁死的三件事：
 *   1. 运行窗口时间轴：跨天窗口必须拆两段，游标位置按时区分钟数换算
 *   2. 费用三列格：剩余流量不能为负、未开启账单时不能把 null 当 0 显示
 *   3. 预算横幅：未超支 / 未设预算时必须为空，超支才出现
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const HTML = readFileSync(resolve(__dirname, '../src/web/index.html'), 'utf8');

function block(start: string, end: string): string {
  const i = HTML.indexOf(start);
  const j = HTML.indexOf(end, i + start.length);
  if (i < 0) throw new Error(`找不到起始标记：${start}`);
  if (j < 0) throw new Error(`找不到结束标记：${end}`);
  return HTML.slice(i, j);
}

const PANEL = block('const STOP_REASON = {', 'async function loadStatus() {');

function panelContext() {
  const bannerHost = { innerHTML: '' };
  const prelude = [
    'function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }',
    'function fmtMoney(v, currency) { if (v == null || v === "") return "—"; const cur = String(currency || "CNY").toUpperCase(); const sym = cur === "CNY" ? "¥" : (cur === "USD" ? "$" : cur + " "); return sym + (Number(v) || 0).toFixed(2); }',
    // __host 由 sandbox 注入，这里不能再 const 声明（会遮蔽外部注入的宿主对象，
    // 导致断言读到的是沙箱自己的空对象）
    'function $(id) { return id === "budget-banner" ? __host : null; }',
  ].join('\n');
  const sandbox = { __host: bannerHost };
  vm.createContext(sandbox);
  vm.runInContext(`${prelude}\n${PANEL}`, sandbox);
  return { ctx: sandbox as unknown as Record<string, (...a: unknown[]) => unknown>, bannerHost };
}

function acct(over: Record<string, unknown> = {}) {
  return {
    id: 1, name: 'hk-1', account: 'LTAI5tE***', status: 'Running',
    used: 20, total: 200, percentage: 10, threshold: 90, overThreshold: false,
    regionId: 'cn-hongkong', regionName: '中国香港', instanceId: 'i-abc',
    startTime: '08:00', stopTime: '23:00', nowMinutes: 720,
    scheduleEnabled: true, cycleEnabled: false, cycleOn: null, cyclePhaseDay: 0,
    shutdownMode: 'StopCharging', balance: 50, cost: 1.2, currency: 'CNY',
    keepAliveOn: true, keepAliveBlocked: true, updatedAt: '2026-12-02 10:00:00',
    ...over,
  };
}

describe('renderWindow 运行窗口时间轴', () => {
  it('单段窗口按分钟换算左偏移与宽度', () => {
    const { ctx } = panelContext();
    const html = String(ctx.renderWindow(acct()));
    expect(html).toContain('运行窗口 08:00–23:00');
    // 08:00 = 480/1440 = 33.333%
    expect(html).toContain('left:33.333%');
    // 15h / 24h = 62.5%
    expect(html).toContain('width:62.500%');
    expect(html).toContain('节省停机');
  });

  it('跨天窗口拆成两段（22:00–06:00）', () => {
    const { ctx } = panelContext();
    const html = String(ctx.renderWindow(acct({ startTime: '22:00', stopTime: '06:00' })));
    const segCount = (html.match(/<i style="left:/g) || []).length;
    expect(segCount).toBe(2);
  });

  it('未启用定时：提示全天运行，不画运行段', () => {
    const { ctx } = panelContext();
    const html = String(ctx.renderWindow(acct({ scheduleEnabled: false })));
    expect(html).toContain('未启用定时开关机');
    expect(html).toContain('全天运行');
  });

  it('循环开关机：显示相位天数与开关机相位', () => {
    const { ctx } = panelContext();
    const onHtml = String(ctx.renderWindow(acct({
      cycleEnabled: true, cycleDays: 10, cyclePhaseDay: 3, cycleOn: true, cycleAnchor: '2026-11-01 00:00:00',
    })));
    expect(onHtml).toContain('循环开关机 · 每 10 天交替');
    expect(onHtml).toContain('第 3/10 天 · 开机相位');
    const offHtml = String(ctx.renderWindow(acct({
      cycleEnabled: true, cycleDays: 10, cyclePhaseDay: 8, cycleOn: false,
    })));
    expect(offHtml).toContain('第 8/10 天 · 关机相位');
  });
});

describe('renderCost 费用三列格', () => {
  it('三个指标齐全，剩余流量 = 上限 - 已用', () => {
    const { ctx } = panelContext();
    const html = String(ctx.renderCost(acct({ used: 20, total: 200 })));
    expect(html).toContain('本月账单');
    expect(html).toContain('账户余额');
    expect(html).toContain('剩余流量');
    expect(html).toContain('180.0 GB');
    expect(html).toContain('¥1.20');
    expect(html).toContain('¥50.00');
  });

  it('用量超上限时剩余显示 0 而非负数', () => {
    const { ctx } = panelContext();
    const html = String(ctx.renderCost(acct({ used: 250, total: 200 })));
    expect(html).toContain('0.0 GB');
    expect(html).not.toContain('-50');
  });

  it('未开启账单：金额显示占位符，不用 0 冒充真实值', () => {
    const { ctx } = panelContext();
    const html = String(ctx.renderCost(acct({ balance: null, cost: null })));
    expect(html).toContain('muted');
    expect(html).toContain('—');
  });
});

describe('账号卡布局回归（防错位）', () => {
  // 这三条锁的是「卡片底部不再挤成一行」：阈值文本 + 保活徽章 + 4 个按钮塞在同一个
  // flex 行里时，320px 宽的卡片放不下 → 按钮折成 2×2，视觉上就是错位。
  it('底部拆成「信息行 + 按钮行」两段', () => {
    expect(HTML).toContain('class="acct-foot-meta"');
    expect(HTML).toContain('class="acct-actions"');
  });

  it('按钮行是四等分网格（不会中途换行）', () => {
    expect(HTML).toMatch(/\.acct-actions\s*\{[^}]*grid-template-columns:\s*repeat\(4/);
  });

  it('卡片是纵向 flex，底部用 margin-top:auto 贴底对齐', () => {
    expect(HTML).toMatch(/\.acct\s*\{[^}]*flex-direction:\s*column/);
    expect(HTML).toMatch(/\.acct-foot\s*\{[^}]*margin-top:\s*auto/);
  });

  it('标题与元信息单行省略（实例 ID 过长不再撑高卡片）', () => {
    expect(HTML).toMatch(/\.acct-meta\s*\{[^}]*text-overflow:\s*ellipsis/);
    expect(HTML).toMatch(/\.acct-name\s*\{[^}]*text-overflow:\s*ellipsis/);
  });

  it('旧的单行账单样式已移除（A3 已改为三列格）', () => {
    expect(HTML).not.toContain('.acct-bill');
  });

  it('保活徽章有三态：关 / 开 / 待命（关机相位不再谎报「开」）', () => {
    expect(HTML).toContain('.pill.kalive-idle');
    expect(HTML).toContain('保活待命');
    // 三态必须由后端 keepAliveActive 驱动，而不是只看开关
    expect(HTML).toContain('a.keepAliveActive');
  });
});

describe('renderBudgetBanner 预算横幅', () => {
  it('未设预算（0）时不出现横幅', () => {
    const { ctx, bannerHost } = panelContext();
    ctx.renderBudgetBanner([acct()], 0);
    expect(bannerHost.innerHTML).toBe('');
  });

  it('未超支时不出现横幅', () => {
    const { ctx, bannerHost } = panelContext();
    ctx.renderBudgetBanner([acct({ cost: 1.2 })], 5);
    expect(bannerHost.innerHTML).toBe('');
  });

  it('超支时给出已用/预算/超出三项金额', () => {
    const { ctx, bannerHost } = panelContext();
    ctx.renderBudgetBanner([acct({ cost: 3 }), acct({ cost: 2.5 })], 5);
    expect(bannerHost.innerHTML).toContain('本月费用已超出预算');
    expect(bannerHost.innerHTML).toContain('¥5.50');
    expect(bannerHost.innerHTML).toContain('¥0.50');
    // 必须明确不触发停机，避免用户误以为会自动关机器
    expect(bannerHost.innerHTML).toContain('不会自动停机');
  });

  it('无账单数据的账号不参与求和', () => {
    const { ctx, bannerHost } = panelContext();
    ctx.renderBudgetBanner([acct({ cost: null }), acct({ cost: 1 })], 100);
    expect(bannerHost.innerHTML).toBe('');
  });
});
