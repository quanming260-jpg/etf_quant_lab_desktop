import React from 'react';
import { Shell, useRoute } from './components/Shell';
import { Overview } from './pages/Overview';
import { Positions } from './pages/Positions';
import { Drawdown } from './pages/Drawdown';
import { Performance } from './pages/Performance';
import { Trades } from './pages/Trades';
import { Compare } from './pages/Compare';
import { Audit } from './pages/Audit';
import { Versions } from './pages/Versions';
import { ImportPage } from './pages/ImportPage';
import { useApp } from './state/store';

const PAGES: Record<string, React.FC> = { overview: Overview, positions: Positions, drawdown: Drawdown, performance: Performance, trades: Trades, compare: Compare, audit: Audit, versions: Versions, import: ImportPage };

export function App() {
  const [page] = useRoute();
  const { s, dispatch } = useApp();
  // 绩效页热力图点击 → 总览定位到该月（hash #/overview?month=YYYY-MM-DD 时：选月末交易日并进入该月复盘）
  React.useEffect(() => {
    const h = location.hash; const m = h.match(/overview\?month=(\d{4}-\d{2}-\d{2})/);
    if (m && s.bundle) {
      const dates = s.bundle.daily.map((d) => d.d); const end = m[1]; const ym = end.slice(0, 7);
      const mm = dates.filter((d) => d.startsWith(ym)); const target = mm.length ? mm[mm.length - 1] : end;
      dispatch({ type: 'select_date', date: target, locked: true });
      dispatch({ type: 'nav_to_kline' });
    }
  }, [page, s.bundle, dispatch]);
  const Comp = PAGES[page] || Overview;
  const title = ({ overview: '回测总览', positions: '仓位分析', drawdown: '回撤复盘', performance: '绩效分析', trades: '交易流水', compare: '策略对比', audit: '数据核验', versions: '版本快照', import: '数据导入' } as any)[page] || '';
  React.useEffect(() => { document.title = `ETF Quant Lab · ${title}`; }, [title]);
  return <Shell page={PAGES[page] ? page : 'overview'}><Comp /></Shell>;
}
