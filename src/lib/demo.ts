// 本地导入解析器（仅内存解析，不上传）与演示数据模式共用：把最小 JSON 包整理成 Dataset。
import type { Dataset, Meta, RunBundle, BarFile } from '../types';
import { normalizeBarsFile, normalizeRunBundle } from './normalize';
import type { ImportPackage } from './demoData';
export type { ImportPackage } from './demoData';

const REQUIRED_RUN_KEYS = ['run_id', 'strategy_id', 'engine_code', 'window', 'capital', 'start', 'end'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function validateImportObject(obj: unknown): { ok: boolean; errors: string[]; pkg?: ImportPackage } {
  const errors: string[] = [];
  if (!obj || typeof obj !== 'object') return { ok: false, errors: ['内容不是 JSON 对象'] };
  const o = obj as any;
  if (o.format !== 'etf-quant-lab-import') errors.push('缺少 format="etf-quant-lab-import"');
  if (o.version !== 1) errors.push('不支持的 version（仅支持 1）');
  if (!o.meta || !Array.isArray(o.meta?.runs)) errors.push('缺少 meta.runs');
  if (!o.runs || typeof o.runs !== 'object') errors.push('缺少 runs 数据');
  else {
    const rids = Array.isArray(o.meta?.runs) ? o.meta.runs.map((r: any) => r.run_id) : [];
    for (const rid of rids) {
      const r = o.runs[rid];
      if (!r || typeof r !== 'object') { errors.push(`runs[${rid}] 缺少数据`); continue; }
      if (!Array.isArray(r.daily) || r.daily.length === 0) { errors.push(`runs[${rid}].daily 为空或缺失（无逐日明细不得按比例生成曲线）`); continue; }
      if (r.daily.length > 5000) errors.push(`runs[${rid}].daily 超过 5000 行上限`);
      if (!Array.isArray(r.orders)) errors.push(`runs[${rid}].orders 缺失`);
      const d0 = r.daily[0];
      if (!d0 || !DATE_RE.test(String(d0.d || ''))) errors.push(`runs[${rid}].daily 日期格式非法（应为 YYYY-MM-DD）`);
      else if (typeof d0.eq !== 'number' || !Number.isFinite(d0.eq)) errors.push(`runs[${rid}].daily 权益字段非法`);
    }
    for (const k of Object.keys(o.runs)) if (!rids.includes(k)) errors.push(`runs[${k}] 未在 meta.runs 中声明`);
  }
  if (Array.isArray(o.meta?.runs)) {
    for (const r of o.meta.runs) {
      for (const k of REQUIRED_RUN_KEYS) if (r[k] === undefined || r[k] === null) errors.push(`meta.runs 缺少字段 ${k}`);
    }
  }
  try { if (JSON.stringify(o).length > 80 * 1024 * 1024) errors.push('文件超过 80MB 上限'); } catch { errors.push('内容无法序列化'); }
  if (errors.length) return { ok: false, errors: errors.slice(0, 20) };
  return { ok: true, errors: [], pkg: o as ImportPackage };
}

/**
 * 把导入包/内置演示包整理成 Dataset。
 * mode='demo'：静态演示构建内置的合成演示数据（首次打开与刷新均保持 demo 身份，不被误标为“本地导入”）；
 * mode='import'：用户通过数据导入页主动导入本地 JSON 文件（浏览器内存解析，不上传，刷新后丢失）。
 */
export function datasetFromPackage(pkg: ImportPackage, mode: 'demo' | 'import' = 'import'): Dataset {
  const meta = pkg.meta as unknown as Meta;
  const identity = mode === 'demo'
    ? { build_mode: 'demo', data_mode: 'synthetic_demo', title: 'ETF Quant Lab · 公开演示版', subtitle: '合成演示数据 · 非真实业绩 · 静态部署' }
    : { build_mode: 'import', data_mode: 'imported_package', title: 'ETF Quant Lab · 本地导入研究台', subtitle: '浏览器内存解析 · 不上传 · 刷新后丢失' };
  meta.app = { name: 'ETF Quant Lab', version: '0.1.0', generated_at: new Date().toISOString(), api_base: '', ...(pkg.meta.app || {}), ...identity } as Meta['app'];
  meta.targets = meta.targets || { cagr: 0.3, mdd: 0.2, calmar: 1.5 };
  meta.cost_model = meta.cost_model || { commission_per_fill: 0.3, slippage_one_way: 0.001, cash_rate: 0 };
  meta.conventions = meta.conventions || {};
  meta.strategies = meta.strategies || [];
  meta.data_sources = meta.data_sources || [];
  meta.notices = meta.notices || [mode === 'demo'
    ? '本页面为合成演示数据（程序生成），不是真实回测业绩，不构成投资建议。'
    : '本地导入模式：数据仅在浏览器内存中解析，不上传；刷新页面后需重新导入。'];
  meta.summary_windows = meta.summary_windows || [];
  meta.audit = meta.audit || { ledger: [], market: { label: '未提供', dual_source_passed: false, overlap_security_days: 0, overlap_consistent_security_days: 0, overlap_conflicts: 0, patched_security_days: 0, patched_pending: 0, known_defects: 0 }, recompute: { label: '未提供', status: '缺数据' }, dual_engine: { status: '待核', label: '双引擎逐单对账：待核', note: '导入包未提供' }, intraday: { files: 0, available: 0, tf_30m_available: 0, tf_5m_available: 0, note: '' } };
  const bundles: Record<string, RunBundle> = {};
  const emptySummary = (b: any) => ({
    ...b.summary,
    drawdowns: b.summary?.drawdowns || [], rolling: b.summary?.rolling || {}, metrics: b.summary?.metrics || [], monthly: b.summary?.monthly || [], yearly: b.summary?.yearly || [],
    distribution: b.summary?.distribution || { bins: [], bin_width: 0.005, under: 0, over: 0, clip_lo: -0.06, clip_hi: 0.06 },
    attribution: b.summary?.attribution || { by_security: [], by_group: [], fees: { commission: 0, slippage: 0, total: 0 }, dividends: 0, gross_pnl: 0, overnight_gap: 0, overnight_gap_negative: 0, net_pnl: 0, equity_change: 0, residual: 0, alignment_ok: false },
    ledger: b.summary?.ledger || { passed: false, rows_checked: 0, max_eq_err: 0, max_cash_err: 0, max_rec_err: 0, share_mismatch_days: 0, first_bad: null, tolerance: 0.01, commission_rule_ok: false, commission_violations: 0, lot_violations: 0, price_rule_violations: 0, negative_cash_days: 0, negative_share_days: 0, missing_price_event_count: 0, missing_price_events: [], dual_engine: { status: '待核', label: '双引擎逐单对账：待核', note: '' }, metric_recompute: null },
    reentry: b.summary?.reentry || {}, exit_reasons: b.summary?.exit_reasons || [],
    exposure: b.summary?.exposure || { avg_position: 0, max_position: 0, min_position: 0, flat_days: 0, flat_ratio: 0, max_consecutive_flat: 0, flat_spells: 0 },
    benchmark: b.summary?.benchmark || { available: false, matched: false, label: '未提供', checks: [], metrics: null, relative_metrics: [] },
    frozen_check: b.summary?.frozen_check || null, conventions: b.summary?.conventions || {},
  });
  for (const r of meta.runs) {
    const b = pkg.runs[r.run_id];
    const daily = b.daily.map((d: any) => ({
      ...d,
      pos: (d.pos || []).map((p: any) => typeof p === 'string' ? { c: p.split(':')[0], q: Number(p.split(':')[1]), px: 0, mv: 0 } : p),
      pnl: d.pnl ?? 0, dd: d.dd ?? 0, gross: d.gross ?? 0, gap: d.gap ?? 0, div: d.div ?? 0, comm: d.comm ?? 0, slip: d.slip ?? 0, resid: d.resid ?? 0, rec: d.rec ?? 0, mv: d.mv ?? 0, cash: d.cash ?? 0,
    }));
    const orders = b.orders.map((o: any) => ({
      ...o,
      batch: o.batch ?? null, rsi_sig: o.rsi_sig ?? null, pre_w: o.pre_w ?? 0, post_w: o.post_w ?? 0, pre_shares: o.pre_shares ?? 0, post_shares: o.post_shares ?? 0,
      kind: o.kind || (o.filled ? (o.side === 'BUY' ? 'buy' : o.side === 'ADD' ? 'add' : 'sell') : 'blocked'),
    }));
    bundles[r.run_id] = normalizeRunBundle({ summary: emptySummary(b), daily, orders, closed: b.closed || [], rounds: [] });
  }
  const bars: Record<string, any> = {};
  for (const [c, b] of Object.entries<any>(pkg.bars || {})) {
    bars[c] = { ...b, signal: b.signal || b.bars.map((x: any) => ({ d: x.d, o: x.o, h: x.h, l: x.l, c: x.c })), events: b.events || [], patch_added_days: b.patch_added_days || [] };
  }
  const first = meta.runs[0]?.run_id;
  return {
    mode, meta, bundle: bundles[first], bundles,
    verification: pkg.verification ?? null, intradayVerification: pkg.intradayVerification ?? null,
    comparison: pkg.comparison ?? null, divergence: pkg.divergence ?? {}, bars, intraday: pkg.intraday ?? {}, intradayMissing: {}, intradayChecked: true,
  };
}

export function findDefaultSelection(ds: Dataset, bars?: Record<string, BarFile>): SelectionLike {
  const allBars: Record<string, BarFile> = bars || ds.bars || {};
  const hasBars = (c: string) => !!c && (!!allBars[c] || !!ds.bars[c]);
  const runs = ds.meta.runs;
  const ref = runs.find((r) => r.engine_code === 'E2_clean' && r.window === 'primary_2022_2026') || runs.find((r) => r.engine_code === 'E1_59_4a' && r.window === 'primary_2022_2026') || runs[0];
  const b = ds.bundles[ref.run_id];
  const daily = b ? b.daily : [];
  const last = daily.length ? daily[daily.length - 1] : null;
  const firstFunded = daily.find((d) => d.nh > 0) || null;
  // 默认复盘日期：末年最高权益日；无数据则为最后一日
  const y = last ? last.d.slice(0, 4) : '';
  const hist = daily.filter((d) => d.d.startsWith(y));
  let peak = -Infinity, peakDate = last ? last.d : '';
  for (const d of hist) { if (d.eq > peak) { peak = d.eq; peakDate = d.d; } }
  const date = peakDate || (firstFunded ? firstFunded.d : '');
  const day = daily.find((d) => d.d === date) || null;
  const orderCodes = b ? b.orders.filter((o) => o.filled).map((o) => o.code) : [];
  const tradedSet = new Set(orderCodes);
  const orderAtDate = b ? b.orders.filter((o) => o.filled && o.exec_date === date).map((o) => o.code) : [];
  let code = '';
  // 1) 复盘日期实际持仓（按市值最大），要求有真实行情
  if (day) { const sorted = [...day.pos].sort((x, y2) => (y2.mv ?? (y2.px ?? 0) * y2.q) - (x.mv ?? (x.px ?? 0) * x.q)); code = sorted.map((p) => p.c).find(hasBars) || ''; }
  // 2) 当日有真实成交的 ETF
  if (!code) code = orderAtDate.find(hasBars) || '';
  // 3) 历史交易过且有真实行情的 ETF（最近一次成交优先）
  if (!code) code = [...orderCodes].reverse().find(hasBars) || '';
  // 4) 可用行情的基准 ETF（510300）或任意可用行情
  if (!code) code = allBars['510300'] || ds.bars['510300'] ? '510300' : '';
  if (!code) code = Object.keys(allBars).find((c) => allBars[c]) || Object.keys(ds.bars)[0] || '';
  // 若所选 ETF 在复盘日无行情（例如未上市），换下一个有持仓/有行情的；不替换复盘日期
  void tradedSet;
  return { runId: ref.run_id, date, locked: true, code, tf: 'day', adjust: 'raw', tradeSeq: null, roundId: null, source: 'init' };
}
interface SelectionLike { runId: string; date: string; locked: boolean; code: string; tf: 'day' | 'week' | 'month' | '30m' | '5m'; adjust: 'raw' | 'split' | 'qfq' | 'hfq'; tradeSeq: number | null; roundId: number | null; source: string }
