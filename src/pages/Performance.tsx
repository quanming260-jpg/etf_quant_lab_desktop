// 绩效分析：全部指标（公式与单位、缺数据显示“缺数据”）、月度热力图、年度收益、滚动 12/24/36/60 完整月与联合达标、收益分布、滚动 30/60/120/250 日收益/夏普/波动/回撤、市场环境表现、半年、周度收益、基准相对（口径匹配才显示）。
import React, { useEffect, useMemo, useState } from 'react';
import { useApp } from '../state/store';
import { EChart } from '../components/EChart';
import { Heatmap } from './Overview';
import { cls, fmtMoney, fmtNum, fmtPct, fmtVal, pnlClass, downloadText, safeCsvCell } from '../lib/format';

const HORIZONS = [12, 24, 36, 60];

export const Performance: React.FC = () => {
  const { s, mode } = useApp();
  const blindView = s.blind ? (s.blindMaxDate || s.date) : null;
  const summary = s.bundle?.summary; const daily = s.bundle?.daily || [];
  const [metricTab, setMetricTab] = useState<'all' | '收益' | '风险' | '风险调整' | '交易' | '仓位' | '成本' | '分布' | '目标' | '基准相对'>('all');
  const [rollH, setRollH] = useState(12);
  if (!summary || !s.bundle) return <div className="page"><div className="empty-state">加载中…</div></div>;
  const run = summary.run;
  // R5：合成演示 / 导入包的可选字段（rolling、benchmark、distribution 等）可能整体缺失，全部做空值保护，缺数据时显示“缺数据/未提供”而不崩溃
  const metricsAll = summary.metrics || [];
  const monthly = summary.monthly || [];
  const yearly = summary.yearly || [];
  const groups = Array.from(new Set(metricsAll.map((m) => m.group)));
  const metrics = metricTab === 'all' ? metricsAll : metricsAll.filter((m) => m.group === metricTab);
  const years = Array.from(new Set(monthly.map((m) => m.year))).sort();
  const rollingRaw = summary.rolling ? summary.rolling[String(rollH)] : undefined;
  const rollingMissing = !rollingRaw || !Array.isArray((rollingRaw as any).points);
  const rolling = {
    horizon_m: rollH, n_windows: 0, insufficient: false, median_cagr: null, mean_cagr: null, max_cagr: null, max_end: null,
    min_cagr: null, worst_mdd: null, n_ge_30: 0, n_mdd_le_20: 0, n_both: 0, points: [] as { start: string; end: string; cagr: number | null; mdd: number; both: boolean }[],
    frozen_ref: null as any, frozen_match: null as boolean | null, ...((rollingRaw || {}) as any),
  };
  const rollingPoints: { start: string; end: string; cagr: number | null; mdd: number; both: boolean }[] = Array.isArray(rolling.points) ? rolling.points : [];
  const dist = summary.distribution || { bins: [] as { x0: number; x1: number; count: number }[], bin_width: 0.005, under: 0, over: 0, clip_lo: -0.06, clip_hi: 0.06 };
  const bench = summary.benchmark || { available: false, matched: false, label: '未提供（缺数据）', checks: [] as { name: string; ok: boolean; detail: string }[], metrics: null, relative_metrics: [] as { key: string; label: string; value: number | null; unit: string; fmt: string; formula: string }[] };
  const benchRel = bench.relative_metrics || [];
  const benchChecks = bench.checks || [];

  // 滚动 30/60/120/250 日序列
  const rsKey = s.runId || '';
  if (!rollingSeriesCache.has(rsKey)) {
    const eq = daily.map((d) => d.eq); const prev = (i: number) => (i > 0 ? eq[i - 1] : run.capital);
    const ret = eq.map((v, i) => v / prev(i) - 1);
    const win = <T,>(arr: number[], n: number, fn: (seg: number[]) => T): (T | null)[] => arr.map((_, i) => { if (i < n - 1) return null; return fn(arr.slice(i - n + 1, i + 1)); });
    const calc = {
      r30: win(ret, 30, (x) => x.reduce((a, b) => a * (1 + b), 1) - 1),
      r60: win(ret, 60, (x) => x.reduce((a, b) => a * (1 + b), 1) - 1),
      r120: win(ret, 120, (x) => x.reduce((a, b) => a * (1 + b), 1) - 1),
      r250: win(ret, 250, (x) => x.reduce((a, b) => a * (1 + b), 1) - 1),
      sharpe60: win(ret, 60, (x) => { const m = x.reduce((a, b) => a + b, 0) / x.length; const sd = Math.sqrt(x.reduce((a, b) => a + (b - m) ** 2, 0) / (x.length - 1)); return sd > 0 ? m * 252 / (sd * Math.sqrt(252)) : null; }),
      vol60: win(ret, 60, (x) => { const m = x.reduce((a, b) => a + b, 0) / x.length; return Math.sqrt(x.reduce((a, b) => a + (b - m) ** 2, 0) / (x.length - 1)) * Math.sqrt(252); }),
      mdd60: win(eq, 60, (x) => { let hwm = x[0]; let mdd = 0; for (const v of x) { hwm = Math.max(hwm, v); mdd = Math.min(mdd, v / hwm - 1); } return mdd; }),
    };
    rollingSeriesCache.set(rsKey, { dates: daily.map((d) => d.d), ...calc });
  }
  const rs = rollingSeriesCache.get(rsKey)!;
  const rollChartOpt = (name: string, data: (number | null)[], color: string, pct: boolean, ref?: number) => ({
    animation: false, grid: { left: 56, right: 16, top: 16, bottom: 22 },
    tooltip: { trigger: 'axis', confine: true, backgroundColor: 'rgba(15,21,31,.96)', borderColor: '#2d394b', textStyle: { color: '#e6edf6', fontSize: 11, fontFamily: 'JetBrains Mono, monospace' }, valueFormatter: (v: any) => (v === null || v === undefined ? '缺数据' : pct ? (v * 100).toFixed(2) + '%' : Number(v).toFixed(2)) },
    xAxis: { type: 'category', data: rs.dates, axisLabel: { color: '#7d8ca0', fontSize: 10, hideOverlap: true }, axisLine: { lineStyle: { color: '#2d394b' } } },
    yAxis: { type: 'value', scale: true, axisLabel: { color: '#7d8ca0', fontSize: 10, formatter: (v: number) => pct ? (v * 100).toFixed(0) + '%' : v.toFixed(1) }, splitLine: { lineStyle: { color: 'rgba(45,57,75,.5)' } } },
    series: [{ name, type: 'line', data: data.map((v) => (v === null ? null : +v.toFixed(6))), showSymbol: false, lineStyle: { color, width: 1.2 }, itemStyle: { color }, areaStyle: { color: color + '22' }, markLine: ref !== undefined ? { silent: true, symbol: ['none', 'none'], label: { formatter: String(ref), color: '#c9a55a', fontSize: 9 }, lineStyle: { color: '#c9a55a', type: 'dashed' }, data: [{ yAxis: ref }] } : undefined }],
  });
  // 年度柱状
  const yearOpt = {
    animation: false, grid: { left: 48, right: 10, top: 14, bottom: 22 },
    tooltip: { show: false },
    xAxis: { type: 'category', data: yearly.map((y) => String(y.year)), axisLabel: { color: '#9aaabb', fontSize: 11, fontFamily: 'JetBrains Mono, monospace' }, axisLine: { lineStyle: { color: '#2d394b' } } },
    yAxis: { type: 'value', axisLabel: { color: '#7d8ca0', fontSize: 10, formatter: (v: number) => (v * 100).toFixed(0) + '%' }, splitLine: { lineStyle: { color: 'rgba(45,57,75,.5)' } } },
    series: [{ type: 'bar', barMaxWidth: 30, data: yearly.map((y) => ({ value: +(y.ret * 100).toFixed(2), itemStyle: { color: y.ret >= 0 ? '#ff5d5d' : '#2dd4a7', borderRadius: [2, 2, 0, 0] }, label: { show: true, position: 'top', color: y.ret >= 0 ? '#ff8b8b' : '#54d5ba', fontSize: 10, formatter: (p: any) => p.value.toFixed(1) + '%' } })), label: { show: true } }],
  };
  const distOpt = {
    animation: false, grid: { left: 44, right: 12, top: 14, bottom: 22 },
    tooltip: { show: false },
    xAxis: { type: 'category', data: dist.bins.map((b) => ((b.x0 + b.x1) / 2 * 100).toFixed(2) + '%'), axisLabel: { color: '#7d8ca0', fontSize: 10, interval: 3 }, axisLine: { lineStyle: { color: '#2d394b' } } },
    yAxis: { type: 'value', axisLabel: { color: '#7d8ca0', fontSize: 10 }, splitLine: { lineStyle: { color: 'rgba(45,57,75,.5)' } } },
    series: [{ type: 'bar', data: dist.bins.map((b) => ({ value: b.count, itemStyle: { color: b.x0 >= 0 ? '#ff5d5d' : '#2dd4a7' } })), barCategoryGap: '8%' }],
  };
  const yearlyAvg = monthly.reduce((a, m) => a + 1 + m.ret, 1);
  void yearlyAvg;
  const exportMetrics = () => {
    const head = ['指标', '分组', '数值', '单位', '公式', '备注'];
    const rows = metricsAll.map((m) => [m.label, m.group, m.value ?? '', m.unit, m.formula, m.note ?? ''].map(safeCsvCell).join(','));
    downloadText(`metrics_${run.run_id}.csv`, [head.join(','), ...rows].join('\n'));
  };
  return (
    <div className="page" data-testid="page-performance">
      {blindView && <div className="alert-strip warn" data-testid="blind-guard">盲盘模式开启中（截止 {blindView}）：本页展示完整历史的滚动/年度/基准相对指标，可能包含未来信息，已暂停展示；请退出盲盘或在总览页查看盲盘截断后的指标。</div>}
      {!blindView && <>
      <div className="page-head"><h1>绩效分析</h1><span className="tag gold">{run.engine_label}</span><span className="tag">{run.window_label}</span><span className="tag dim">{run.start} → {run.end} · {run.n_days} 交易日</span><span className="sp" /><button onClick={exportMetrics}>导出指标 CSV</button></div>

      <div className="panel">
        <div className="mini-head"><h2>指标明细（共 {metricsAll.length} 项）</h2>
          <div className="seg">{([['all', '全部'], ...groups.map((g) => [g, g]), ['基准相对', '基准相对（口径匹配才显示）']] as const).filter(([k]) => k !== '基准相对' || benchRel.length > 0).map(([k, l]) => <button key={k} className={metricTab === k ? 'on' : ''} onClick={() => setMetricTab(k as any)}>{l}</button>)}</div>
        </div>
        {metricTab === '基准相对' ? (
          <div className="pad">
            <div className="row wrap" style={{ marginBottom: 6 }}><span className={cls('tag', bench.matched ? 'ok' : 'warn')}>{bench.label}</span>{bench.benchmark_name && <span className="tag dim">{bench.benchmark_name}</span>}<span className="sp" /><span className="tiny">口径检查：{benchChecks.map((c) => `${c.ok ? '✓' : '✗'} ${c.name}（${c.detail}）`).join('；')}</span></div>
            <table className="data"><thead><tr><th>指标</th><th>数值</th><th>单位</th><th>公式</th></tr></thead><tbody>{benchRel.map((m) => <tr key={m.key}><td className="txt">{m.label}</td><td>{fmtVal(m.value, m.fmt)}</td><td className="txt">{m.unit}</td><td className="formula-cell">{m.formula}</td></tr>)}</tbody></table>
          </div>
        ) : (
          <div className="scroll thin" style={{ maxHeight: 560 }}>
            <table className="data" data-testid="metrics-table"><thead><tr><th>指标</th><th>分组</th><th>数值</th><th>单位</th><th>公式</th><th>备注</th></tr></thead>
              <tbody>{metrics.map((m) => <tr key={m.key}><td className="txt">{m.label}</td><td className="txt">{m.group}</td><td className={cls(pnlClass(m.value), m.key === 'cagr' && 'gold')} data-testid={`metric-${m.key}`}>{fmtVal(m.value, m.fmt)}</td><td className="txt">{m.unit || '—'}</td><td className="formula-cell">{m.formula}</td><td className="txt mut" style={{ whiteSpace: 'normal', maxWidth: 280 }}>{m.note || '—'}</td></tr>)}</tbody></table>
          </div>
        )}
        <div className="tiny" style={{ padding: '6px 12px 10px' }}>口径：年化用实际首末自然日差与 365.25；最大回撤含期初本金高水位；夏普零息、日样本标准差、252 日；胜率按已平仓交易计；费用已计入权益。缺数据不以零代替。</div>
      </div>

      <div className="two" style={{ marginTop: 8 }}>
        <div className="panel pad"><div className="row" style={{ marginBottom: 6 }}><h2>月度收益热力图</h2><span className="tiny sp">单位 % · 红涨绿跌 · 点击某月进入总览复盘该月</span></div><div className="scroll thin"><Heatmap monthly={monthly} years={years} onPick={(endDate) => { location.hash = '#/overview'; setTimeout(() => { location.hash = '#/overview?month=' + endDate; }, 20); }} /></div></div>
        <div className="panel pad"><div className="row" style={{ marginBottom: 6 }}><h2>年度收益</h2><span className="tiny sp">柱状图 · 红涨绿跌</span></div><EChart option={yearOpt} height={190} />
          <table className="data"><thead><tr><th>年份</th><th>区间收益</th><th>年内最大回撤</th><th>交易日</th><th>成交笔数</th></tr></thead><tbody>{yearly.map((y) => <tr key={y.year}><td>{y.year}</td><td className={pnlClass(y.ret)}>{fmtPct(y.ret)}</td><td className="down">{fmtPct(y.mdd, 2, false)}</td><td>{y.n_days}</td><td>{y.trades ?? '缺数据'}</td></tr>)}</tbody></table>
        </div>
      </div>

      <div className="panel pad" style={{ marginTop: 8 }}>
        <div className="row wrap" style={{ marginBottom: 6 }}><h2>滚动完整月收益与同期回撤 · 目标联合达标</h2><div className="seg">{HORIZONS.map((h) => <button key={h} className={rollH === h ? 'on' : ''} onClick={() => setRollH(h)} data-testid={`roll-${h}`}>{h} 个月</button>)}</div>
          <span className="sp" /><span className="tiny">滚动窗口：上月末收盘 → 窗口末收盘，首窗用期初本金；窗内逐日回撤；年化指数 12/m；剔除未结束当月；年化 ≥30% 且 |回撤| ≤20% 为联合达标</span></div>
        {rollingMissing ? (
          <div className="muted-box" data-testid="roll-missing">缺数据：当前数据包未提供「{rollH} 个月」滚动完整月统计（{mode === 'demo' ? '合成演示' : '导入包'}未提供滚动统计）。本页不以零或估算代替；本地真实研究快照模式包含完整滚动统计与冻结对照。</div>
        ) : (
          <>
        <div className="three">
          <div className="kv" data-testid="roll-summary">
            <div>窗口数（完整月）</div><div>{rolling.insufficient ? '区间不足，无法形成窗口' : rolling.n_windows}</div>
            <div>年化中位数</div><div>{fmtPct(rolling.median_cagr)}</div>
            <div>年化均值</div><div>{fmtPct(rolling.mean_cagr)}</div>
            <div>最高年化（止于）</div><div>{fmtPct(rolling.max_cagr)}（{rolling.max_end || '—'}）</div>
            <div>最差年化</div><div>{fmtPct(rolling.min_cagr)}</div>
            <div>最差窗内回撤</div><div className="down">{fmtPct(rolling.worst_mdd, 2, false)}</div>
          </div>
          <div>
            <div className="kv">
              <div>年化 ≥ 30% 窗口</div><div>{rolling.n_ge_30} / {rolling.n_windows}</div>
              <div>|回撤| ≤ 20% 窗口</div><div>{rolling.n_mdd_le_20} / {rolling.n_windows}</div>
              <div><b>同时达标窗口</b></div><div><b data-testid="roll-both">{rolling.n_both} / {rolling.n_windows}</b></div>
              <div>冻结 CSV 对照（61_ taskF_rolling）</div><div>{rolling.frozen_ref ? (rolling.frozen_match ? <span className="tag ok">一致</span> : <span className="tag bad">不一致</span>) : (HORIZONS.includes(rollH) && run.window === 'full_2018_2026' ? '缺数据' : '本区间无冻结对照')}</div>
              {rolling.frozen_ref && <><div>冻结：中位 / 最高 / 最差回撤</div><div>{rolling.frozen_ref.median_cagr_pct}% / {rolling.frozen_ref.max_cagr_pct}% / {rolling.frozen_ref.worst_mdd_pct}%</div></>}
            </div>
          </div>
          <div><EChart option={{ animation: false, grid: { left: 46, right: 46, top: 14, bottom: 22 }, tooltip: { show: false }, xAxis: { type: 'category', data: rollingPoints.map((p) => p.end), axisLabel: { color: '#7d8ca0', fontSize: 9, hideOverlap: true }, axisLine: { lineStyle: { color: '#2d394b' } } }, yAxis: [{ type: 'value', axisLabel: { color: '#7d8ca0', fontSize: 9, formatter: (v: number) => (v * 100).toFixed(0) + '%' }, splitLine: { lineStyle: { color: 'rgba(45,57,75,.5)' } } }, { type: 'value', max: 0, position: 'right', axisLabel: { color: '#7d8ca0', fontSize: 9, formatter: (v: number) => (v * 100).toFixed(0) + '%' }, splitLine: { show: false } }], series: [{ name: '滚动年化', type: 'bar', data: rollingPoints.map((p) => ({ value: p.cagr === null ? null : +(p.cagr * 100).toFixed(2), itemStyle: { color: p.both ? '#f2c14e' : p.cagr !== null && p.cagr >= 0.3 ? 'rgba(255,93,93,.75)' : 'rgba(111,156,245,.65)' } })), barMaxWidth: 6, markLine: { silent: true, symbol: ['none', 'none'], label: { formatter: '30%', fontSize: 9, color: '#f2c14e' }, lineStyle: { color: '#f2c14e', type: 'dashed' }, data: [{ yAxis: 30 }] } }, { name: '窗内回撤', type: 'line', yAxisIndex: 1, data: rollingPoints.map((p) => +(p.mdd * 100).toFixed(2)), showSymbol: false, lineStyle: { color: '#2dd4a7', width: 1 } }] } as any} height={170} /></div>
        </div>
        {!rolling.insufficient && <div className="scroll thin" style={{ maxHeight: 150, marginTop: 6 }}><table className="data"><thead><tr><th>{rollH} 个月窗口（起点 → 终点）</th><th>年化</th><th>窗内最大回撤</th><th>联合达标</th></tr></thead><tbody>{rollingPoints.map((p) => <tr key={p.start + p.end}><td>{p.start} → {p.end}</td><td className={pnlClass(p.cagr)}>{fmtPct(p.cagr)}</td><td className="down">{fmtPct(p.mdd, 2, false)}</td><td>{p.both ? <span className="tag gold">达标</span> : '—'}</td></tr>)}</tbody></table></div>}
          </>
        )}
      </div>

      <div className="two" style={{ marginTop: 8 }}>
        <div className="panel pad"><div className="row"><h2>日收益分布</h2><span className="tiny sp">直方图 · 箱宽 {fmtPct(dist.bin_width, 1, false)} · 超出 [{fmtPct(dist.clip_lo, 0, false)}, {fmtPct(dist.clip_hi, 0, false)}) 左 {dist.under} 右 {dist.over} 日</span></div><EChart option={distOpt} height={160} />
          <div className="row wrap" style={{ marginTop: 4, gap: '2px 14px', fontSize: 12 }}>
            <span>偏度 <b className="mono">{fmtNum(metricsAll.find((m) => m.key === 'skew')?.value, 2)}</b></span><span>超额峰度 <b className="mono">{fmtNum(metricsAll.find((m) => m.key === 'kurtosis')?.value, 2)}</b></span>
            <span>5% 分位 <b className="mono down">{fmtPct(metricsAll.find((m) => m.key === 'p05')?.value)}</b></span><span>中位 <b className="mono">{fmtPct(metricsAll.find((m) => m.key === 'median_day')?.value)}</b></span><span>95% 分位 <b className="mono up">{fmtPct(metricsAll.find((m) => m.key === 'p95')?.value)}</b></span>
            <span>最佳日 <b className="mono up">{fmtPct(metricsAll.find((m) => m.key === 'best_day')?.value)}</b>（{metricsAll.find((m) => m.key === 'best_day')?.note || '—'}）</span><span>最差日 <b className="mono down">{fmtPct(metricsAll.find((m) => m.key === 'worst_day')?.value)}</b>（{metricsAll.find((m) => m.key === 'worst_day')?.note || '—'}）</span>
          </div>
        </div>
        <div className="panel pad"><h2 style={{ marginBottom: 6 }}>滚动 30 / 60 / 120 / 250 日收益</h2><EChart option={{ ...rollChartOpt('滚动收益', rs.r60, '#ff6b6b', true), series: [{ name: '30日', type: 'line', data: rs.r30, showSymbol: false, lineStyle: { color: '#6f9cf5', width: 1 } }, { name: '60日', type: 'line', data: rs.r60, showSymbol: false, lineStyle: { color: '#ff6b6b', width: 1.1 } }, { name: '120日', type: 'line', data: rs.r120, showSymbol: false, lineStyle: { color: '#f2c14e', width: 1.1 } }, { name: '250日', type: 'line', data: rs.r250, showSymbol: false, lineStyle: { color: '#2dd4a7', width: 1.2 } }], legend: { top: 0, right: 6, textStyle: { color: '#9aaabb', fontSize: 10 }, itemWidth: 12, itemHeight: 2 } } as any} height={205} /></div>
      </div>
      <div className="three" style={{ marginTop: 8 }}>
        <div className="panel pad"><h3>滚动 60 日夏普</h3><EChart option={rollChartOpt('滚动夏普', rs.sharpe60, '#f2c14e', false, 0)} height={150} /></div>
        <div className="panel pad"><h3>滚动 60 日年化波动率</h3><EChart option={rollChartOpt('滚动波动率', rs.vol60, '#a78bfa', true)} height={150} /></div>
        <div className="panel pad"><h3>滚动 60 日最大回撤</h3><EChart option={rollChartOpt('滚动最大回撤', rs.mdd60, '#2dd4a7', true)} height={150} /></div>
      </div>
      <Hmm daily={daily} run={run} />
      <div className="tiny" style={{ marginTop: 8 }}>滚动 30/60/120/250 日为交易日窗口（收益为窗口累计收益；夏普零息 252 日；波动为年化样本标准差；回撤为窗内逐日回撤最小值）。</div>
      </>}
    </div>
  );
};

const rollingSeriesCache = new Map<string, any>();

// 市场环境（按沪深300 原始价 20 日动量状态：强势 ≥ +2%、震荡 −2%~+2%、弱势 < −2%；无基准数据时标缺数据）
const Hmm: React.FC<{ daily: any[]; run: any }> = ({ daily, run }) => {
  const { s } = useApp();
  const ds = s.dataset; const b300 = ds?.bars?.['510300'];
  const [windows, setWindows] = useState<any[]>([]);
  useEffect(() => {
    if (!b300) return;
    const m = new Map(b300.bars.map((b) => [b.d, b.c]));
    const c = daily.map((d) => m.get(d.d) ?? null);
    const st: Record<string, { days: number; ret: number[] }> = { 强势: { days: 0, ret: [] }, 震荡: { days: 0, ret: [] }, 弱势: { days: 0, ret: [] } };
    for (let i = 20; i < daily.length; i++) { if (c[i] === null || c[i - 20] === null) continue; const mom = c[i]! / c[i - 20]! - 1; const k = mom >= 0.02 ? '强势' : mom <= -0.02 ? '弱势' : '震荡'; st[k].days++; st[k].ret.push(daily[i].eq / (i > 0 ? daily[i - 1].eq : run.capital) - 1); }
    // 周度收益
    const wk = new Map<string, number[]>(); daily.forEach((d, i) => { const t = new Date(d.d + 'T00:00:00Z'); const mon = new Date(t); mon.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7)); const k = 'W' + mon.toISOString().slice(0, 10); if (!wk.has(k)) wk.set(k, []); wk.get(k)!.push(i); });
    const wrs: number[] = []; for (const idxs of wk.values()) { const a = idxs[0], b = idxs[idxs.length - 1]; wrs.push(daily[b].eq / (a > 0 ? daily[a - 1].eq : run.capital) - 1); }
    setWindows([{ name: '周度收益', pos: wrs.filter((x) => x > 0).length, neg: wrs.filter((x) => x < 0).length, avg: wrs.reduce((a, b) => a + b, 0) / wrs.length, best: Math.max(...wrs), worst: Math.min(...wrs), n: wrs.length }, ...Object.entries(st).map(([k, v]) => ({ name: '基准环境·' + k + '（510300 20日动量）', days: v.days, avg: v.ret.length ? v.ret.reduce((a, b) => a + b, 0) / v.ret.length : null, cum: v.ret.reduce((a, b) => a * (1 + b), 1) - 1, win: v.ret.filter((x) => x > 0).length / Math.max(1, v.ret.length) }))]);
  }, [daily, b300, run.capital]);
  return (
    <div className="panel pad" style={{ marginTop: 8 }}>
      <h2 style={{ marginBottom: 6 }}>周度收益与市场环境表现</h2>
      {windows.length === 0 ? <div className="muted-box" data-testid="hmm-missing">{s.dataset?.mode === 'desktop' ? '等待 510300 基准行情加载…（桌面模式按需从本机缓存读取；无基准时显示缺数据，不以零代替）' : s.dataset?.mode && s.dataset.mode !== 'local' ? `缺数据：${s.dataset.mode === 'demo' ? '合成演示' : '当前导入包'}未包含 510300 基准行情，无法计算周度基准环境（不以零代替）。` : '等待 510300 基准行情加载…（本地模式按需加载；无基准时显示缺数据，不以零代替）'}</div> : (
        <table className="data"><thead><tr><th>维度</th><th>样本</th><th>日均收益</th><th>累计收益</th><th>上涨占比</th><th>最佳</th><th>最差</th></tr></thead><tbody>{windows.map((w) => <tr key={w.name}><td className="txt">{w.name}</td><td>{w.n ?? w.days}</td><td className={pnlClass(w.avg)}>{fmtPct(w.avg)}</td><td className={pnlClass(w.cum)}>{w.cum !== undefined ? fmtPct(w.cum) : '—'}</td><td>{w.win !== undefined ? fmtPct(w.win, 1, false) : `${w.pos} 周涨 / ${w.neg} 周跌`}</td><td className="up">{w.best !== undefined ? fmtPct(w.best) : '—'}</td><td className="down">{w.worst !== undefined ? fmtPct(w.worst) : '—'}</td></tr>)}</tbody></table>)}
      <div className="tiny" style={{ marginTop: 4 }}>市场环境：以 510300（沪深300）原始收盘价 20 日动量划分——强势 ≥ +2%，震荡 −2% ~ +2%，弱势 ≤ −2%；按日归属统计策略日收益。仅描述历史，不构成建议。</div>
    </div>
  );
};
