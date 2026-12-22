// 桌面入口：自动检测运行时 —— 安装态 Tauri 走 tauriProvider（零 HTTP、原生对话框、IPC 窄命令）；
// 普通浏览器打开 8712 仍走 httpProvider（createDesktopProvider）。
import React from 'react';
import { createRoot } from 'react-dom/client';
import '../src/theme.css';
import { AppProvider } from '../src/state/store';
import { App } from '../src/App';
import { setProvider, registerRunPanel } from '../src/providers/registry';
import { RunPanel } from './RunPanel';

const IS_TAURI = typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);

async function bootstrap() {
  if (IS_TAURI) {
    const { createTauriProvider } = await import('../src/providers/tauriProvider');
    setProvider(createTauriProvider());
  } else {
    const { createDesktopProvider } = await import('../src/providers/desktop');
    setProvider(createDesktopProvider());
  }
  registerRunPanel(RunPanel);
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <AppProvider>
        <App />
      </AppProvider>
    </React.StrictMode>,
  );
}

void bootstrap();
