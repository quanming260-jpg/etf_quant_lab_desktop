import type { Dataset, RunBundle } from '../types';

export interface BootResult {
  dataset: Dataset;
  sel?: any;
}

/** 数据适配器契约：local（本地研究快照）/ demo（公网纯合成）/ desktop（本机桌面直跑，独立引擎 + 本地缓存）。 */
export interface AppProvider {
  id: 'local' | 'demo' | 'desktop';
  /** 是否允许与 /api 通信（demo 恒为 false，导入模式由 store 依据 ds.mode 继续拦截）。 */
  network: boolean;
  boot(selectRunId?: string): Promise<BootResult>;
  loadRun(runId: string): Promise<RunBundle>;
  loadBars(code: string, runId?: string): Promise<any>;
  loadIntraday(code: string, tf: string): Promise<any>;
  loadVerification(): Promise<any>;
  loadIntradayVerification(): Promise<any>;
  loadComparison(): Promise<any>;
  loadDivergence(): Promise<any>;
}
