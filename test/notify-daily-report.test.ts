// 每日汇总日报（B2）的触发窗口边界。
// 窗口判错会直接表现为「日报不发」或「一天发很多次」——两者都很难从现象反推原因，
// 所以把边界抽成纯函数单独锁死。
import { describe, it, expect } from 'vitest';
import { isDailyReportWindow, maybeSendDailyReport, shouldNotify } from '../src/engine/engine';
import { DEFAULT_CONFIG, type Config } from '../src/store/store';

describe('isDailyReportWindow 边界', () => {
  it('23:50 / 23:55 / 23:59 命中', () => {
    expect(isDailyReportWindow(23, 50)).toBe(true);
    expect(isDailyReportWindow(23, 55)).toBe(true);
    expect(isDailyReportWindow(23, 59)).toBe(true);
  });

  it('23:49 不命中（早一分钟也不触发）', () => {
    expect(isDailyReportWindow(23, 49)).toBe(false);
  });

  it('其它小时一律不命中（避免一天多次发送）', () => {
    for (let h = 0; h < 23; h++) expect(isDailyReportWindow(h, 55)).toBe(false);
    expect(isDailyReportWindow(0, 0)).toBe(false);
  });
});

describe('日报开关默认关闭', () => {
  it('默认配置下 shouldNotify(daily) 为 false', () => {
    expect(shouldNotify(DEFAULT_CONFIG, 'daily')).toBe(false);
  });

  it('关闭时不产生任何 D1 读写（函数入口直接返回）', async () => {
    // 用一个「任何访问都算失败」的假 DB：只要函数真的碰了 DB，用例就会抛错
    const poisonous = {
      prepare() { throw new Error('不应访问 D1'); },
      batch() { throw new Error('不应访问 D1'); },
    };
    const env = { DB: poisonous, CDT_MASTER_KEY: '' } as unknown as Parameters<typeof maybeSendDailyReport>[0];
    const config: Config = { ...DEFAULT_CONFIG, notifyOnDaily: false };

    await expect(maybeSendDailyReport(env, config)).resolves.toBeUndefined();
  });
});
