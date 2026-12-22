export type Mode = 'local' | 'demo' | 'import' | 'desktop';

export interface AppInfo { name: string; version: string; build_mode: string; data_mode: string; generated_at: string; api_base: string; title: string; subtitle: string }

export interface Position { c: string; name?: string; q: number; px: number | null; mv: number | null; src?: string }

export interface DailyRow {
  d: string; eq: number; nav: number; cash: number; rec: number; mv: number; w: number; nh: number; pos: Position[];
  pnl: number; dd: number; gross: number; gap: number; div: number; comm: number; slip: number; resid: number;
}

export interface OrderRow {
  seq: number; sig_date: string; exec_date: string; code: string; name: string; side: string; action: string;
  kind: 'buy' | 'add' | 'sell' | 'reduce' | 'blocked'; shares: number; filled: boolean; reason: string; reason_label: string;
  open_px: number | null; exec_px: number | null; notional: number; comm: number; slip_cost: number; rank_sig: number | null;
  batch: number | null; rsi_sig: number | null; pre_w: number; post_w: number; pre_shares: number; post_shares: number;
  round_id: number | null; closed: ClosedTrade | null;
  exec_px_raw?: number | null; open_px_raw?: number | null; px_factor?: number;
}

export interface ClosedTrade {
  trade_id: number; code: string; name: string; buy_date: string; sell_date: string; hold_tdays: number;
  exit_reason: string; exit_label: string; exit_category: string; stage: number; add_tag: string; add_label: string;
  sell_open_px: number; sell_shares: number; net_pnl: number; ret_pct: number; div_earned: number; comm_total: number;
  slip_total: number; win: boolean; mae?: number | null; mfe?: number | null; mae_avail?: string;
  post?: { d5: number | null; d10: number | null; d20: number | null; end: number | null };
  phase?: string; phase_label?: string;
  post_raw?: { d5: number | null; d10: number | null; d20: number | null; end?: number | null };
  entry_post?: { d5: number | null; d10: number | null; d20: number | null };
  post_basis?: string; unmatched?: boolean; round_id?: number;
}

export interface Round {
  id: number; code: string; name: string; start_date: string; end_date: string | null; start_idx: number; end_idx: number | null;
  closed_rounds: number; open: boolean; net_pnl: number | null; ret_pct: number | null; win: boolean | null;
  hold_days: number | null; max_shares: number; open_shares: number; orders: number[]; closed: ClosedTrade[];
  max_shares_anomaly?: boolean; mae: number | null; mfe: number | null; max_float_gain: number | null; max_float_loss: number | null;
  mae_from_close?: number | null;
  mfe_close?: number | null;
  unmatched?: boolean;
}

export interface RunMeta {
  run_id: string; strategy_id: string; strategy_name: string; strategy_version: string; execution: string;
  engine_code: string; engine_label: string; engine_status: string; window: string; window_label: string;
  run_mode: string; run_mode_label: string; capital: number; start: string; end: string; n_days: number;
  n_orders: number; n_filled: number; n_unfilled: number; n_closed: number; cost_model: { commission_per_fill: number; slippage_one_way: number; cash_rate: number };
  data_snapshot: string; data_variant: string; source_files: { path: string; sha256: string; bytes: number; rows?: number }[];
  input_hash: string; imported_at: string; has_daily: boolean; has_orders: boolean; has_closed: boolean; notes: string[];
  audit_status: string; series_kind: string;
  ledger_passed?: boolean; data_quality?: string; strategy_kind?: string; script_sha256?: string | null; script_filename?: string | null;
  // 兼容 meta.runs / summary.run 两种来源的扁平字段（以 headline 为准优先）
  final_equity: number; total_return: number; cagr: number; mdd: number; sharpe: number | null; win_rate: number | null; avg_position: number; calmar: number | null; underwater_days?: number; longest_underwater_td?: number;
  headline: {
    final_equity: number; total_return: number; cagr: number; mdd: number; sharpe: number | null; win_rate: number | null;
    avg_position: number; n_filled: number; n_closed: number; calmar: number | null; mdd_peak_date: string | null;
    mdd_trough_date: string; mdd_recovered: boolean; mdd_recovery_date: string | null; mdd_amount: number; max_position: number;
    flat_days: number; max_consecutive_flat: number; best_day: number; worst_day: number; best_day_date: string; worst_day_date: string;
    vol: number | null; sortino: number | null; underwater_days: number; longest_underwater_td: number;
  };
  target: { cagr_target: number; mdd_target: number; calmar_target: number; cagr_gap_pp: number; mdd_excess_pp: number; calmar_gap: number | null; joint_met: boolean };
}

export interface MetricDef { key: string; label: string; group: string; value: number | null; unit: string; fmt: string; formula: string; note: string | null }

export interface Episode {
  rank: number; peak_date: string | null; peak_is_initial: boolean; trough_date: string; recovery_date: string | null; recovered: boolean;
  depth: number; peak_equity: number; trough_equity: number; amount: number; td_peak_trough: number; cd_peak_trough: number;
  td_trough_recovery: number | null; cd_trough_recovery: number | null; td_peak_recovery: number | null; cd_peak_recovery: number | null;
  peak_idx: number; trough_idx: number; recovery_idx: number | null;
  attribution?: EpisodeAttribution;
}

export interface EpisodeAttribution {
  by_security: SecAttr[]; by_group: GroupAttr[]; fees: { commission: number; slippage: number; total: number };
  dividends: number; overnight_gap: number; overnight_gap_negative: number; stop_loss: { count: number; net_pnl: number };
  exit_reasons: { category: string; count: number; net_pnl: number; wins: number; win_rate: number | null; reasons: string[] }[];
  quick_reentry: { count: number; matched_closed: number; net_pnl: number };
  industry_overlap: { group: string; codes: string[]; overlap_days: number; group_net: number }[];
  equity_change: number; attributed: number; residual: number; alignment_ok: boolean; n_days: number; n_orders: number; n_filled: number;
}

export interface SecAttr { code: string; name: string; group: string; gross_pnl: number; div: number; commission: number; slippage: number; net: number; overnight_gap: number; n_fills: number; n_closed: number; wins: number }
export interface GroupAttr { group: string; gross_pnl: number; div: number; commission: number; slippage: number; net: number; overnight_gap: number; n_codes: number }

export interface RunSummary {
  run: RunMeta;
  headline: RunMeta['headline'];
  target: RunMeta['target'];
  metrics: MetricDef[];
  monthly: { year: number; month: number; ret: number; end_date: string; end_equity: number; base_equity: number }[];
  yearly: { year: number; start: string; end: string; ret: number; mdd: number; n_days: number; trades: number | null; start_equity: number; end_equity: number }[];
  rolling: Record<string, RollingSummary>;
  distribution: { bins: { x0: number; x1: number; count: number }[]; bin_width: number; under: number; over: number; clip_lo: number; clip_hi: number };
  drawdowns: Episode[];
  attribution: { by_security: SecAttr[]; by_group: GroupAttr[]; fees: { commission: number; slippage: number; total: number }; dividends: number; gross_pnl: number; overnight_gap: number; overnight_gap_negative: number; net_pnl: number; equity_change: number; residual: number; alignment_ok: boolean };
  ledger: {
    passed: boolean; rows_checked: number; max_eq_err: number; max_cash_err: number; max_rec_err: number; share_mismatch_days: number;
    first_bad: unknown; tolerance: number; commission_rule_ok: boolean; commission_violations: number; lot_violations: number;
    price_rule_violations: number; negative_cash_days: number; negative_share_days: number; missing_price_event_count: number;
    missing_price_events: { date: string; code: string; note: string }[];
    dual_engine: { status: string; label: string; note: string };
    metric_recompute: { status: string; label: string; note: string; diffs: { key: string; duckdb: number; pandas: number; diff: number; ok: boolean }[]; sql_version: string } | null;
    recon?: { worst_pos_sum_err: number; worst_eq_sum_err: number; valuation_missing_days: number; passed: boolean; missing_px_events: { date: string; code: string; note: string }[] };
  };
  open_positions?: { code: string; name: string; shares: number; last_trade_date: string | null; first_buy_date: string | null; last_close: number | null }[];
  reentry: Record<string, { count: number; matched_closed: number; net_pnl: number; wins: number; win_rate: number | null }>;
  exit_reasons: { category: string; count: number; net_pnl: number; wins: number; win_rate: number | null; reasons: string[] }[];
  exposure: { avg_position: number; max_position: number; min_position: number; flat_days: number; flat_ratio: number; max_consecutive_flat: number; flat_spells: number };
  benchmark: {
    available: boolean; matched: boolean; label: string; benchmark_name?: string;
    checks: { name: string; ok: boolean; detail: string }[];
    metrics: { n_days: number; years: number; cagr_strategy: number; cagr_benchmark: number; excess_cagr: number; beta: number; alpha_annual: number; tracking_error: number; information_ratio: number; correlation: number; active_mean_daily: number } | null;
    relative_metrics: { key: string; label: string; value: number | null; unit: string; fmt: string; formula: string }[];
    benchmark_file?: string; benchmark_sha256?: string; benchmark_series?: { d: string; nav: number }[];
  };
  frozen_check: { source: string; sha256: string; final_equity: number; cagr_pct: number; mdd_pct: number; checks: { label: string; ours: number | null; frozen: number | null; diff: number | null; ok: boolean }[]; all_match: boolean } | null;
  conventions: Record<string, string>;
}

export interface RollingSummary {
  horizon_m: number; n_windows: number; insufficient: boolean; median_cagr: number | null; mean_cagr: number | null; max_cagr: number | null;
  max_end: string | null; min_cagr: number | null; worst_mdd: number | null; n_ge_30: number; n_mdd_le_20: number; n_both: number;
  points: { start: string; end: string; cagr: number | null; mdd: number; both: boolean }[];
  frozen_ref?: { n_windows: number; median_cagr_pct: number; max_cagr_pct: number; worst_mdd_pct: number; n_both_30_20: number; n_ge_30: number } | null;
  frozen_match?: boolean | null;
}

export interface BarRow { d: string; o: number; h: number; l: number; c: number; v: number | null; a: number | null }
export interface SignalBar { d: string; o: number; h: number; l: number; c: number }
export interface CorpEvent { date: string; type: 'split' | 'consolidation' | 'dividend'; label: string; factor?: number; rounding?: string; div?: number; record_date?: string; pay_date?: string; source?: string }

export interface BarFile {
  code: string; name: string; group: string; is_qdii: boolean; start: string; end: string; n: number; source: string;
  patch_added_days: string[]; bars: BarRow[]; signal: SignalBar[]; adjClose?: (number | null)[]; events: CorpEvent[]; signal_note: string; price_unit: string; amount_unit: string; adjust_modes?: Record<string, string>;
}

export interface IntradayBar { dt: string; d: string; t: string; o: number; h: number; l: number; c: number; v: number }
export interface IntradayFile { code: string; tf: '30m' | '5m'; source: string; sha256: string; start: string; end: string; n_bars: number; n_days: number; expected_bars_per_day: number; full_days: string[]; partial_days: Record<string, number>; bars: IntradayBar[]; warnings: string[]; volume_unit: string }

export interface IntradayReportItem {
  code: string; name?: string; tf: string; available: boolean; reason?: string; source?: string; sha256?: string; start?: string; end?: string;
  n_bars?: number; n_days?: number; expected_bars_per_day?: number; full_days?: number; partial_days?: number; partial_examples?: [string, number][];
  dup_timestamps?: number; bad_timestamps?: number; abnormal_bars?: number; agg_compare_days?: number; agg_ohlc_ok_days?: number;
  agg_ohlc_mismatch_days?: number; agg_vol_ok_days?: number; vol_multipliers?: number[]; coverage_gaps?: string[]; status?: string; note?: string; warnings?: string[];
}
export interface IntradayVerification { generated_at: string; summary: { files: number; available: number; tf_30m_available: number; tf_5m_available: number; note: string }; items: IntradayReportItem[]; not_available: { code: string; note: string }[] }

export interface Verification {
  generated_at: string;
  summary: { n_etfs: number; n_patch_files: number; overlap_security_days: number; overlap_consistent_security_days: number; overlap_conflicts: number; patched_security_days: number; patched_pending_verification: number; dual_source_passed: boolean; dual_source_label: string; calendar_start: string; calendar_end: string; calendar_days: number; tolerance: number; fields_compared: string[] };
  patch_checks: {
    code: string; name: string; file: string; sha256: string; source: string; patch_start: string; patch_end: string; patch_rows: number;
    overlap_days: number; consistent_days: number; conflict_days: number; conflict_dates: string[]; max_abs_diff: number; tolerance: number;
    fields: Record<string, { compared: number; consistent: number; conflict: number }>; volume_overlap_equal: number; volume_overlap_compared: number;
    patched_days: string[]; patched_status: string; field_coverage: Record<string, number | null>; evidence: string; meta_overlap_days?: number;
  }[];
  etf_checks: {
    code: string; name: string; group: string; is_qdii: boolean; is_t0: boolean; source_file: string; orig_start: string; orig_end: string; orig_days: number;
    merged_start: string; merged_end: string; merged_days: number; patch_added_days: string[]; duplicates: number; missing_count: number;
    missing_days: { date: string; category: string; patched: boolean }[]; ohlc_violations: number; nonpositive_prices: number; zero_volume_days: number;
    amount_coverage: number; volume_coverage: number; field_coverage: Record<string, number | null>; amount_volume_unit_status: string;
    amount_volume_ratio_median: number | null; extreme_moves: { date: string; move: number; note: string }[]; extreme_moves_count: number;
    splits: number; dividends: number; adj_check: { hfq_file: string | null; jump_days_gt_0_1pct: number | null; expected_event_jumps?: number; unexpected_jumps?: number; first_jump: string | null; first_unexpected?: string | null; status: string };
    qdii: { sgzt_empty_2022plus: number; rows_2022plus: number; has_publish_timestamp: boolean; note: string } | null; status: string;
  }[];
  known_defects: { code: string; name: string; type: string; title: string; detail: string; evidence: string }[];
  indicator_diffs: { code: string; name: string; n_common: number; max_mom20_diff_pp: number; first_mom20_diff_gt005pp: string | null; max_close_vs_ma60_diff_pp: number; max_rsi2_diff: number; first_rsi2_diff_gt01: string | null }[];
  sources: { name: string; path: string; independence: string }[];
}

export interface StrategyInfo { id: string; name: string; version: string; status: string; execution: string; summary: string; decision: string }

export interface AuditSummary {
  ledger: { run_id: string; engine: string; engine_label: string; window: string; window_label: string; passed: boolean; rows_checked: number; max_eq_err: number; max_cash_err: number; max_rec_err: number; share_mismatch_days: number; first_bad: unknown; commission_rule_ok: boolean; commission_violations: number; lot_violations: number; price_rule_violations: number; missing_price_event_count: number; metric_recompute: { status: string } | null; dual_engine: { status: string; label: string; note: string } }[];
  market: { label: string; dual_source_passed: boolean; overlap_security_days: number; overlap_consistent_security_days: number; overlap_conflicts: number; patched_security_days: number; patched_pending: number; known_defects: number };
  recompute: { label: string; status: string };
  dual_engine: { status: string; label: string; note: string };
  intraday: { files: number; available: number; tf_30m_available: number; tf_5m_available: number; note: string };
}

export interface SummaryWindow {
  source: string; tag: string; tag_label: string; window: string; mode_run: string; capital: number; start: string; end: string; n_td: number;
  final_equity: number; total_ret_pct: number; cagr_pct: number; mdd_pct: number; sharpe: number; calmar: number; vol_pct: number; filled: number;
  unfilled: number; comm: number; slip: number; ann_turnover: number; avg_risk_pct: number; flat_days: number; max_flat_td: number;
  win_rate_pct: number; plr: number; gap_cagr_30pp: number; gap_mdd_20pp: number; ledger_ok: boolean | null; has_daily_detail: boolean; note: string;
}

export interface Meta {
  app: AppInfo; targets: { cagr: number; mdd: number; calmar: number }; cost_model: { commission_per_fill: number; slippage_one_way: number; cash_rate: number };
  conventions: Record<string, string>; strategies: StrategyInfo[]; runs: RunMeta[];
  verification_summary: { market: AuditSummary['market']; ledger: AuditSummary['ledger']; dual_engine: AuditSummary['dual_engine'] };
  summary_windows: SummaryWindow[]; notices: string[]; data_sources: { name: string; path: string }[]; run_count: number; audit: AuditSummary;
  etf_codes?: string[]; etf_names?: Record<string, string>; etf_groups?: Record<string, string>;
}

export interface CrossSeries {
  id: string; name: string; short: string; series: string; version: string; caliber: string; color: string; group: string; cost: string;
  data: string; status: string; run_id: string | null; source_file: string; sha256: string; start: string; end: string; capital: number; n_days: number;
  daily: { d: string; nav: number; dd: number }[];
  metrics: { final_equity: number; total_return: number; cagr: number; mdd: number; sharpe: number | null; sortino: number | null; calmar: number | null; vol: number | null; win_rate: number | null; avg_position: number | null; n_filled: number | null };
}
export interface Comparison {
  generated_at: string; window: { start: string; end: string; capital: number }; series: CrossSeries[];
  correlation: { ids: string[]; names: Record<string, string>; matrix: (number | null)[][]; n_days: number } | null;
  summary_only: { strategy: string; cost_basis: string; total_ret: number; cagr: number; mdd: number; sharpe: number; sortino: number | null; calmar: number | null; vol: number | null; source_file: string; note: string }[];
  notes: string[];
}

export interface Divergence {
  window: string; e1_run_id: string; e2_run_id: string; n_days: number;
  first_hold_diff: { date: string; e1_pos: Position[]; e2_pos: Position[]; e1_eq: number; e2_eq: number } | null;
  first_eq_diff: { date: string; e1_eq: number; e2_eq: number; diff: number } | null; n_eq_diff_days: number;
  orders: { e1_total: number; e2_total: number; common: number; only_e1: number; only_e2: number; diff_listed: number };
  diff_orders: { only: string; sig_date: string; exec_date: string; code: string; name: string; side: string; action: string; shares: number; filled: boolean; reason_label: string; exec_px: number | null }[];
  side_by_side: { e1: Record<string, unknown>; e2: Record<string, unknown> }; note: string;
}

export interface RunBundle { summary: RunSummary; daily: DailyRow[]; orders: OrderRow[]; closed: ClosedTrade[]; rounds: Round[] }

export interface Dataset {
  mode: Mode; meta: Meta; bundle: RunBundle; bundles: Record<string, RunBundle>; verification: Verification | null; intradayVerification: IntradayVerification | null;
  comparison: Comparison | null; divergence: Record<string, Divergence>; bars: Record<string, BarFile>; intraday: Record<string, IntradayData>;
  intradayMissing: Record<string, string>; intradayChecked: boolean;
}
export interface IntradayData { tf: '30m' | '5m'; bars: IntradayBar[]; fullDays: Set<string>; partialDays: Record<string, number>; start: string; end: string; warnings: string[]; source: string }

export interface Selection {
  runId: string; date: string; locked: boolean; code: string; tf: 'day' | 'week' | 'month' | '30m' | '5m'; adjust: 'raw' | 'split' | 'qfq' | 'hfq';
  tradeSeq: number | null; roundId: number | null; source: 'kline' | 'account' | 'order' | 'holding' | 'mdd' | 'month' | 'seek' | 'init';
}
