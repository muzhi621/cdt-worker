import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

// 仅测试用的模块别名。
// `cloudflare:sockets` 是 Workers 专有模块，Node 下无法解析：任何间接 import
// src/notify/service.ts 的测试都会整文件加载失败。用 stub 顶替，生产代码零改动。
export default defineConfig({
  resolve: {
    alias: {
      'cloudflare:sockets': fileURLToPath(new URL('./test/stubs/cloudflare-sockets.ts', import.meta.url)),
    },
  },
});
