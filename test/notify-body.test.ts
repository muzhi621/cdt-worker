// 通知正文（A6）：结构化默认正文 + 自定义模板优先级。
// 这里锁死的是「改默认格式不能影响已配置模板的用户」—— 那是最容易被回归破坏的一条。
import { describe, it, expect } from 'vitest';
import { renderTemplate, type NotificationEvent } from '../src/notify/service';

const event: NotificationEvent = {
  id: 'e1',
  type: 'threshold',
  title: '流量阈值告警',
  summary: '账号 hk-1 的流量使用率达到 92.00%。',
  accountId: 3,
  createdAt: '2026-12-02T02:00:00.000Z',
  fields: {
    账号: 'LTAI5tE***',
    机器名: 'hk-1',
    备注: 'hk-1',
    地区: '中国香港',
    地域ID: 'cn-hongkong',
    实例: 'i-abc123',
    停机模式: '节省停机',
    定时模式: '每日定时',
    开机时间: '08:00',
    关机时间: '23:00',
    已用流量: '184.00 GB',
    流量上限: '200.00 GB',
    剩余流量: '16.00 GB',
    使用率: '92.00%',
    阈值: '90%',
    实例状态: 'Running',
    账户余额: '50.00 CNY',
    使用金额: '1.20',
    时间: '2026/12/2 10:00:00',
    时区: 'Asia/Shanghai',
    当前流量: '184.00 GB',
    设定阈值: '90%',
  },
};

describe('自定义模板优先（兼容性锁死）', () => {
  it('填了模板时完全按模板输出，不掺入默认结构', () => {
    const out = renderTemplate('【{{机器名}}】{{实例状态}} 已用 {{已用流量}}', event);
    expect(out).toBe('【hk-1】Running 已用 184.00 GB');
    expect(out).not.toContain('CDT Monitor');
  });

  it('模板里未知变量替换为空串（不留下 {{xxx}} 残骸）', () => {
    const out = renderTemplate('A{{不存在的变量}}B', event);
    expect(out).toBe('AB');
  });

  it('模板为空白时回落到结构化默认正文', () => {
    expect(renderTemplate('   ', event)).toContain('【CDT Monitor】流量阈值告警');
    expect(renderTemplate('', event)).toContain('【CDT Monitor】流量阈值告警');
  });
});

describe('结构化默认正文', () => {
  const text = renderTemplate('', event);

  it('首行是标题，第二行是「机器名 · 脱敏 AK」', () => {
    const lines = text.split('\n');
    expect(lines[0]).toBe('【CDT Monitor】流量阈值告警');
    expect(lines[1]).toBe('hk-1 · LTAI5tE***');
  });

  it('状态行带三色球（Running → 绿）', () => {
    expect(text).toContain('🟢 Running');
  });

  it('流量行合并已用/上限/百分比', () => {
    expect(text).toContain('流量　184.00 GB / 200.00 GB（92.00%）');
    expect(text).toContain('剩余　16.00 GB');
  });

  it('地区与实例分行，便于多台机器对齐扫读', () => {
    expect(text).toContain('地区　中国香港（cn-hongkong）');
    expect(text).toContain('实例　i-abc123');
  });

  it('余额与本月金额合并成一行', () => {
    expect(text).toContain('余额 50.00 CNY · 本月 1.20');
  });

  it('事件特有字段（设定阈值）保留在补充区', () => {
    expect(text).toContain('设定阈值：90%');
  });

  it('当前流量与已用流量重复，不再重复输出', () => {
    expect(text).not.toContain('当前流量：');
  });

  it('摘要作为末段保留', () => {
    expect(text.trim().endsWith('达到 92.00%。')).toBe(true);
  });

  it('Stopped 用白球、中间态用蓝球', () => {
    const stopped = renderTemplate('', { ...event, fields: { ...event.fields, 实例状态: 'Stopped' } });
    expect(stopped).toContain('⚪ Stopped');
    const starting = renderTemplate('', { ...event, fields: { ...event.fields, 实例状态: 'Starting' } });
    expect(starting).toContain('🔵 Starting');
  });

  it('字段缺失时不留空行或 undefined', () => {
    const sparse = renderTemplate('', {
      ...event,
      summary: '',
      fields: { 机器名: 'only-name' },
    });
    expect(sparse).not.toContain('undefined');
    expect(sparse).not.toContain('null');
    expect(sparse.split('\n').filter((l) => l.trim() === '').length).toBe(0);
  });
});
