// cloudflare:sockets 的单测替身。
// 真实的 cloudflare:sockets 只在 Workers 运行时存在，Node/Vitest 里无法解析，
// 导致任何间接 import src/notify/service.ts（→ smtp.ts）的测试整文件加载失败。
// 这个 stub 只提供签名一致的 connect()，被调用即抛错——单测不应真正发 SMTP；
// 需要验证邮件逻辑时请直接测 renderEmail 之类的纯函数。
export function connect(): never {
  throw new Error('cloudflare:sockets 不在单元测试环境可用');
}
