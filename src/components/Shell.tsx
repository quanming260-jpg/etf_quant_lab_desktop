// 应用外壳：顶部导航（hash 路由，支持子路径刷新与重定向）、运行切换（E1/E2 × 2018/2022）、模式徽标。
import React, { useEffect, useState } from 'react';
import { useApp } from '../state/store';
import { cls } from '../lib/format';
import { FROZEN_RUN_GROUP_LABEL } from '../lib/legacyNotes';

const NAV = [
  ['overview', '回测总览'], ['positions', '仓位分析'], ['drawdown', '回撤复盘'], ['performance', '绩效分析'], ['trades', '交易流水'], ['compare', '策略对比'], ['audit', '数据核验'], ['versions', '版本快照'], ['import', '数据导入'],
];
export function useRoute(): [string, (r: string, sub?: string) => void] {
  const parse = () => { const h = location.hash.replace(/^#\/?/, '') || 'overview'; const [p, q] = h.split('?'); return { page: p || 'overview', sub: q || '' }; };
  const [r, setR] = useState(parse);
  useEffect(() => { const f = () => setR(parse()); window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f); }, []);
  return [r.page, (p: string, sub?: string) => { location.hash = '#/' + p + (sub ? '?' + sub : ''); }];
}
export function go(page: string, sub?: string) { location.hash = '#/' + page + (sub ? '?' + sub : ''); }

export function Logo() {
  return <div className="logo"><svg viewBox="0 0 32 29"><path fill="#f2c14e" d="M0 24V13L10 3h7L5 15v4L20 3h8L5 27H0zM12 27L31 7v8L20 27zM26 27l5-6v6z" /></svg>ETF QUANT <b>LAB</b></div>;
}

export const Shell: React.FC<{ page: string; children: React.ReactNode }> = ({ page, children }) => {
  const { s, dispatch, mode, reloadLocal, loadRun } = useApp();
  const app = s.dataset?.meta.app;
  const audit = s.dataset?.meta.audit;
  const [selOpen, setSelOpen] = useState(false);
  const auditLabel = mode === 'demo' ? '合成演示 · 非真实业绩' : mode === 'import' ? '本地导入（内存）' : mode === 'desktop' ? '本机桌面 · 独立引擎' : audit ? (audit.market.dual_source_passed ? '双源通过' : '行情局部核验 · 待双源') : '核验中';
  const auditCls = mode === 'local' ? 'warn' : mode === 'demo' ? 'warn' : mode === 'desktop' ? 'ok' : 'dim';
  const pickRun = (runId: string) => {
    const bk = s.dataset?.bundles?.[runId];
    if (bk) dispatch({ type: 'set_run', runId, keepDate: true, bundle: bk });
    else { loadRun(runId); dispatch({ type: 'select_run', runId }); }
  };
  return (
    <div className="shell">
      {s.loading && <div className="loading-bar" />}
      <header className="topnav">
        <a href="#/overview" style={{ display: 'flex' }}><Logo /></a>
        <nav className="nav-scroll" aria-label="主导航">
          {NAV.map(([id, label]) => (
            <a key={id} href={'#/' + id} className={cls('navlink', page === id && 'on')} data-testid={`nav-${id}`}>{label}</a>
          ))}
        </nav>
        <span className="sp" />
        {mode === 'demo' && <span className="mode-pill demo" data-testid="demo-badge">合成演示 · 非真实业绩</span>}
        {mode === 'import' && <span className="mode-pill import hide-sm">本地导入 · 仅内存</span>}
        {mode === 'local' && <span className="mode-pill local hide-sm"><i className="badge-dot" style={{ marginRight: 4 }} />本地快照 · 只读</span>}
        {mode === 'desktop' && <span className="mode-pill desktop hide-sm" data-testid="desktop-badge"><i className="badge-dot" style={{ marginRight: 4 }} />桌面直跑 · 本机独立引擎</span>}
        <span className={cls('tag', auditCls)} data-testid="audit-status" title="行情双数据源、独立账务重建、指标复算与双引擎状态" onClick={() => go('audit')} style={{ cursor: 'pointer' }}>{auditLabel}</span>
        {(mode === 'local' || mode === 'desktop') && s.dataset && (
          <div className="search-wrap hide-sm">
            <button onClick={() => setSelOpen((v) => !v)} title={mode === 'desktop' ? '切换本机桌面运行历史（最近完成的运行在前）' : '切换运行（策略版本 × 执行口径 × 回测区间，口径分列不混排）'} data-testid="run-switch">{mode === 'desktop' ? `运行 ${s.bundle ? s.bundle.summary.run.strategy_name.replace(/^S\d\w*\s*·\s*/, '') : '选择'} ▾` : (s.bundle?.summary.run.engine_label.split(' ')[0] || '运行') + ' ▾'}</button>
            {selOpen && (
              <div className="search-pop" style={{ left: 'auto', right: 0, width: 340, maxHeight: 460, overflowY: 'auto' }} data-testid="run-pop">
                <div className="grp">{mode === 'desktop' ? '本机运行历史（最新在前）' : FROZEN_RUN_GROUP_LABEL}</div>
                {s.dataset.meta.runs.length === 0 && <div className="tiny" style={{ padding: '6px 8px' }}>尚无运行，请先在总览页「新建回测 / 策略运行台」运行一次。</div>}
                {s.dataset.meta.runs.map((r) => (
                  <button key={r.run_id} className={r.run_id === s.runId ? 'on' : ''} data-testid={`run-option-${r.run_id}`} onClick={() => { setSelOpen(false); pickRun(r.run_id); }} style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 2 }}>
                    <span style={{ fontWeight: 600 }}>{mode === 'desktop' ? `${r.strategy_name} · ${r.strategy_version}` : r.engine_label}</span>
                    <span className="tiny">{mode === 'desktop' ? `${r.start} → ${r.end} · ${r.audit_status || r.engine_status} · ${r.run_id}` : `${r.window_label} · ${r.start} → ${r.end} · ${r.engine_status}`}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {(mode === 'local' || mode === 'desktop') && s.error && <button onClick={reloadLocal}>重连</button>}
      </header>
      {mode === 'demo' && <div className="alert-strip demo" data-testid="demo-identity" style={{ margin: '8px 14px 0' }}>合成演示 · 非真实业绩：本页全部行情、交易与账户结果均由程序合成，不是真实回测结果，不构成投资建议。</div>}
      {children}
      <footer className="footer" data-testid="mode-footer">
        {app?.name} v{app?.version} · {mode === 'demo' ? '公开演示构建 · 合成演示 · 非真实业绩（合成数据，非真实回测结果）' : mode === 'import' ? '本地导入模式（浏览器内存解析，不上传）' : mode === 'desktop' ? '本机桌面版 · 独立引擎本地计算 · 仅本机通信 · 不连接券商 · 无任何实盘操作' : '本地研究快照 · 只读 · 不运行策略 · 不连接券商 · 无任何实盘操作'} · 红涨绿跌
      </footer>
    </div>
  );
};
