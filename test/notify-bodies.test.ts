// 正文双版本渲染（B5）：纯文本 / Telegram HTML / 邮件 HTML。
// 关键红线：用户填了自定义模板时不得引入 HTML —— 模板是自由文本，
// 含 < > & 或 Telegram 不认识的标签时，包一层 HTML 会让原本能发的消息变成 400。
import { describe, it, expect } from 'vitest';
import { buildBodies, toTelegramHtml, toEmailHtml, type NotifyConfig, type NotificationEvent } from '../src/notify/service';

function cfg(body = ''): NotifyConfig {
  return {
    telegram: { enabled: false, token: '', chatId: '', proxyType: 'none', proxyUrl: '' },
    webhook: { enabled: false, url: '', method: 'POST', type: 'JSON', provider: 'generic', headers: '', secret: '', body: '' },
    serverchan: { enabled: false, sendKey: '' },
    pushplus: { enabled: false, token: '' },
    smtp: { enabled: false, host: '', port: 465, username: '', password: '', from: '', to: '' },
    template: { body },
  };
}

function ev(over: Partial<NotificationEvent> = {}): NotificationEvent {
  return {
    id: 'e1', type: 'threshold', title: '流量阈值告警', summary: '使用率达到 92%',
    accountId: 3, fields: { 机器名: 'hk-1', 账号: 'LTAI5tE***', 实例状态: 'Running', 已用流量: '184.00 GB' },
    createdAt: '2026-12-02T00:00:00.000Z',
    ...over,
  };
}

describe('默认正文：三形态齐全', () => {
  const bodies = buildBodies(cfg(), ev());

  it('纯文本保留结构化内容', () => {
    expect(bodies.text).toContain('【CDT Monitor】流量阈值告警');
  });

  it('Telegram HTML 首行加粗', () => {
    expect(bodies.telegramHtml).toBeDefined();
    expect(bodies.telegramHtml!.startsWith('<b>【CDT Monitor】流量阈值告警</b>')).toBe(true);
  });

  it('邮件 HTML 是完整文档且保留换行', () => {
    expect(bodies.emailHtml).toBeDefined();
    expect(bodies.emailHtml!).toContain('<!doctype html>');
    expect(bodies.emailHtml!).toContain('<br>');
  });
});

describe('自定义模板：保持纯文本（兼容红线）', () => {
  const bodies = buildBodies(cfg('【{{机器名}}】{{实例状态}}'), ev());

  it('按模板渲染', () => {
    expect(bodies.text).toBe('【hk-1】Running');
  });

  it('不生成任何 HTML，避免模板里的特殊字符触发 400', () => {
    expect(bodies.telegramHtml).toBeUndefined();
    expect(bodies.emailHtml).toBeUndefined();
  });
});

describe('事件自带正文（日报）', () => {
  it('优先使用 event.text，并仍生成 HTML', () => {
    const bodies = buildBodies(cfg('这个模板不该被用到'), ev({ text: '【CDT Monitor】每日汇总\n账号 A 正常' }));
    expect(bodies.text).toContain('每日汇总');
    expect(bodies.text).not.toContain('这个模板不该被用到');
    expect(bodies.telegramHtml).toBeDefined();
  });
});

describe('HTML 转义', () => {
  it('Telegram 侧转义尖括号与 &，防止解析失败', () => {
    const html = toTelegramHtml('标题 <script>\n内容 a & b');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('a &amp; b');
    expect(html).not.toContain('<script>');
  });

  it('只有一行时不追加多余换行', () => {
    expect(toTelegramHtml('单行')).toBe('<b>单行</b>');
  });

  it('邮件侧转义并保留换行', () => {
    const html = toEmailHtml(ev(), '第一行 <b>\n第二行');
    expect(html).toContain('&lt;b&gt;');
    expect(html).toContain('第一行');
    expect(html).toContain('<br>');
  });
});
