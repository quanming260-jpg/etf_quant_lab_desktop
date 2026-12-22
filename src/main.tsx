import React from 'react';
import { createRoot } from 'react-dom/client';
import './theme.css';
import { AppProvider } from './state/store';
import { App } from './App';
import { setProvider } from './providers/registry';

declare const __APP_MODE__: string;

// 由构建入口注入数据适配器：local（本地研究快照）/ demo（纯合成演示）。
// 桌面版使用独立入口 desktop/main.tsx 安装 desktop 适配器与运行台面板，共享页面不直接导入。
async function bootstrap() {
  if (__APP_MODE__ === 'demo') {
    const m = await import('./providers/demo');
    setProvider(m.createDemoProvider());
  } else {
    const m = await import('./providers/local');
    setProvider(m.createLocalProvider());
  }
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode><AppProvider><App /></AppProvider></React.StrictMode>,
  );
}
void bootstrap();
