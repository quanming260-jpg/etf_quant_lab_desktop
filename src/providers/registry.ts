import type React from 'react';
import type { AppProvider } from './types';

let current: AppProvider | null = null;

export function setProvider(p: AppProvider): void {
  current = p;
}

export function getProvider(): AppProvider {
  if (!current) throw new Error('数据适配器尚未安装（请在入口调用 setProvider）');
  return current;
}

/** 各入口可注册专属运行台面板（desktop 注册「新建回测/策略运行台」；local/demo 不注册）。 */
let runPanel: React.ComponentType | null = null;
export function registerRunPanel(comp: React.ComponentType | null): void {
  runPanel = comp;
}
export function getRunPanel(): React.ComponentType | null {
  return runPanel;
}
