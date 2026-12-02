// 通知投递安全（A7 凭据脱敏 / A8 长度保护与降级 / A9 三态日志前置条件）
// 这些用例锁死的是「失败路径不能把凭据写进 D1」与「超长正文不能让整条通知丢失」。
import { describe, it, expect, vi, afterEach } from 'vitest';
import { redactSecrets, truncateByLines, deliverEvent, type NotifyConfig } from '../src/notify/service';

const TOKEN = '847123456:AAFakeTokenValueShouldNeverLeak';

function cfg(over: Partial<NotifyConfig> = {}): NotifyConfig {
  return {
    telegram: { enabled: true, token: TOKEN, chatId: '123', proxyType: 'none', proxyUrl: '' },
    webhook: { enabled: false, url: '', method: 'POST', type: 'JSON', provider: 'generic', headers: '', secret: '', body: '' },
    serverchan: { enabled: false, sendKey: '' },
    pushplus: { enabled: false, token: '' },
    smtp: { enabled: false, host: '', port: 465, username: '', password: '', from: '', to: '' },
    template: { body: '' },
    ...over,
  };
}

const event = {
  id: 'e1', type: 'threshold', title: '流量阈值告警', summary: '使用率达到 92%',
  accountId: 3, fields: { 机器名: 'hk-1' }, createdAt: '2026-12-02T00:00:00.000Z',
};

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('redactSecrets', () => {
  it('按配置值精确替换 Telegram token', () => {
    const out = redactSecrets(`请求 /bot${TOKEN}/sendMessage 失败`, cfg());
    expect(out).not.toContain(TOKEN);
    expect(out).toContain('***');
  });

  it('配置缺失时用正则兜底（配置值已轮换 / 未加载）', () => {
    const out = redactSecrets('https://api.telegram.org/bot123456:AAHotherSecretValue/sendMessage');
    expect(out).toContain('/bot***');
    expect(out).not.toContain('AAHotherSecretValue');
  });

  it('打码查询参数里的 token / access_token', () => {
    const out = redactSecrets('GET https://x.test/hook?access_token=abcdef123&a=1');
    expect(out).toContain('access_token=***');
    expect(out).not.toContain('abcdef123');
  });

  it('超过 300 字符截断，避免把 D1 行撑爆', () => {
    const out = redactSecrets('x'.repeat(1000));
    expect(out.length).toBeLessThanOrEqual(301);
    expect(out.endsWith('…')).toBe(true);
  });
});

describe('truncateByLines', () => {
  it('未超限时原样返回', () => {
    expect(truncateByLines('a\nb', 100)).toBe('a\nb');
  });

  it('按整行截断并追加省略提示（不切半行）', () => {
    const out = truncateByLines('line1\nline2\nline3', 12);
    expect(out.startsWith('line1\nline2')).toBe(true);
    expect(out).toContain('已截断');
    // 不能出现被切断的半行
    expect(out).not.toContain('lin3');
  });

  it('单行本身超限时退化为字符截断，保证仍可发送', () => {
    const out = truncateByLines('y'.repeat(50), 10);
    expect(out.length).toBeLessThanOrEqual(10);
  });
});

describe('deliverEvent 失败路径', () => {
  it('投递异常的原始信息含 token 时，返回的 error 必须已脱敏', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error(`connect failed: https://api.telegram.org/bot${TOKEN}/sendMessage`);
    }));
    const results = await deliverEvent(cfg(), event);
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(false);
    expect(results[0].error).not.toContain(TOKEN);
    expect(results[0].error).toContain('***');
  }, 10_000);

  it('Telegram HTML 返回 400 时降级为纯文本重发（拒绝整条丢失）', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = String(init.body);
      seen.push(body);
      // 第一次（带 parse_mode=HTML）返回 400，模拟 HTML 解析失败
      if (body.includes('parse_mode=HTML')) {
        return { status: 400, text: async () => 'Bad Request: can\'t parse entities' } as unknown as Response;
      }
      return { status: 200, text: async () => 'ok' } as unknown as Response;
    }));
    const results = await deliverEvent(cfg(), event, undefined, {
      text: '纯文本正文',
      telegramHtml: '<b>富文本正文</b>',
    });
    expect(results[0].ok).toBe(true);
    // 第一次 HTML、第二次纯文本
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain('parse_mode=HTML');
    expect(seen[1]).not.toContain('parse_mode=HTML');
  });
});
