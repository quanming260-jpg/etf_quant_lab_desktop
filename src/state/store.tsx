// 共享状态：数据集 + 全局选中（run/日期/标的/K线周期/复权/锁定/交易） + 数据加载（local 按需 API / demo 内置 / import 内存）
import React, { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { Dataset, Meta, RunBundle, RunSummary, BarFile, IntradayData, Mode } from '../types';
import { datasetFromPackage, validateImportObject, findDefaultSelection } from '../lib/demo';
import { getProvider } from '../providers/registry';
import { buildTradeModel } from '../lib/enrich';
import { normalizeBarsFile, normalizeRunBundle } from '../lib/normalize';

/** demo / import 模式缺数据时的统一说明文案：只解释缺失，绝不回源 /api */
function nonLocalReason(ds: Dataset, what: string): string {
  return ds.mode === 'demo'
    ? `合成演示模式未内置${what}：静态演示仅使用浏览器内置的合成数据，不请求本地 /api`
    : ds.mode === 'desktop'
      ? `桌面模式未提供${what}：当前数据源/运行未包含该项`
      : `本地导入模式未包含${what}：仅使用浏览器内存中的导入数据包，不请求本地 /api`;
}
/** 仅 local（研究快照）与 desktop（本机直跑）允许通过适配器访问 /api；demo / import 一律拦截 */
function canAccessNetwork(ds: Dataset | null | undefined): boolean {
  if (!ds || !(ds.mode === 'local' || ds.mode === 'desktop')) return false;
  try { return getProvider().network; } catch { return false; }
}
/** 记录缺失原因（幂等）并触发一次重渲染，供页面展示友好提示；不发起任何网络请求 */
function markMissing(ds: Dataset, key: string, reason: string, dispatch: React.Dispatch<any>): void {
  if (ds.intradayMissing[key] === reason) return;
  ds.intradayMissing[key] = reason;
  Promise.resolve().then(() => { try { dispatch({ type: 'bump' }); } catch { /* noop */ } });
}

const DAYS: Record<string, string[]> = {
  '1D': ['2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05', '2024-01-08'],
  '5D': ['2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05', '2024-01-08', '2024-01-09', '2024-01-10', '2024-01-11', '2024-01-12', '2024-01-15'],
  '1M': [], '3M': [], '6M': [], '1Y': [], '3Y': [], 'YTD': [], 'All': [],
};

export interface AppState {
  dataset: Dataset | null;
  loading: string; error: string | null;
  runId: string | null;
  bundle: RunBundle | null;
  date: string; dateIdx: number; dateInit: boolean;
  locked: boolean; hoverDate: string | null;
  code: string; tf: 'day' | 'week' | 'month' | '30m' | '5m'; adjust: 'raw' | 'split' | 'qfq' | 'hfq';
  viewDays: number; // 0 = 默认(60 根)
  tradeSeq: number | null; roundId: number | null;
  selectionVersion: number;
  klineRange: [string, string] | null; // 用户显式缩放的 K 线日期区间（不影响账户回测区间）
  blind: boolean; blindMaxDate: string | null;
  focusSeq: number; // 触发滚动定位
  showMarkers?: undefined;
  pendingRun?: string;
  codeUserTag?: number; // 用户显式选定标的的时间戳（>0 表示用户已主动选择，异步初始化不得覆盖）
}

const init: AppState = {
  dataset: null, loading: '', error: null, runId: null, bundle: null, date: '', dateIdx: 0, dateInit: false,
  locked: false, hoverDate: null, code: '', tf: 'day', adjust: 'raw', viewDays: 0, tradeSeq: null, roundId: null, selectionVersion: 0,
  klineRange: null, blind: false, blindMaxDate: null, focusSeq: 0,
};

function reducer(s: AppState, a: any): AppState {
  if (a.type !== 'dataset' && !s.dataset) return s;
  switch (a.type) {
    case 'dataset': {
      const ds: Dataset = a.ds;
      const sel = a.sel || findDefaultSelection(ds, ds.bars);
      const bk = a.bundle || ds.bundle || ds.bundles[sel.runId] || null;
      const date = sel.date || (bk && bk.daily.length ? bk.daily[bk.daily.length - 1].d : '');
      return { ...init, dataset: ds, runId: sel.runId, bundle: bk, pendingRun: bk ? undefined : sel.runId, date, dateInit: true, locked: true, code: sel.code || '' };
    }
    case 'init_code': {
      if (s.codeUserTag) return s;
      if (s.code && a.mode !== 'force') return s;
      return { ...s, code: a.code || s.code };
    }
    case 'select_run': { const target = s.dataset?.bundles[a.runId]; return { ...s, runId: a.runId, bundle: target || s.bundle, pendingRun: target ? undefined : a.runId, tradeSeq: null, roundId: null, selectionVersion: s.selectionVersion + 1 }; }
    case 'set_run': {
      const ds = s.dataset!; const b = ds.bundles[a.runId];
      if (!b) return s;
      const keepDate = a.keepDate && s.date && b.daily.some((d) => d.d === s.date) ? s.date : b.daily[b.daily.length - 1].d;
      return { ...s, runId: a.runId, bundle: a.bundle || b, pendingRun: undefined, date: keepDate, locked: true, tradeSeq: null, roundId: null, selectionVersion: s.selectionVersion + 1, dateInit: true };
    }
    case 'select_date': {
      const b = s.bundle; if (!b) return s;
      const dates = b.daily.map((d) => d.d);
      let target = a.date as string;
      if (!dates.includes(target)) {
        // 非交易日：不偷偷替换日期，改为最近的前一个交易日并给出标记
        let prev = dates[0];
        for (const d of dates) { if (d <= target) prev = d; else break; }
        target = prev;
      }
      const idx = dates.indexOf(target);
      return { ...s, date: target, dateIdx: idx, locked: a.locked ?? true, tradeSeq: a.tradeSeq ?? null, selectionVersion: s.selectionVersion + 1 };
    }
    case 'hover': return { ...s, hoverDate: a.date };
    case 'set_code': return { ...s, code: a.code || s.code, codeUserTag: a.userPicked ? (s.codeUserTag || Date.now()) : s.codeUserTag, tradeSeq: a.tradeSeq !== undefined ? a.tradeSeq : null, roundId: a.roundId !== undefined ? a.roundId : null };
    case 'set_tf': return { ...s, tf: a.tf, viewDays: 0, klineRange: null };
    case 'set_adjust': return { ...s, adjust: a.adjust };
    case 'set_view': return { ...s, viewDays: a.viewDays, klineRange: null };
    case 'set_trade': return { ...s, tradeSeq: a.seq, roundId: a.roundId ?? null, selectionVersion: s.selectionVersion + 1, focusSeq: s.focusSeq + 1 };
    case 'clear_trade': return { ...s, tradeSeq: null, roundId: null };
    case 'set_blind': {
      if (!a.on) return { ...s, blind: false, blindMaxDate: null };
      return { ...s, blind: true, blindMaxDate: s.date };
    }
    case 'set_blind_date': return { ...s, blindMaxDate: a.date };
    case 'kline_zoom': return { ...s, klineRange: a.range };
    case 'nav_to_kline': return { ...s, selectionVersion: s.selectionVersion + 1, focusSeq: s.focusSeq + 1 };
    case 'bump': return { ...s, bundle: a.bundle ?? s.bundle, selectionVersion: s.selectionVersion + 1 };
    case 'set_error': return { ...s, error: a.text };
    case 'error': return { ...s, error: a.text };
    default: return s;
  }
}

interface Ctx { s: AppState; dispatch: React.Dispatch<any>; loadRun: (runId: string) => RunBundle | null; loadBars: (code: string, force?: boolean) => BarFile | null; loadIntraday: (code: string, tf: '30m' | '5m') => IntradayData | null | 'missing' | 'loading'; loadVerification: () => void; loadIntradayVer: () => void; loadComparison: () => void; loadDivergence: () => void; importFile: (file: File) => Promise<{ ok: boolean; errors: string[] }>; reloadLocal: () => void; refreshDataset: (selectRunId?: string) => Promise<void>; mode: Mode }
const C = createContext<Ctx | null>(null);
export const useApp = () => { const c = useContext(C); if (!c) throw new Error('AppContext missing'); return c; };

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [s, dispatch] = useReducer(reducer, init);
  const ref = useRef<AppState>(s); ref.current = s;
  const [verLoaded, setVerLoaded] = useState(false); const [ivLoaded, setIvLoaded] = useState(false); const [cmpLoaded, setCmpLoaded] = useState(false); const [divLoaded, setDivLoaded] = useState(false);
  const loadingRuns = useRef(new Set<string>());
  const bundleRef = useRef<Record<string, RunBundle>>({});

  const attach = useCallback((runId: string, bIn: RunBundle) => {
    // 统一归一化（幂等）+ 交易回合与 MAE/MFE 模型（每只 ETF 独立日线索引）
    const b = normalizeRunBundle(bIn);
    const model = buildTradeModel(b.orders, b.closed, b.daily, ref.current.dataset?.bars || {});
    bundleRef.current[runId] = { ...b, orders: model.orders, closed: model.closed, rounds: model.rounds };
  }, []);

  const loadRun = useCallback((runId: string) => {
    const ds = ref.current.dataset; if (!ds) return null;
    if (bundleRef.current[runId]) return bundleRef.current[runId];
    if (ds.bundles[runId]) { attach(runId, ds.bundles[runId]); return bundleRef.current[runId]; }
    // 仅 local（研究快照）与 desktop（本机直跑）允许经适配器访问 /api；demo / import 缺数据时只标记缺失原因
    if (!canAccessNetwork(ds)) { markMissing(ds, `__run__|${runId}`, nonLocalReason(ds, '该运行数据'), dispatch); return null; }
    if (loadingRuns.current.has(runId)) return null;
    loadingRuns.current.add(runId);
    getProvider().loadRun(runId)
      .then((bIn) => {
        const b: RunBundle = normalizeRunBundle(bIn);
        ds.bundles[runId] = b;
        attach(runId, b);
        if (ref.current.runId === runId || ref.current.pendingRun === runId) dispatch({ type: 'set_run', runId, keepDate: true, bundle: bundleRef.current[runId] });
        dispatch({ type: 'bump', bundle: ref.current.runId === runId ? bundleRef.current[runId] : undefined });
      })
      .catch((e) => { loadingRuns.current.delete(runId); console.error('[EQL] loadRun fail', String(e).slice(0, 300)); dispatch({ type: 'set_error', text: '加载运行数据失败：' + e.message }); });
    return null;
  }, [attach]);

  const barsLoading = useRef(new Set<string>());
  const barsRetry = useRef(new Map<string, number>());
  const loadBars = useCallback((code: string, force = false) => {
    const ds = ref.current.dataset; if (!ds || !code) return null;
    if (ds.bars[code]) return ds.bars[code];
    if (ds.intradayMissing[`__bars__|${code}`]) return null;
    if (!canAccessNetwork(ds)) { markMissing(ds, `__bars__|${code}`, nonLocalReason(ds, '该标的行情'), dispatch); return null; }
    if (barsLoading.current.has(code)) return null;
    if (force || (barsRetry.current.get(code) || 0) < 2) { barsRetry.current.set(code, (barsRetry.current.get(code) || 0) + 1); } else { ds.intradayMissing[`__bars__|${code}`] = '行情加载失败（已重试，点击重试）'; dispatch({ type: 'bump' }); return null; }
    barsLoading.current.add(code);
    const ridArg = ds.mode === 'desktop' ? (ref.current.runId || undefined) : undefined;
    getProvider().loadBars(code, ridArg).then((raw) => {
      barsLoading.current.delete(code);
      const bf = normalizeBarsFile(raw);
      if (!bf) { ds.intradayMissing[`__bars__|${code}`] = '该标的无有效行情数据'; dispatch({ type: 'bump' }); return; }
      ds.bars[code] = bf; delete ds.intradayMissing[`__bars__|${code}`];
      // K 线先到时重建当前 bundle 的 MAE/MFE 与回合
      if (ref.current.runId && ref.current.bundle) { attach(ref.current.runId, ref.current.bundle); if (ref.current.dataset) ref.current.dataset.bundles[ref.current.runId] = bundleRef.current[ref.current.runId]; }
      dispatch({ type: 'bump' });
    }).catch((e) => { barsLoading.current.delete(code); ds.intradayMissing[`__bars__|${code}`] = '行情加载失败：' + (e?.message || '网络错误'); dispatch({ type: 'bump' }); });
    return null;
  }, [attach]);

  const loadIntraday = useCallback((code: string, tf: '30m' | '5m'): IntradayData | null | 'missing' | 'loading' => {
    const ds = ref.current.dataset; if (!ds) return null;
    const key = `${code}|${tf}`;
    if (ds.intraday[key]) return ds.intraday[key];
    if (key in ds.intradayMissing) return 'missing';
    if (!canAccessNetwork(ds)) { markMissing(ds, key, nonLocalReason(ds, '分钟行情'), dispatch); return 'missing'; }
    ds.intradayMissing[key] = 'loading';
    getProvider().loadIntraday(code, tf).then((raw) => {
      if (raw && raw.available === false) { ds.intradayMissing[key] = raw.reason || '缺少分钟数据'; dispatch({ type: 'bump' }); return; }
      const bars = (raw.bars || []).map((r: any) => ({ dt: r[0], d: r[0].slice(0, 10), t: r[0].slice(11, 16), o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] }));
      ds.intraday[key] = { tf, bars, fullDays: new Set(raw.full_days || []), partialDays: raw.partial_days || {}, start: raw.start, end: raw.end, warnings: raw.warnings || [], source: raw.source };
      delete ds.intradayMissing[key]; dispatch({ type: 'bump' });
    }).catch((e) => { ds.intradayMissing[key] = '请求失败'; dispatch({ type: 'bump' }); });
    return 'loading';
  }, []);

  const loadVerification = useCallback(() => {
    const ds = ref.current.dataset; if (!ds || verLoaded) return; setVerLoaded(true);
    if (ds.verification) { dispatch({ type: 'bump' }); return; }
    if (!canAccessNetwork(ds)) { markMissing(ds, '__verification__', nonLocalReason(ds, '行情双源/账务核验结果'), dispatch); return; }
    getProvider().loadVerification().then((v) => { ds.verification = v; dispatch({ type: 'bump' }); }).catch(() => {});
  }, [verLoaded]);
  const loadIntradayVer = useCallback(() => {
    const ds = ref.current.dataset; if (!ds || ivLoaded) return; setIvLoaded(true);
    if (ds.intradayVerification) { dispatch({ type: 'bump' }); return; }
    if (!canAccessNetwork(ds)) { markMissing(ds, '__intradayVerification__', nonLocalReason(ds, '分钟线核验结果'), dispatch); return; }
    getProvider().loadIntradayVerification().then((v) => { ds.intradayVerification = v; dispatch({ type: 'bump' }); }).catch(() => {});
  }, [ivLoaded]);
  const loadComparison = useCallback(() => {
    const ds = ref.current.dataset; if (!ds || cmpLoaded) return; setCmpLoaded(true);
    if (ds.comparison) { dispatch({ type: 'bump' }); return; }
    if (!canAccessNetwork(ds)) { markMissing(ds, '__comparison__', nonLocalReason(ds, '多策略对比数据'), dispatch); return; }
    getProvider().loadComparison().then((v) => { ds.comparison = v; dispatch({ type: 'bump' }); }).catch(() => {});
  }, [cmpLoaded]);
  const loadDivergence = useCallback(() => {
    const ds = ref.current.dataset; if (!ds || divLoaded) return; setDivLoaded(true);
    // 仅 local/desktop 允许访问 /api；demo / import 使用数据包内自带的 divergence（可能为空）
    if (!canAccessNetwork(ds)) { markMissing(ds, '__divergence__', nonLocalReason(ds, 'E1/E2 分叉对照数据'), dispatch); return; }
    getProvider().loadDivergence().then((v) => { ds.divergence = v; dispatch({ type: 'bump' }); }).catch(() => {});
  }, [divLoaded]);

  const importFile = useCallback(async (file: File) => {
    try {
      // 容忍带 UTF-8 BOM 的 JSON 文件（记事本/Excel 导出常见），再做标准 JSON 解析
      const text = (await file.text()).replace(/^\ufeff/, '');
      let obj: unknown;
      try { obj = JSON.parse(text); } catch { return { ok: false, errors: ['不是合法的 JSON 文件'] }; }
      const r = validateImportObject(obj);
      if (!r.ok) return { ok: false, errors: r.errors };
      const ds = datasetFromPackage(r.pkg!, 'import');
      bundleRef.current = {};
      loadingRuns.current.clear();
      dispatch({ type: 'dataset', ds });
      return { ok: true, errors: [] };
    } catch (e: any) { return { ok: false, errors: ['读取失败：' + (e?.message || e)] }; }
  }, []);

  const reloadLocal = useCallback(() => {
    const P = getProvider();
    // 静态 demo 构建绝不回源；local / desktop 通过适配器重新装载
    if (!P.network) return;
    bundleRef.current = {}; loadingRuns.current.clear(); setVerLoaded(false); setIvLoaded(false); setCmpLoaded(false); setDivLoaded(false);
    P.boot()
      .then(({ dataset: ds, sel }) => { dispatch({ type: 'dataset', ds, sel }); })
      .catch((e) => {
        console.error('[EQL] reload err', String(e?.stack || e).slice(0, 600));
        const hint = P.id === 'desktop' ? '无法连接桌面本机服务（/api）。请通过 ./scripts/start_desktop_demo.sh 启动。' : '无法连接本地只读服务（/api）。请通过 ./scripts/start_local.sh 启动。';
        dispatch({ type: 'set_error', text: hint + (e?.message || '') });
      });
  }, []);

  // 桌面运行台完成后刷新数据集并切换到指定 run_id（也可用于重新拉取 meta/comparison）
  const refreshDataset = useCallback((selectRunId?: string) => {
    const P = getProvider();
    if (!P.network) return Promise.resolve();
    bundleRef.current = {}; loadingRuns.current.clear(); barsLoading.current.clear(); barsRetry.current.clear();
    setVerLoaded(false); setIvLoaded(false); setCmpLoaded(false); setDivLoaded(false);
    return P.boot(selectRunId)
      .then(({ dataset: ds, sel }) => {
        if (sel?.runId && ds.bundles[sel.runId]) attach(sel.runId, ds.bundles[sel.runId]);
        dispatch({ type: 'dataset', ds, sel });
      })
      .catch((e) => { console.error('[EQL] refresh err', String(e?.stack || e).slice(0, 400)); dispatch({ type: 'set_error', text: '刷新运行数据失败：' + (e?.message || e) }); });
  }, [attach]);

  // 若当前 run 的 bundle 尚未就绪（按需加载），自动获取
  useEffect(() => {
    const rid = s.pendingRun || (s.dataset && s.runId && !s.bundle ? s.runId : '');
    if (rid) loadRun(rid);
  }, [s.dataset, s.runId, s.bundle, s.pendingRun, loadRun]);

  // 初始加载：由构建入口安装的数据适配器决定（local / demo / desktop）
  const bootRef = useRef(false);
  useEffect(() => {
    if (bootRef.current) return; bootRef.current = true;
    const q = new URLSearchParams(location.search);
    if (q.get('mode') === 'import') return;
    const P = getProvider();
    P.boot()
      .then(({ dataset: ds, sel }) => { dispatch({ type: 'dataset', ds, sel }); })
      .catch((e) => {
        console.error('[EQL] boot err', String(e?.stack || e).slice(0, 500));
        const hint = P.id === 'desktop' ? '无法连接桌面本机服务（/api）。请通过 ./scripts/start_desktop_demo.sh 启动。' : '无法连接本地只读服务（/api）。请通过 ./scripts/start_local.sh 启动。';
        dispatch({ type: 'set_error', text: hint + (e?.message || '') });
      });
  }, []);

  let mode: Mode = s.dataset?.mode || 'local';
  try { if (!s.dataset) mode = getProvider().id; } catch { /* ignore */ }
  const value = useMemo<Ctx>(() => ({ s, dispatch, loadRun, loadBars, loadIntraday, loadVerification, loadIntradayVer, loadComparison, loadDivergence, importFile, reloadLocal, refreshDataset, mode }), [s, loadRun, loadBars, loadIntraday, loadVerification, loadIntradayVer, loadComparison, loadDivergence, importFile, reloadLocal, refreshDataset, mode]);
  return <C.Provider value={value}>{children}</C.Provider>;
}

/** 当 bundle 变化时确保模型已构建 */
export function useTradeModel() {
  const { s } = useApp(); const b = s.bundle;
  // 盲盘：传入统一截止日（buildTradeModel 内截断行情、前瞻收益与平仓记录；纯函数、不污染输入、可重复执行完全一致）
  const cutDate = s.blind ? (s.blindMaxDate || s.date) : null;
  const barsCount = s.dataset ? Object.keys(s.dataset.bars).length : 0;
  return useMemo(() => {
    if (!b) return null;
    return buildTradeModel(b.orders, b.closed, b.daily, s.dataset?.bars || {}, cutDate);
  }, [b, cutDate, barsCount]);
}

export const dayOptions = (k: string) => DAYS[k] || [];
