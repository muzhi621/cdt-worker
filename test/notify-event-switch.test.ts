// 事件级通知开关（B1）。
// 两条硬约束：
//   1. 默认值必须等于改造前的实际行为（阈值/保活/状态默认开，定时/日报/余额默认关），
//      否则升级即静默改变用户收到的消息数量；
//   2. status / manual_control / schedule 复用既有开关，不新建重复键。
import { describe, it, expect } from 'vitest';
import { shouldNotify, type NotifyEventType } from '../src/engine/engine';
import { DEFAULT_CONFIG, type Config } from '../src/store/store';

function cfg(over: Partial<Config> = {}): Config {
  return { ...DEFAULT_CONFIG, ...over };
}

describe('默认值必须等于改造前行为', () => {
  it('阈值与保活默认开启（改造前是无条件发送）', () => {
    expect(DEFAULT_CONFIG.notifyOnThreshold).toBe(true);
    expect(DEFAULT_CONFIG.notifyOnKeepalive).toBe(true);
  });

  it('新增事件（日报 / 余额）默认关闭，不开即零行为变化', () => {
    expect(DEFAULT_CONFIG.notifyOnDaily).toBe(false);
    expect(DEFAULT_CONFIG.notifyOnBalance).toBe(false);
  });

  it('定时通知沿用 enableScheduleMail 的既有默认值（关闭）', () => {
    expect(DEFAULT_CONFIG.enableScheduleMail).toBe(false);
    expect(shouldNotify(DEFAULT_CONFIG, 'schedule')).toBe(false);
  });

  it('状态与手动控制沿用 enableStatusChangeNotify 的既有默认值（开启）', () => {
    expect(DEFAULT_CONFIG.enableStatusChangeNotify).toBe(true);
    expect(shouldNotify(DEFAULT_CONFIG, 'status')).toBe(true);
    expect(shouldNotify(DEFAULT_CONFIG, 'manual_control')).toBe(true);
  });
});

describe('复用既有键，不建重复开关', () => {
  it('关掉 enableStatusChangeNotify 后，status 与 manual_control 一起关', () => {
    const c = cfg({ enableStatusChangeNotify: false });
    expect(shouldNotify(c, 'status')).toBe(false);
    expect(shouldNotify(c, 'manual_control')).toBe(false);
    // 不能误伤其他事件
    expect(shouldNotify(c, 'threshold')).toBe(true);
    expect(shouldNotify(c, 'keepalive')).toBe(true);
  });

  it('打开 enableScheduleMail 后，schedule 事件放行', () => {
    expect(shouldNotify(cfg({ enableScheduleMail: true }), 'schedule')).toBe(true);
  });
});

describe('开关互相独立', () => {
  const types: NotifyEventType[] = ['threshold', 'keepalive', 'daily', 'balance'];

  it.each(types)('单独关掉 %s 不影响其余三个', (t) => {
    const key = {
      threshold: 'notifyOnThreshold',
      keepalive: 'notifyOnKeepalive',
      daily: 'notifyOnDaily',
      balance: 'notifyOnBalance',
    }[t as 'threshold' | 'keepalive' | 'daily' | 'balance'] as keyof Config;

    const c = cfg({ [key]: true, notifyOnThreshold: true, notifyOnKeepalive: true, notifyOnDaily: true, notifyOnBalance: true } as Partial<Config>);
    expect(shouldNotify(c, t)).toBe(true);

    const off = { ...c, [key]: false } as Config;
    expect(shouldNotify(off, t)).toBe(false);
    for (const other of types) {
      if (other === t) continue;
      expect(shouldNotify(off, other)).toBe(true);
    }
  });
});
