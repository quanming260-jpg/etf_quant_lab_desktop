// Tauri 桌面运行时数据适配器：零 HTTP，全部通过 Rust 枚举窄命令（IPC）-> 固定 Python Sidecar。
// 仅 desktop/main.tsx 在检测到 Tauri 运行时后动态导入；浏览器打开 8712 仍使用 desktop/httpProvider。
import type { AppProvider, BootResult } from './types';
import type { Dataset, Meta, RunBundle } from '../types';
import { normalizeRunBundle } from '../lib/normalize';
import { pickSelectionForBundle } from './httpProvider';
import { tauriInvoke } from './tauriInvoke';

const EMPTY_SEL = { runId: '', date: '', locked: true, code: '', tf: 'day', adjust: 'raw', tradeSeq: null, roundId: null, source: 'init' };

async function loadRun(runId: string): Promise<RunBundle> {
  const b = await tauriInvoke<any>('desktop_get_run', { runId });
  return normalizeRunBundle({
    summary: b.summary, daily: b.daily, orders: b.orders, closed: b.closed, rounds: b.rounds || [],
  });
}

const boot = async (selectRunId?: string): Promise<BootResult> => {
  const r = await tauriInvoke<any>('desktop_boot');
  const meta = r?.meta;
  if (!meta || !Array.isArray(meta.runs)) throw new Error('桌面引擎返回的 meta 格式异常');
  const ds: Dataset = {
    mode: 'desktop',
    meta: meta as Meta,
    bundle: null as any,
    bundles: {},
    verification: r.verification,
    intradayVerification: r.intraday_verification,
    comparison: r.comparison,
    divergence: r.divergence,
    bars: {},
    intraday: {},
    intradayMissing: {},
    intradayChecked: true,
  };
  const rid = selectRunId || (meta.runs[0] && meta.runs[0].run_id) || '';
  if (rid) {
    const b = await loadRun(rid);
    ds.bundles[rid] = b;
    const sel = pickSelectionForBundle(ds, rid, b);
    return { dataset: ds, sel };
  }
  return { dataset: ds, sel: { ...EMPTY_SEL } };
};

/** 按需取 meta 聚合结果中的单个附件（核验/对比/分叉）；桌面引擎单次 meta 命令已包含全部字段。 */
async function metaPart(key: 'verification' | 'intraday_verification' | 'comparison' | 'divergence'): Promise<any> {
  const r = await tauriInvoke<any>('desktop_boot');
  return r?.[key] ?? null;
}

export function createTauriProvider(): AppProvider {
  return {
    id: 'desktop',
    // network=true 仅表示允许经适配器访问后端（此处为 Rust IPC，不发任何 HTTP 请求）
    network: true,
    boot,
    loadRun,
    loadBars: (code: string, runId?: string) =>
      tauriInvoke('desktop_get_bars', { code, runId: runId || null }),
    loadIntraday: async (code: string, tf: string) => ({
      code, tf, available: false,
      reason: '桌面直跑版未接入分钟行情：仅提供日线，不使用日线模拟分钟线，不伪造分钟成交时刻。',
    }),
    loadVerification: () => metaPart('verification'),
    loadIntradayVerification: () => metaPart('intraday_verification'),
    loadComparison: () => metaPart('comparison'),
    loadDivergence: () => metaPart('divergence'),
  };
}
