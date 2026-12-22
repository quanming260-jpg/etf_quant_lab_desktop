export function fmtMoney(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '缺数据';
  return '¥' + v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
export function fmtNum(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '缺数据';
  return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
export function fmtInt(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '缺数据';
  return Math.round(v).toLocaleString('en-US');
}
export function fmtPct(v: number | null | undefined, digits = 2, sign = true): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '缺数据';
  const s = (v * 100).toFixed(digits);
  return (sign && v > 0 ? '+' : '') + s + '%';
}
export function fmtPP(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '缺数据';
  return (v > 0 ? '+' : '') + v.toFixed(digits) + ' pp';
}
export function fmtVal(v: number | null | undefined, fmt: string, unit = ''): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '缺数据';
  switch (fmt) {
    case 'pct': return fmtPct(v, 2);
    case 'pct_signed': return fmtPct(v, 2, false);
    case 'money': return fmtMoney(v, 2);
    case 'num2': return fmtNum(v, 2);
    case 'num1': return fmtNum(v, 1);
    case 'int': return fmtInt(v);
    case 'pp': return fmtPP(v, 2);
    default: return fmtNum(v, 2) + unit;
  }
}
export const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ');

/** 红涨绿跌（A 股惯例）：正 → up(红)，负 → down(绿) */
export function pnlClass(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v) || v === 0) return 'flat';
  return v > 0 ? 'up' : 'down';
}
export function heatBg(v: number): string {
  const a = Math.min(0.85, 0.08 + Math.abs(v) * 4);
  return v >= 0 ? `rgba(230,86,92,${a})` : `rgba(24,158,136,${a})`;
}
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}
export function safeCsvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}
export function downloadText(filename: string, text: string, mime = 'text/csv;charset=utf-8') {
  // 仅 CSV 加 UTF-8 BOM（便于 Excel 直接打开）；JSON 等数据包不得加 BOM，否则标准 JSON.parse 会失败
  const blob = new Blob([mime.includes('csv') ? '\ufeff' + text : text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; document.body.appendChild(a); a.click();
  setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 100);
}
export function shortSha(s: string | null | undefined, n = 12): string {
  if (!s) return '—';
  return s.length > n ? s.slice(0, n) + '…' : s;
}
