import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

/**
 * 桌面版独立构建入口（EQL_EDITION=public|friends，默认 friends）：
 * - 专用入口 desktop/index.html → desktop/main.tsx，仅此入口安装 desktop provider 与运行台面板；
 * - 共享页面不直接导入 desktop/ 或网络抓取模块；
 * - 输出 dist-desktop（相对资源、关闭 sourcemap、不复制 publicDir、不代理 8710）；
 */
export default defineConfig(() => {
  const edition = process.env.EQL_EDITION === 'public' ? 'public' : 'friends';
  return {
    root: path.resolve(__dirname, 'desktop'),
    base: './',
    publicDir: false,
    plugins: [react()],
    define: {
      __APP_MODE__: JSON.stringify('desktop'),
      __DESKTOP_BUILD__: JSON.stringify(true),
      __EQL_EDITION__: JSON.stringify(edition),
    },
    build: {
      outDir: path.resolve(__dirname, 'dist-desktop'),
      emptyOutDir: true,
      sourcemap: false,
      chunkSizeWarningLimit: 1600,
      rollupOptions: {
        input: path.resolve(__dirname, 'desktop/index.html'),
        output: { manualChunks: { echarts: ['echarts'] } },
      },
    },
    server: { host: '127.0.0.1', port: 5176 },
    preview: { host: '127.0.0.1', port: 5177 },
  };
});
