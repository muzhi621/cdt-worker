// 保活门控（用户关注点：**只有「该开机」的状态才允许保活**）。
//
// 规则：每日定时 → 落在运行窗口内；N 天循环 → 处于开机相位；两种都没配 → 常开语义。
// 这条规则此前只写在 processAccount 里，界面上的「保活开」看不到窗口/相位，
// 于是出现「循环关机 + 保活开」的自相矛盾组合。现在收敛成 keepAliveWindowReason，
// 判定（引擎）与展示（summary → 前端徽章）同源。
import { describe, it, expect } from 'vitest';
import { keepAliveWindowReason, isKeepAliveOn, scheduleWindow } from '../src/engine/engine';
import type { Account } from '../src/provider/aliyun';
import type { CyclePhase } from '../src/engine/time';

function acct(over: Record<string, unknown> = {}): Account {
  return {
    id: 1, name: 'a', remark: '', regionId: 'cn-hongkong', instanceId: 'i-1',
    accessKeyId: 'LTAI5tE***', accessKeySecret: 'sk', siteType: 'china',
    maxTraffic: 200, trafficUsed: 0,
    startTime: '08:00', stopTime: '23:00', scheduleEnabled: false,
    cycleEnabled: false, cycleAnchor: '', cycleDays: 10, cycleStartOn: true,
    instanceStatus: 'Stopped', shutdownMode: 'StopCharging', updatedAt: '',
    keepAlive: true,
    ...over,
  } as unknown as Account;
}

const ON_PHASE = { started: true, on: true, boundaryKey: '20261101', boundaryDate: '2026-11-01', phaseDay: 3 } as CyclePhase;
const OFF_PHASE = { started: true, on: false, boundaryKey: '20261101', boundaryDate: '2026-11-01', phaseDay: 8 } as CyclePhase;
const NOT_STARTED = { started: false, on: false, boundaryKey: '', boundaryDate: '', phaseDay: 0 } as CyclePhase;

describe('每日定时窗口', () => {
  it('窗口内允许保活', () => {
    expect(keepAliveWindowReason(acct({ scheduleEnabled: true }), '12:00', null)).toBe('');
  });

  it('窗口外不允许保活（并给出原因）', () => {
    expect(keepAliveWindowReason(acct({ scheduleEnabled: true }), '02:00', null)).toBe('当前不在运行窗口内');
  });

  it('跨天窗口（22:00–06:00）在两端都允许', () => {
    const a = acct({ scheduleEnabled: true, startTime: '22:00', stopTime: '06:00' });
    expect(keepAliveWindowReason(a, '23:30', null)).toBe('');
    expect(keepAliveWindowReason(a, '02:00', null)).toBe('');
    expect(keepAliveWindowReason(a, '12:00', null)).toBe('当前不在运行窗口内');
  });

  it('时刻为空时按 08:00/23:00 兜底（不因此永久跳过保活）', () => {
    expect(scheduleWindow(acct({ startTime: '', stopTime: '' }))).toEqual({ start: '08:00', stop: '23:00' });
    const a = acct({ scheduleEnabled: true, startTime: '', stopTime: '' });
    expect(keepAliveWindowReason(a, '12:00', null)).toBe('');
    expect(keepAliveWindowReason(a, '07:00', null)).toBe('当前不在运行窗口内');
  });
});

describe('N 天循环相位', () => {
  it('开机相位允许保活', () => {
    expect(keepAliveWindowReason(acct({ cycleEnabled: true }), '12:00', ON_PHASE)).toBe('');
  });

  it('关机相位不允许保活（这正是「循环关机 + 保活开」不该矛盾的地方）', () => {
    expect(keepAliveWindowReason(acct({ cycleEnabled: true }), '12:00', OFF_PHASE)).toBe('当前处于循环关机相位');
  });

  it('相位未生效（基准时间未到/非法）时不保活，并说明原因', () => {
    expect(keepAliveWindowReason(acct({ cycleEnabled: true }), '12:00', NOT_STARTED))
      .toBe('循环参数未生效（基准时间未到或非法）');
    expect(keepAliveWindowReason(acct({ cycleEnabled: true }), '12:00', null))
      .toBe('循环参数未生效（基准时间未到或非法）');
  });
});

describe('未配置定时', () => {
  it('常开语义：任何时刻停止都应拉起', () => {
    expect(keepAliveWindowReason(acct(), '00:00', null)).toBe('');
    expect(keepAliveWindowReason(acct(), '23:59', null)).toBe('');
  });
});

describe('两种定时都配时以每日窗口为准', () => {
  // 前端与服务端都强制互斥，这里只验证「脏数据也不会出现两套判定打架」
  it('窗口内允许、窗口外拒绝，不看循环相位', () => {
    const both = acct({ scheduleEnabled: true, cycleEnabled: true });
    expect(keepAliveWindowReason(both, '12:00', OFF_PHASE)).toBe('');
    expect(keepAliveWindowReason(both, '02:00', ON_PHASE)).toBe('当前不在运行窗口内');
  });
});

describe('isKeepAliveOn 总开关', () => {
  it('全局开 + 账号未关 → 生效', () => {
    expect(isKeepAliveOn({ keepAlive: true }, acct({ keepAlive: true }))).toBe(true);
    expect(isKeepAliveOn({ keepAlive: true }, acct({ keepAlive: undefined }))).toBe(true);
  });

  it('全局关 → 不生效', () => {
    expect(isKeepAliveOn({ keepAlive: false }, acct({ keepAlive: true }))).toBe(false);
  });

  it('账号级关掉 → 不生效（收窄语义）', () => {
    expect(isKeepAliveOn({ keepAlive: true }, acct({ keepAlive: false }))).toBe(false);
  });
});
