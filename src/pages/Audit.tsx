// 数据核验：行情双数据源比对（8 补充文件 / 350 重叠券日 / 10 补齐券日待核）、日线覆盖与异常、分钟线覆盖与同源聚合校验、独立账务重建、指标复算、双引擎状态（分别标注，不混为一谈）。
import React, { useEffect, useState } from 'react';
import { useApp } from '../state/store';
import { cls, fmtInt, fmtNum, fmtPct, shortSha } from '../lib/format';


export const Audit: React.FC = () => {
  const { s, loadVerification, loadIntradayVer, mode } = useApp();
  useEffect(() => { loadVerification(); loadIntradayVer(); }, [loadVerification, loadIntradayVer]);
  const v = s.dataset?.verification; const iv = s.dataset?.intradayVerification;
  const summary = s.bundle?.summary;
  const [tab, setTab] = useState<'market' | 'daily' | 'intraday' | 'ledger' | 'recompute' | 'dual'>('market');
  if (!s.dataset) return <div className="page"><div className="empty-state">加载中…</div></div>;
  if (mode === 'desktop') {
    const dsm = s.dataset.meta as any;
    const dsStat = dsm.desktop?.data_status || {};
    const run0: any = summary?.run || {};
    const L: any = summary?.ledger || {};
    const pubItems: any[] = dsStat.public?.items || [];
    const qualityLabel = run0.data_quality === 'synthetic' ? '内置合成离线示例行情（非真实行情）' : run0.data_quality === 'csv_imported' ? '离线导入 CSV / Parquet 行情' : run0.data_quality === 'public_dual_verified' ? '公开行情缓存（双源一致）' : run0.data_quality === 'public_conflict_isolated' ? '公开行情缓存（冲突日隔离）' : run0.data_quality === 'public_single_source' ? '公开行情缓存（单源待验）' : (run0.data_quality || '—');
    return (
      <div className="page" data-testid="page-audit">
        <div className="page-head"><h1>数据核验</h1><span className="tag gold">桌面直跑版 · 独立引擎</span><span className="tag dim">桌面版核验与本地研究快照核验相互独立</span></div>
        <div className="alert-strip info" data-testid="desktop-audit-note">桌面统一口径：每次回测结束由独立账本模块自写代码重算现金、应收、份额、市值与每日权益，并与引擎逐日结果比对（容差 0.01 元、份额 0 差）。内置预设标注“桌面统一口径”，用户脚本标注“用户脚本，未独立验证”；不替代本地研究快照的行情双源/指标复算/双引擎审阅结论。</div>
        <div className="four" data-testid="audit-cards" style={{ marginTop: 8 }}>
          <div className="panel pad"><div className="tiny">独立账本重建（当前运行）</div><div style={{ fontSize: 16, fontWeight: 650, margin: '3px 0' }} className={L.passed ? 'down' : 'up'} data-testid="desktop-audit-ledger-status">{L.passed ? '通过' : '待核'}</div><div className="tiny" style={{ whiteSpace: 'normal' }}>{L.rows_checked ?? 0} 个交易日 · 权益误差 {Number(L.max_eq_err ?? 0).toFixed(4)} 元 · 现金误差 {Number(L.max_cash_err ?? 0).toFixed(4)} 元 · 份额错配 {L.share_mismatch_days ?? 0} 天</div></div>
          <div className="panel pad"><div className="tiny">当前数据来源 / 质量</div><div style={{ fontSize: 15, fontWeight: 650, margin: '3px 0' }} className="gold">{qualityLabel}</div><div className="tiny" style={{ whiteSpace: 'normal' }}>数据版本 {run0.input_hash || '—'} · 覆盖 {run0.start} → {run0.end}</div></div>
          <div className="panel pad"><div className="tiny">公开缓存双源校验（按券）</div><div style={{ fontSize: 16, fontWeight: 650, margin: '3px 0' }} className={dsStat.public?.available ? 'gold' : 'mut'}>{dsStat.public?.available ? `${dsStat.public.codes} 只` : '尚未拉取'}</div><div className="tiny" style={{ whiteSpace: 'normal' }}>双源一致 {dsStat.public?.dual_consistent ?? 0} · 单源待验 {dsStat.public?.single_source ?? 0} · 冲突隔离 {dsStat.public?.conflict ?? 0}（最新 {dsStat.public?.latest || '—'}）</div></div>
          <div className="panel pad"><div className="tiny">双引擎逐单对账</div><div style={{ fontSize: 16, fontWeight: 650, margin: '3px 0' }} className="gold">待核</div><div className="tiny" style={{ whiteSpace: 'normal' }}>桌面版仅单引擎独立账本核验；第二套独立引擎逐单对账待后续版本，不宣称双引擎通过。</div></div>
        </div>
        <div className="two" style={{ marginTop: 8 }}>
          <div className="panel pad" data-testid="desktop-audit-ledger">
            <h2 style={{ marginBottom: 6 }}>当前运行核验明细</h2>
            <div className="kv" style={{ maxWidth: 720 }}>
              <div>运行</div><div className="txt" style={{ textAlign: 'left' }}>{run0.run_id || '—'}</div>
              <div>策略 / 口径</div><div className="txt" style={{ textAlign: 'left' }}>{run0.strategy_name} {run0.strategy_version} · {run0.engine_label}</div>
              <div>结果标注</div><div>{run0.audit_status}</div>
              <div>逐日核对行数</div><div>{L.rows_checked ?? 0}</div>
              <div>最大权益误差（元）</div><div>{Number(L.max_eq_err ?? 0).toFixed(6)}</div>
              <div>最大现金误差（元）</div><div>{Number(L.max_cash_err ?? 0).toFixed(6)}</div>
              <div>最大应收误差（元）</div><div>{Number(L.max_rec_err ?? 0).toFixed(6)}</div>
              <div>份额错配天数</div><div className={L.share_mismatch_days ? 'up' : ''}>{L.share_mismatch_days ?? 0}</div>
              <div>佣金规则（成交 0.30 元/笔，拒单 0）</div><div>{L.commission_rule_ok ? <span className="tag ok">符合</span> : <span className="tag bad">违规 {L.commission_violations}</span>}</div>
              <div>整手 / 价格 / 费用规则违规</div><div>{L.lot_violations ?? 0} / {L.price_rule_violations ?? 0} / {L.commission_violations ?? 0}</div>
              <div>负现金 / 负份额天数</div><div>{L.negative_cash_days ?? 0} / {L.negative_share_days ?? 0}</div>
              <div>停牌沿用最近收盘事件</div><div>{L.missing_price_event_count ?? 0} 次</div>
            </div>
            <div className="tiny" style={{ marginTop: 8, whiteSpace: 'normal' }}>逐日恒等式：eq = cash + rec + mv；pnl = gross + div − comm − slip + resid。滑点已计入成本，有效成交价仅用于展示不重复扣除。分红：登记日锁权 → 除权日记应收 → 派息日转现金；拆分在除权日开盘前同步份额/成本/在途数量。</div>
          </div>
          <div className="panel pad" data-testid="desktop-audit-sources">
            <h2 style={{ marginBottom: 6 }}>桌面本机数据源</h2>
            <div className="tiny" style={{ marginBottom: 4, whiteSpace: 'normal' }}>内置合成示例：{dsStat.synthetic?.codes ?? '—'} 只 · {dsStat.synthetic?.rows ?? '—'} 行 · {dsStat.synthetic?.start} → {dsStat.synthetic?.end}（程序生成，非真实行情）。离线导入：{dsStat.csv?.available ? `${(dsStat.csv.codes || []).join(', ')} · ${dsStat.csv.rows} 行` : '尚未导入'}。</div>
            {pubItems.length > 0 ? (
              <div className="scroll thin" style={{ maxHeight: 260 }}>
                <table className="data" data-testid="desktop-audit-public-table"><thead><tr><th>代码</th><th>名称</th><th>东财行数 / 最新</th><th>新浪行数 / 最新</th><th>重叠日</th><th>一致日</th><th>冲突日</th><th>状态</th></tr></thead>
                  <tbody>{pubItems.map((it) => <tr key={it.code}><td>{it.code}</td><td className="txt">{s.dataset?.meta.etf_names?.[it.code] || ''}</td><td>{it.em_rows} / {it.em_end || '—'}</td><td>{it.sina_rows} / {it.sina_end || '—'}</td><td>—</td><td>—</td><td className={it.conflict_days ? 'up' : ''}>{it.conflict_days}</td><td className="txt">{it.status_label}</td></tr>)}</tbody></table>
              </div>
            ) : <div className="muted-box">尚未拉取公开 ETF 行情缓存。可在总览页运行台点击「一键更新公开行情」；离线导入 CSV/Parquet 亦可用于回测。</div>}
            <div className="tiny" style={{ marginTop: 8, whiteSpace: 'normal' }}>公开行情主源东方财富（push2his kline JSON，不复权日线，成交量手→份；同 AKShare fund_etf_hist_em 源）；备源新浪（KLineData 公开日线 JSON，成交量份；同 AKShare fund_etf_hist_sina 源），均以轻量 requests 直连。OHLC 按 0.001 元最小价位逐项比对：双源一致 / 单源待验 / 冲突隔离（冲突日剔除，不平均、不静默覆盖）；未闭市当日不纳入完整日线。公开源未导入公司行为事件，仅按不复权日线处理（合成示例内置 510500 拆分与 510300 分红事件用于验证公司行为路径）。</div>
          </div>
        </div>
      </div>
    );
  }
  if (mode !== 'local') return <div className="page"><div className="alert-strip info">当前为{mode === 'demo' ? '合成演示' : '本地导入'}模式：不包含真实核验结果。核验功能仅在本地真实研究快照模式可用。</div></div>;
  if (!v || !iv) return <div className="page"><div className="empty-state">正在加载核验数据…</div></div>;
  const sm = v.summary; const ledger = summary?.ledger; const rec = ledger?.metric_recompute;
  const statusCards: [string, string, string, string][] = [
    ['行情双源核验', sm.dual_source_passed ? '通过' : '未通过双源认证', sm.dual_source_passed ? 'ok' : 'warn', `局部比对：${sm.overlap_consistent_security_days}/${sm.overlap_security_days} 重叠券日一致，冲突 ${sm.overlap_conflicts}；补齐 ${sm.patched_security_days} 券日单源待核`],
    ['独立账务重建', ledger?.passed ? '通过' : '待核', ledger?.passed ? 'ok' : 'bad', ledger ? `${ledger.rows_checked} 个交易日 · 权益误差 ${ledger.max_eq_err.toFixed(2)} 元 · 现金误差 ${ledger.max_cash_err.toFixed(2)} 元 · 份额错配 ${ledger.share_mismatch_days} 天` : '—'],
    ['指标复算（Pandas vs DuckDB）', rec?.status || '—', rec?.status === '一致' ? 'ok' : 'warn', '同一份逐日权益的指标复算，仅标“指标复算”'],
    ['双引擎逐单对账', '待核', 'warn', 'E1/E2 为两种口径，不能充当双引擎；可比独立引擎尚未交付'],
  ];
  return (
    <div className="page" data-testid="page-audit">
      <div className="page-head"><h1>数据核验</h1><span className="tag dim">VERIFICATION · 只读</span><span className="tag dim">生成于 {v.generated_at}</span></div>
      <div className="four" data-testid="audit-cards">
        {statusCards.map(([t, st, c, d]) => <div key={t} className="panel pad"><div className="tiny">{t}</div><div style={{ fontSize: 16, fontWeight: 650, margin: '3px 0' }} className={c === 'ok' ? 'down' : c === 'bad' ? 'up' : 'gold'}>{st}</div><div className="tiny" style={{ whiteSpace: 'normal' }}>{d}</div></div>)}
      </div>
      <div className="panel" style={{ marginTop: 8 }}>
        <div className="subtabs">
          {([['market', '行情双源比对（补丁）'], ['daily', '日线覆盖与异常'], ['intraday', '分钟线核验'], ['ledger', '独立账务重建'], ['recompute', '指标复算'], ['dual', '双引擎状态']] as const).map(([k, l]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)} data-testid={`audit-tab-${k}`}>{l}</button>)}
        </div>
        {tab === 'market' && (
          <div className="pad" data-testid="audit-market">
            <div className="alert-strip warn">状态：<b>未通过双源认证</b>。{sm.dual_source_label}。按最小报价单位 {sm.tolerance} 元逐项核对开高低收；不静默补值、不自动平均。</div>
            <div className="scroll thin"><table className="data" data-testid="patch-table"><thead><tr><th>代码</th><th>名称</th><th>补丁来源</th><th>补丁区间</th><th>补丁行</th><th>重叠券日</th><th>四字段一致</th><th>冲突日</th><th>最大绝对差</th><th>开/高/低/收 一致</th><th>成交量一致</th><th>新增（补齐）券日</th><th>补齐状态</th><th>字段覆盖 OHLCVA</th><th>SHA-256</th></tr></thead>
              <tbody>{v.patch_checks.map((p) => <tr key={p.code}><td>{p.code}</td><td className="txt">{p.name}</td><td className="txt">{p.source}</td><td>{p.patch_start} → {p.patch_end}</td><td>{p.patch_rows}</td><td>{p.overlap_days}</td><td>{p.consistent_days}</td><td className={p.conflict_days ? 'up' : ''}>{p.conflict_days}</td><td>{p.max_abs_diff.toExponential(1)}</td><td>{['open', 'high', 'low', 'close'].map((f) => p.fields[f].consistent).join('/')}</td><td>{p.volume_overlap_equal}/{p.volume_overlap_compared}</td><td>{p.patched_days.join(', ')}</td><td><span className="tag warn">{p.patched_status}</span></td><td>{['open', 'high', 'low', 'close', 'volume', 'amount'].map((f) => p.field_coverage[f] === null ? '—' : Math.round((p.field_coverage[f] as number) * 100)).join('/')}%</td><td title={p.sha256}>{shortSha(p.sha256, 12)}</td></tr>)}</tbody>
              <tfoot><tr><td colSpan={5}><b>合计 {v.patch_checks.length} 个文件</b></td><td><b>{sm.overlap_security_days}</b></td><td><b>{sm.overlap_consistent_security_days}</b></td><td><b>{sm.overlap_conflicts}</b></td><td colSpan={3} /><td><b>{sm.patched_security_days}（待核）</b></td><td colSpan={4} /></tr></tfoot></table></div>
            <div className="tiny" style={{ marginTop: 6 }}>行情核验以证券、日期、市场、原价口径匹配；重叠一致仅证明补丁与既有本地研究快照一致，来源不独立不标“双源通过”。证据：{v.patch_checks[0]?.evidence}</div>
            <h3 style={{ margin: '12px 0 6px' }}>已知数据缺陷（{v.known_defects.length} 项）</h3>
            <div className="scroll thin"><table className="data"><thead><tr><th>标的</th><th>类型</th><th>缺陷</th><th>详情</th><th>证据</th></tr></thead><tbody>{v.known_defects.map((d, i) => <tr key={i}><td>{d.code}</td><td className="txt">{d.type}</td><td className="txt" style={{ whiteSpace: 'normal', maxWidth: 320, textAlign: 'left' }}>{d.title}</td><td className="txt mut" style={{ whiteSpace: 'normal', maxWidth: 520, textAlign: 'left' }}>{d.detail}</td><td className="txt mut">{d.evidence}</td></tr>)}</tbody></table></div>
            <h3 style={{ margin: '12px 0 6px' }}>来源清单</h3>
            <table className="data"><thead><tr><th>来源</th><th>路径（本地只读）</th><th>独立性</th></tr></thead><tbody>{v.sources.map((x, i) => <tr key={i}><td className="txt">{x.name}</td><td className="txt">{x.path}</td><td className="txt">{x.independence}</td></tr>)}</tbody></table>
          </div>
        )}
        {tab === 'daily' && (
          <div className="pad" data-testid="audit-daily">
            <div className="tiny" style={{ marginBottom: 6 }}>交易日历 {sm.calendar_start} → {sm.calendar_end}（{sm.calendar_days} 个交易日，取 15 只合并行情日期并集）。缺失日分类：停牌/登记（有已核公司行为解释）或数据缺口（待核/已补丁待核）。</div>
            <div className="scroll thin"><table className="data" data-testid="daily-table"><thead><tr><th>代码</th><th>名称</th><th>T+0</th><th>QDII</th><th>来源文件</th><th>原始区间</th><th>原始行</th><th>合并行</th><th>重复</th><th>缺失日数</th><th>缺失/停牌明细</th><th>OHLC 违规</th><th>零量日</th><th>量/额覆盖</th><th>成交量单位</th><th>极端波动（≥11%）</th><th>复权异常检查</th><th>QDII sgzt 缺</th><th>分红/拆分事件</th></tr></thead>
              <tbody>{v.etf_checks.map((e) => <tr key={e.code}><td>{e.code}</td><td className="txt">{e.name}</td><td>{e.is_t0 ? 'T+0' : 'T+1'}</td><td>{e.is_qdii ? '是' : '—'}</td><td className="txt mut">{e.source_file}</td><td>{e.orig_start} → {e.orig_end}</td><td>{e.orig_days}</td><td>{e.merged_days}</td><td className={e.duplicates ? 'up' : ''}>{e.duplicates}</td><td>{e.missing_count}</td><td className="txt" style={{ whiteSpace: 'normal', maxWidth: 300, textAlign: 'left' }}>{e.missing_days.length ? e.missing_days.map((m, i) => <span key={i} title={m.category} className={cls('tag', m.patched ? 'warn' : 'dim')} style={{ margin: 1 }}>{m.date.slice(5)}{m.patched ? ' 补' : ''}</span>) : '—'}</td><td>{e.ohlc_violations}</td><td>{e.zero_volume_days}</td><td>{Math.round(e.amount_coverage * 100)}% / {Math.round(e.volume_coverage * 100)}%</td><td className="txt">{e.amount_volume_unit_status}</td><td className="txt" style={{ whiteSpace: 'normal', maxWidth: 240, textAlign: 'left' }} title={e.extreme_moves.map((m) => m.date + ' ' + fmtPct(m.move) + ' ' + m.note).join('；')}>{e.extreme_moves_count ? `${e.extreme_moves_count} 次：` + e.extreme_moves.slice(0, 3).map((m) => m.date.slice(2) + ' ' + fmtPct(m.move, 0)).join('，') : '—'}</td><td className="txt"><span className={cls('tag', e.adj_check&&e.adj_check.status?.startsWith('异常') ? 'warn' : (e.adj_check?.status?.startsWith('正常') ? 'ok' : 'dim'))}>{e.adj_check.status}{e.adj_check.jump_days_gt_0_1pct ? ` · 跳变 ${e.adj_check.jump_days_gt_0_1pct}` : ''}</span></td><td>{e.qdii ? <span className="tag warn" title={e.qdii.note}>{e.qdii.sgzt_empty_2022plus}</span> : '—'}</td><td>{e.dividends}/{e.splits}</td></tr>)}</tbody></table></div>
            <h3 style={{ margin: '12px 0 6px' }}>复权 / 指标差异（既有 hfq 与独立重建的指标最大差异）</h3>
            <div className="scroll thin"><table className="data"><thead><tr><th>代码</th><th>名称</th><th>共同日</th><th>MOM20 最大差(pp)</th><th>首次差 &gt;0.05pp</th><th>close/MA60 最大差(pp)</th><th>RSI2 最大差</th><th>首次 RSI2 差 &gt;0.1</th></tr></thead><tbody>{v.indicator_diffs.map((d) => <tr key={d.code}><td>{d.code}</td><td className="txt">{d.name}</td><td>{d.n_common}</td><td className={d.max_mom20_diff_pp > 0.05 ? 'up' : ''}>{d.max_mom20_diff_pp.toFixed(4)}</td><td>{d.first_mom20_diff_gt005pp || '—'}</td><td>{d.max_close_vs_ma60_diff_pp.toFixed(4)}</td><td>{d.max_rsi2_diff.toFixed(4)}</td><td>{d.first_rsi2_diff_gt01 || '—'}</td></tr>)}</tbody></table></div>
            <div className="tiny" style={{ marginTop: 6 }}>复权口径：原始价（不复权）/ 仅调整拆分（原始价 × 已生效拆分累计因子）/ 完整复权（61_ 从原始价与已核公司行为重建的总回报信号价，前复权式展示）。E1 与 E2 的行情补齐差异见「交易流水」E1/E2 并排对比与 61_ 报告。510500 拆分 1.14539（2022-08-29，向上取整）与各 ETF 拆分事件均以公司行为事件展示。</div>
          </div>
        )}
        {tab === 'intraday' && (
          <div className="pad" data-testid="audit-intraday">
            <div className="alert-strip warn">{iv.summary.note} 同源聚合校验 ≠ 独立双源核验；5 分钟完整交易日应为 48 根、30 分钟 8 根（按实际交易时段：09:35–11:30、13:05–15:00；30m 为 10:00 10:30 11:00 11:30 14:00 14:30 15:00 及 13:30 等时点序列，以 61_ 实际导出为准）。</div>
            <div className="scroll thin"><table className="data" data-testid="intraday-table"><thead><tr><th>代码</th><th>名称</th><th>周期</th><th>来源文件</th><th>覆盖区间</th><th>根数</th><th>交易日</th><th>完整日</th><th>不完整日</th><th>不完整示例</th><th>重复时间戳</th><th>非标准时点</th><th>异常K线</th><th>聚合比对日</th><th>OHLC 一致</th><th>量一致</th><th>量换算倍数</th><th>区间内缺口日</th><th>状态</th><th>警告</th></tr></thead>
              <tbody>{iv.items.map((r, i) => <tr key={i}><td>{r.code}</td><td className="txt">{r.name}</td><td>{r.tf}</td><td className="txt mut">{r.source?.split('/').pop()}</td><td>{r.start?.slice(0, 16)}{r.end ? ' → ' + r.end.slice(0, 10) : ''}</td><td>{r.n_bars}</td><td>{r.n_days}</td><td>{r.full_days}</td><td>{r.partial_days}</td><td className="txt">{r.partial_examples?.map(([d, n]) => `${d.slice(5)}(${n})`).join(' ')}</td><td className={r.dup_timestamps ? 'up' : ''}>{r.dup_timestamps}</td><td className={r.bad_timestamps ? 'up' : ''}>{r.bad_timestamps}</td><td className={r.abnormal_bars ? 'up' : ''}>{r.abnormal_bars}</td><td>{r.agg_compare_days}</td><td>{r.agg_ohlc_ok_days}</td><td>{r.agg_vol_ok_days}</td><td className="txt">{(r.vol_multipliers || []).map((x) => x === 1 ? '份=份' : x === 100 ? '分钟份→日线手' : x).join(' / ') || '—'}</td><td className="txt">{(r.coverage_gaps || []).slice(0, 4).join(' ') || '—'}</td><td className="txt">{r.status}</td><td className="txt mut" style={{ whiteSpace: 'normal', maxWidth: 280, textAlign: 'left' }}>{r.warnings?.join('；') || '—'}</td></tr>)}</tbody></table></div>
            <h3 style={{ margin: '12px 0 6px' }}>未提供 / 缺失</h3>
            <ul className="note" style={{ paddingLeft: 18 }}>{iv.not_available.map((x, i) => <li key={i}>{x.note}</li>)}{iv.items.find((x) => x.code === '513100' && x.tf === '5m')?.partial_days ? <li>513100 纳指 QDII 的 5 分钟线共 {iv.items.find((x) => x.code === '513100' && x.tf === '5m')!.n_days} 个交易日、均不完整（多为 36 根/日，缺 09:35–10:30 段），不能用于 {`"`}完整交易日{`"`} 验证。</li> : null}</ul>
          </div>
        )}
        {tab === 'ledger' && (ledger ? (
          <div className="pad" data-testid="audit-ledger">
            <div className="alert-strip info">独立账务重建：不读取引擎账本中间量，仅由成交流水（成交价、数量、佣金）、原始行情与 61_ 核实公司行为重建现金、分红应收、份额、市值与每日权益，再与冻结逐日文件逐日比对。容差：权益/现金 ≤ {ledger.tolerance} 元，持仓份额逐日逐券一致。</div>
            <div className="kv" style={{ maxWidth: 640 }}>
              <div>运行</div><div className="txt" style={{ textAlign: 'left' }}>{s.bundle?.summary.run.run_id}</div>
              <div>结果</div><div>{ledger.passed ? <span className="tag ok">通过</span> : <span className="tag bad">未通过</span>}</div>
              <div>逐日核对行数</div><div>{ledger.rows_checked}</div>
              <div>最大权益误差（元）</div><div>{ledger.max_eq_err.toFixed(6)}</div>
              <div>最大现金误差（元）</div><div>{ledger.max_cash_err.toFixed(6)}</div>
              <div>最大应收误差（元）</div><div>{ledger.max_rec_err.toFixed(6)}</div>
              <div>份额错配天数</div><div className={ledger.share_mismatch_days ? 'up' : ''}>{ledger.share_mismatch_days}</div>
              <div>首个不一致日期</div><div>{ledger.first_bad ? JSON.stringify(ledger.first_bad) : '无'}</div>
              <div>佣金规则（成交 0.30 元/笔，未成交 0）</div><div>{ledger.commission_rule_ok ? <span className="tag ok">符合</span> : <span className="tag bad">{ledger.commission_violations} 笔违规</span>}</div>
              <div>整手（100 份）违规笔数</div><div>{ledger.lot_violations}</div>
              <div>成交价与滑点规则不符笔数</div><div>{ledger.price_rule_violations}</div>
              <div>负现金 / 负份额天数</div><div>{ledger.negative_cash_days} / {ledger.negative_share_days}</div>
              <div>行情缺失沿用最近收盘价的事件</div><div>{ledger.missing_price_event_count} 次{ledger.missing_price_events.length ? '（' + ledger.missing_price_events.slice(0, 4).map((e) => `${e.date} ${e.code}`).join('，') + (ledger.missing_price_event_count > 4 ? '…' : '') + '）' : ''}</div>
              <div>滑点是否重复扣除</div><div>否：成交价已含单边 0.10% 滑点，账本不重复扣；归因中单独列示</div>
              <div>分红 / 拆分处理</div><div>登记日收盘持仓定权 → 除息日计应收 → 到账日转现金；拆分按核实因子与舍入规则折算份额（先于当日成交）</div>
            </div>
            <div className="tiny" style={{ marginTop: 8 }}>61_ 冻结复核表 taskF_independent_ledger_checks.csv：61/61 PASSED（本平台仅对当前快照的 4 个运行独立重建，其余运行见 61_ 报告）。</div>
          </div>
        ) : <div className="empty-state">缺数据</div>)}
        {tab === 'recompute' && (rec ? (
          <div className="pad" data-testid="audit-recompute">
            <div className="alert-strip info">{rec.note} DuckDB SQL 版本 {rec.sql_version}。状态：<b>{rec.status}</b></div>
            <table className="data"><thead><tr><th>指标</th><th>Pandas</th><th>DuckDB SQL</th><th>绝对差</th><th>一致</th></tr></thead>
              <tbody>{rec.diffs.map((d) => <tr key={d.key}><td className="txt">{d.key}</td><td>{d.pandas === null ? '缺数据' : fmtNum(d.pandas, 8)}</td><td>{d.duckdb === undefined || d.duckdb === null ? '—' : fmtNum(d.duckdb, 8)}</td><td>{d.diff === null ? '—' : d.diff.toExponential(1)}</td><td>{d.ok ? <span className="tag ok">一致</span> : <span className="tag bad">不一致</span>}</td></tr>)}</tbody></table>
          </div>
        ) : <div className="empty-state">缺数据</div>)}
        {tab === 'dual' && (
          <div className="pad" data-testid="audit-dual">
            <div className="alert-strip warn"><b>{ledger?.dual_engine.label}</b> · {ledger?.dual_engine.note}</div>
            <div className="kv" style={{ maxWidth: 760 }}>
              <div>E2_clean · 61_ 候选</div><div className="txt" style={{ textAlign: 'left' }}>61_ 洁净重建严格开盘基线（重建总回报信号价 + 补齐缺失交易日与 该 ETF 尾部），待 GPT 复审</div>
              <div>E1_59_4a · 原数据冻结基线</div><div className="txt" style={{ textAlign: 'left' }}>59_ 4a 原样复现（含 510300 加法复权与 11-26 缺失），对照口径</div>
              <div>为何不能充当双引擎</div><div className="txt" style={{ textAlign: 'left' }}>两者行情快照与执行规则不同，是同一策略的两种口径而非两套独立实现；且当前不存在可与之逐单对账的独立引擎流水</div>
              <div>已完成的账户侧证据</div><div className="txt" style={{ textAlign: 'left' }}>独立账务重建（自写代码，非引擎）逐日现金/份额/市值/权益核对通过 → 见「独立账务重建」</div>
              <div>尚未完成</div><div className="txt" style={{ textAlign: 'left' }}>与 E2 可比的独立引擎逐单对账（待交付独立引擎后接入）；实际可成交性验证（缺实时盘口/逐笔）</div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
