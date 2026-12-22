// 公开隔离版（public）示例数据包：仅含一个极简教学示例（DEMO_MA 双均线占位），不含任何私有策略/演示规则。
export interface ImportPackage {
  format: 'etf-quant-lab-import'; version: 1; label?: string; meta: any;
  verification?: any; comparison?: any; intradayVerification?: any; divergence?: any;
  runs: Record<string, any>; bars?: Record<string, any>; intraday?: Record<string, any>;
}

export function buildDemoPackage(): ImportPackage {
  const days = ['2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05', '2024-01-08'];
  const daily = days.map((d, i) => ({
    d, eq: +(200000 * (1 + i * 0.001)).toFixed(2), nav: +(1 + i * 0.001).toFixed(4),
    cash: 20000, rec: 0, mv: +(180000 * (1 + i * 0.001)).toFixed(2), w: 0.9, nh: 1,
    pos: [], pnl: 0, dd: 0,
  }));
  const summary = {
    run: {
      run_id: 'DEMO-MA-PUBLIC-SAMPLE', strategy_id: 'DEMO_MA', strategy_name: 'DEMO_MA · 双均线示例',
      strategy_version: 'v1.0.0', engine_code: 'DESKTOP_DEMO', engine_label: '公开教学示例（合成占位数据）',
      execution: '日频（收盘信号，次日开盘执行）', window: 'demo_2024-01-02_2024-01-08',
      window_label: '2024-01-02 → 2024-01-08 · 合成占位', capital: 200000, start: days[0], end: days[days.length - 1],
      n_days: days.length, audit_status: '合成占位示例', series_kind: 'desktop',
    },
    headline: { final_equity: daily[daily.length - 1].eq, total_return: 0.004, cagr: 0, mdd: 0, sharpe: null, win_rate: 0, avg_position: 0.9, calmar: null },
    metrics: [], monthly: [], yearly: [], drawdowns: [], rolling: {},
  };
  const meta = {
    app: { name: 'ETF Quant Lab', version: '0.1.0', title: 'ETF Quant Lab · 公开教学示例数据包', subtitle: '合成占位数据 · 仅用于演示导入格式' },
    targets: { cagr: 0.3, mdd: 0.2, calmar: 1.5 },
    cost_model: { commission_per_fill: 0.3, slippage_one_way: 0.001, cash_rate: 0 },
    conventions: {},
    strategies: [{ id: 'DEMO_MA', name: 'DEMO_MA · 双均线示例', version: 'v1.0.0', status: '公开教学示例', execution: '日频', summary: '纯教学双均线示例', decision: '仅用于演示' }],
    data_sources: [], notices: ['本数据包为程序生成的合成占位示例，非真实行情与业绩。'], summary_windows: [],
    audit: { ledger: [], market: { label: '未提供', dual_source_passed: false, overlap_security_days: 0, overlap_consistent_security_days: 0, overlap_conflicts: 0, patched_security_days: 0, patched_pending: 0, known_defects: 0 }, recompute: { label: '未提供', status: '缺数据' }, dual_engine: { status: '待核', label: '单引擎', note: '' }, intraday: { files: 0, available: 0, tf_30m_available: 0, tf_5m_available: 0, note: '' } },
    runs: [summary.run],
    etf_codes: ['510300', '518880'],
    etf_names: { '510300': '沪深300ETF', '518880': '黄金ETF' },
    etf_groups: { '510300': 'A股宽基', '518880': '黄金' },
  };
  return {
    format: 'etf-quant-lab-import', version: 1, label: '公开教学示例数据包（合成占位）',
    meta,
    runs: { 'DEMO-MA-PUBLIC-SAMPLE': { summary, daily, orders: [], closed: [] } },
    bars: {}, verification: null, comparison: null, intradayVerification: null, divergence: {},
  };
}
