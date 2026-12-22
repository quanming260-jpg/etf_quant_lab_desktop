// 复权显示因子：raw=1；split=原始价 × 已生效拆分累计因子（前复权式展示，仅拆不离分红）；其他模式返回 null（由 K 线用 61_ 信号价处理）
import type { BarFile } from '../types';
export function adjustFactorFor(bars: BarFile, mode: 'raw' | 'split' | 'qfq' | 'hfq'): number[] | null {
  const n = bars.bars.length;
  if (mode === 'raw') return new Array(n).fill(1);
  const splits = bars.events.filter((e) => e.type === 'split' && e.factor).sort((a, b) => (a.date < b.date ? -1 : 1));
  const factors = new Array<number>(n).fill(1);
  for (let i = 0; i < n; i++) { let f = 1; for (const s of splits) if (s.date <= bars.bars[i].d) f *= s.factor!; factors[i] = f; }
  if (mode === 'split') return factors;
  return null;
}
