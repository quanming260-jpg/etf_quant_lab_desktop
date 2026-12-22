// 公开隔离版（public）空面板：不包含任何扩展同步 UI、命令或配置入口（物理不打包好友版同步组件）。
import React from 'react';
import type { DesktopJob } from './api';

export interface ExtraPanelProps {
  catalog: any;
  dataSource: 'synthetic' | 'public' | 'csv';
  params: any;
  validateParams: () => string | null;
  beginJob: (mk: () => Promise<DesktopJob>) => Promise<void> | void;
  say: (text: string, kind?: 'info' | 'ok' | 'err') => void;
  reloadCatalog: () => Promise<any>;
  busy?: boolean;
}

export const ExtraPanel: React.FC<ExtraPanelProps> = (_p) => null;
