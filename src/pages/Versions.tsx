// 版本与快照：策略 / 数据 / 回测引擎三个维度独立版本管理；run_id、输入哈希、源文件 SHA-256、输入清单、冻结对照表（含 5 万仅汇总、压力情景）。
// R9：新增「项目策略体系总览」卡片；冻结策略升级为可展开/收起的结构化策略说明书卡片（复用 StrategyDocBody）。
import React, { useState } from 'react';
import { useApp } from '../state/store';
import { cls, fmtInt, fmtMoney, fmtNum, fmtPct, shortSha } from '../lib/format';
import { PROJECT_DOC, resolveStrategyDoc } from '../lib/strategyDocs';
import { StrategyDocBody } from '../components/StrategyDocModal';

export const Versions: React.FC = () => {
  const { s, dispatch, loadRun } = useApp();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  if (!s.dataset || !s.bundle) return <div className="page"><div className="empty-state">加载中…</div></div>;
  const meta = s.dataset.meta; const summary = s.bundle.summary; const run = summary.run;
  const fc = summary.frozen_check;
  const strategies = meta.strategies || [];
  const allExpanded = strategies.length > 0 && strategies.every((x) => expanded[x.id]);
  const toggleAll = (on: boolean) => { const next: Record<string, boolean> = {}; for (const x of strategies) next[x.id] = on; setExpanded(next); };
  const toggleOne = (id: string) => setExpanded((m) => ({ ...m, [id]: !m[id] }));
  const switchRun = (runId: string) => {
    const bk = s.dataset?.bundles?.[runId];
    if (bk) dispatch({ type: 'set_run', runId, keepDate: true, bundle: bk });
    else { loadRun(runId); dispatch({ type: 'select_run', runId }); }
  };
  return (
    <div className="page" data-testid="page-versions">
      <div className="page-head"><h1>版本与快照</h1><span className="tag dim">策略版本 · 数据快照 · 回测引擎分别存储</span><span className="tag gold">网站 v{meta.app.version}</span></div>

      {/* 项目策略体系总览（简版，完整方法论见回测总览「ⓘ 策略说明」） */}
      <div className="panel pad versions-overview" data-testid="versions-project-overview" style={{ marginBottom: 8 }}>
        <div className="row wrap" style={{ gap: 8 }}>
          <h2>{PROJECT_DOC.title}</h2>
          <span className="tag gold">{PROJECT_DOC.version}</span>
          <span className="doc-shorttag">{PROJECT_DOC.shortTag}</span>
          <span className="tag dim">{PROJECT_DOC.roleBadge}</span>
        </div>
        <div className="doc-oneliner" style={{ marginTop: 6 }}>{PROJECT_DOC.oneLiner}</div>
        <p className="versions-overview-pos">{PROJECT_DOC.positioning}</p>
        <div className="doc-grid versions-fw">
          {PROJECT_DOC.framework.map((f) => (
            <div key={f.id} className="doc-field" data-framework={f.id}>
              <div className="doc-fw-head"><b>{f.name}</b><span className="doc-shorttag">{f.tag}</span></div>
              <p>{f.role}</p>
            </div>
          ))}
        </div>
        <div className="tiny" style={{ marginTop: 6 }}>回测纪律：{PROJECT_DOC.disciplines.map((d) => d.title).join(' · ')}</div>
      </div>

      <div className="two">
        <div className="panel pad">
          <div className="row wrap" style={{ marginBottom: 6 }}>
            <h2>冻结策略（统一命名，58_）· 点击卡片展开结构化说明书</h2>
            <span className="sp" />
            <button onClick={() => toggleAll(true)} disabled={allExpanded} data-testid="versions-expand-all" title="展开全部策略说明书">全部展开</button>
            <button onClick={() => toggleAll(false)} disabled={!strategies.some((x) => expanded[x.id])} data-testid="versions-collapse-all" title="收起全部策略说明书">全部收起</button>
          </div>
          <div className="stack strategy-cards">
            {strategies.map((x) => {
              const doc = resolveStrategyDoc(x.id) || resolveStrategyDoc(x.name);
              const open = !!expanded[x.id];
              return (
                <div key={x.id} className={cls('strategy-card', open && 'open')} data-testid={`versions-strategy-card-${x.id}`} data-expanded={open}>
                  <div
                    className="strategy-card-head"
                    role="button" tabIndex={0} aria-expanded={open}
                    onClick={() => toggleOne(x.id)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleOne(x.id); } }}
                    data-testid={`versions-strategy-toggle-${x.id}`}
                    title={open ? '点击收起说明书' : '点击展开结构化说明书'}
                  >
                    <div className="strategy-card-main">
                      <div className="row wrap" style={{ gap: 6 }}>
                        <b className="strategy-card-title">{x.name}</b>
                        <span className="tag gold">{x.version}</span>
                        {doc && 'shortTag' in doc ? <span className="doc-shorttag">{doc.shortTag}</span> : null}
                        <span className="tag dim">{x.status}</span>
                      </div>
                      <div className="tiny" style={{ whiteSpace: 'normal', marginTop: 3 }}>{x.summary}</div>
                      <div className="tiny" style={{ whiteSpace: 'normal', marginTop: 2 }}>执行/口径：{x.execution} · 裁决：{x.decision}</div>
                    </div>
                    <span className="strategy-card-chev" aria-hidden="true">{open ? '收起 ▴' : '展开说明书 ▾'}</span>
                  </div>
                  {open && (
                    <div className="strategy-card-body" data-testid={`versions-strategy-body-${x.id}`}>
                      {doc ? <StrategyDocBody doc={doc} /> : <div className="muted-box">暂无该策略的结构化说明书（仅展示上方基础信息）。</div>}
                    </div>
                  )}
                </div>
              );
            })}
            {strategies.length === 0 && <div className="muted-box">当前数据包未提供策略清单。</div>}
          </div>
        </div>
        <div className="panel pad">
          <h2 style={{ marginBottom: 6 }}>当前运行（{run.run_id}）</h2>
          <div className="kv">
            <div>策略版本</div><div>{run.strategy_name} {run.strategy_version} · {run.execution}</div>
            <div>回测引擎口径</div><div className="txt" style={{ textAlign: 'left' }}>{run.engine_label} · {run.engine_status}</div>
            <div>数据快照 / 数据变体</div><div className="txt" style={{ textAlign: 'left' }}>{run.data_snapshot} · {run.data_variant}</div>
            <div>本金 / 区间 / 模式</div><div>{fmtInt(run.capital)} 元 · {run.start} → {run.end} · {run.run_mode_label}</div>
            <div>费用</div><div>佣金 ¥{run.cost_model.commission_per_fill.toFixed(2)}/笔（成交）· 单边滑点 {(run.cost_model.slippage_one_way * 100).toFixed(2)}% · 现金 {(run.cost_model.cash_rate * 100).toFixed(0)}%</div>
            <div>输入哈希（input_hash）</div><div title={run.input_hash}>{shortSha(run.input_hash, 24)}{run.input_hash.length > 24 ? '…' : ''}</div>
            <div>导入时间</div><div>{run.imported_at}</div>
            <div>校验：冻结汇总对照</div><div>{fc ? (fc.all_match ? <span className="tag ok">全部一致（{fc.checks.length} 项）</span> : <span className="tag bad">存在差异</span>) : '缺数据'}</div>
          </div>
          {fc && <div className="scroll thin" style={{ maxHeight: 170, marginTop: 6 }}><table className="data"><thead><tr><th>对照项（{fc.source}）</th><th>本平台复算</th><th>冻结 CSV</th><th>差</th><th>一致</th></tr></thead><tbody>{(fc.checks || []).map((c) => <tr key={c.label}><td className="txt">{c.label}</td><td>{c.ours === null ? '缺数据' : fmtNum(c.ours, 4)}</td><td>{c.frozen === null ? '缺数据' : fmtNum(c.frozen, 4)}</td><td>{c.diff === null ? '—' : c.diff.toExponential(1)}</td><td>{c.ok ? <span className="tag ok">✓</span> : <span className="tag bad">✗</span>}</td></tr>)}</tbody></table></div>}
          {(run.notes || []).length ? <div className="tiny" style={{ marginTop: 6 }}>{(run.notes || []).map((n, i) => <div key={i}>· {n}</div>)}</div> : null}
        </div>
      </div>
      <div className="panel pad" style={{ marginTop: 8 }}>
        <h2 style={{ marginBottom: 6 }}>全部已接入运行（每次导入唯一 run_id 与输入哈希；口径不可比时单列）</h2>
        <div className="scroll thin"><table className="data" data-testid="runs-table"><thead><tr><th>run_id</th><th>策略</th><th>引擎口径</th><th>窗口</th><th>本金</th><th>区间</th><th>交易日</th><th>成交/未成交</th><th>期末权益</th><th>年化</th><th>最大回撤</th><th>输入哈希</th><th>源文件</th><th>状态</th><th /></tr></thead>
          <tbody>{(meta.runs || []).map((r) => <tr key={r.run_id} className={cls(r.run_id === s.runId && 'active')}><td title={r.run_id}>{shortSha(r.run_id, 26)}</td><td className="txt">{r.strategy_name} {r.strategy_version}</td><td className="txt">{r.engine_label}</td><td>{r.window_label}</td><td>{fmtInt(r.capital)}</td><td>{r.start} → {r.end}</td><td>{r.n_days}</td><td>{r.n_filled}/{r.n_unfilled}</td><td>{fmtMoney(r.final_equity)}</td><td className="gold">{fmtPct(r.cagr)}</td><td className="down">{fmtPct(r.mdd, 2, false)}</td><td title={r.input_hash}>{shortSha(r.input_hash, 10)}</td><td className="txt mut" style={{ whiteSpace: 'normal', maxWidth: 320, textAlign: 'left' }}>{(r.source_files || []).map((f) => f.path.split('/').pop()).join(' / ')}</td><td className="txt">{r.engine_status}</td><td><button onClick={() => switchRun(r.run_id)} data-testid={`run-switch-${r.run_id}`} title={`切换到 ${r.strategy_name} ${r.strategy_version}`}>切换</button></td></tr>)}</tbody></table></div>
        <details style={{ marginTop: 6 }}><summary className="tiny" style={{ cursor: 'pointer', color: 'var(--gold)' }}>当前运行源文件 SHA-256</summary><div className="tiny mono" style={{ wordBreak: 'break-all' }}>{(run.source_files || []).map((f) => <div key={f.path}>· {f.path} · {f.bytes} B · {f.rows ?? '—'} 行 · {f.sha256}</div>)}</div></details>
      </div>
      <div className="panel pad" style={{ marginTop: 8 }}>
        <h2 style={{ marginBottom: 6 }}>冻结统一窗口表（61_ taskF_unified_windows / taskA_repro_59 · 独立起跑 · 真实冻结文件）</h2>
        <div className="scroll thin" style={{ maxHeight: 420 }}><table className="data" data-testid="windows-table"><thead><tr><th>口径</th><th>窗口</th><th>本金</th><th>区间</th><th>交易日</th><th>期末权益</th><th>累计收益</th><th>年化</th><th>最大回撤</th><th>夏普</th><th>卡玛</th><th>波动</th><th>成交</th><th>未成交</th><th>佣金</th><th>滑点</th><th>换手</th><th>平均仓位</th><th>空仓日</th><th>最长空仓</th><th>胜率</th><th>盈亏比</th><th>距30%</th><th>回撤超20%</th><th>说明</th></tr></thead>
          <tbody>{(meta.summary_windows || []).map((w, i) => <tr key={i} className={w.capital !== 200000 || !w.has_daily_detail ? 'dimrow' : ''}><td className="txt">{w.tag_label}</td><td>{w.window}</td><td>{fmtInt(w.capital)}</td><td>{w.start} → {w.end}</td><td>{w.n_td}</td><td>{fmtMoney(w.final_equity)}</td><td className={w.total_ret_pct >= 0 ? 'up' : 'down'}>{fmtPct(w.total_ret_pct / 100)}</td><td>{w.cagr_pct.toFixed(2)}%</td><td className="down">{w.mdd_pct.toFixed(2)}%</td><td>{w.sharpe.toFixed(2)}</td><td>{w.calmar.toFixed(2)}</td><td>{w.vol_pct.toFixed(2)}%</td><td>{fmtInt(w.filled)}</td><td>{fmtInt(w.unfilled)}</td><td>{fmtMoney(w.comm, 0)}</td><td>{fmtMoney(w.slip, 0)}</td><td>{w.ann_turnover.toFixed(1)}x</td><td>{w.avg_risk_pct.toFixed(1)}%</td><td>{fmtInt(w.flat_days)}</td><td>{fmtInt(w.max_flat_td)}</td><td>{w.win_rate_pct.toFixed(1)}%</td><td>{w.plr.toFixed(2)}</td><td className={w.gap_cagr_30pp >= 0 ? 'up' : 'down'}>{w.gap_cagr_30pp.toFixed(2)}pp</td><td className={w.gap_mdd_20pp > 0 ? 'up' : 'down'}>+{w.gap_mdd_20pp.toFixed(2)}pp</td><td className="txt mut">{w.note || (w.ledger_ok === false ? '账本未通过' : '')}</td></tr>)}</tbody></table></div>
        <div className="tiny" style={{ marginTop: 6 }}>5 万本金与压力情景（滑点 0.20%、买延 T+2）仅汇总展示，不绘制曲线、不按比例缩放；年化按 61_ 精确口径（实际首末自然日差 / 365.25）计算；本平台复算的 20 万 2018/2022 四个运行已在上方运行表分列。</div>
      </div>
      <div className="panel pad" style={{ marginTop: 8 }}>
        <h2 style={{ marginBottom: 6 }}>口径约定</h2>
        <div className="note">{Object.entries(meta.conventions || {}).map(([k, v]) => <div key={k}>· {v}</div>)}<div>· 独立起跑（现金起跑）与连续切片历史曲线分开；失败批次仅限研究和诊断，不覆盖上一通过快照。</div></div>
      </div>
    </div>
  );
};
