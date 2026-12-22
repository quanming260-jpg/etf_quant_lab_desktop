// 数据导入：本地 JSON 数据包（仅浏览器内存解析、不上传）；格式说明与校验错误；演示构建下载合成示例。
import React, { useRef, useState } from 'react';
import { useApp } from '../state/store';
import { buildDemoPackage } from '../lib/demoData';
import { cls, downloadText } from '../lib/format';
import { go } from '../components/Shell';

export const ImportPage: React.FC = () => {
  const { importFile, s, mode } = useApp();
  const inputRef = useRef<HTMLInputElement>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [ok, setOk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const handle = async (file: File | undefined | null) => {
    if (!file) return; setBusy(true); setErrors([]); setOk(null);
    const r = await importFile(file); setBusy(false);
    if (r.ok) { setOk(`已导入「${file.name}」：${s.dataset?.mode === 'import' ? '数据在浏览器内存中解析，未上传任何内容。刷新页面后需重新导入。' : ''}`); setTimeout(() => go('overview'), 300); }
    else setErrors(r.errors);
  };
  return (
    <div className="page" data-testid="page-import">
      <div className="page-head"><h1>数据导入</h1><span className="tag dim">浏览器本地解析 · 不上传 · 不落盘</span></div>
      <div className="two" style={{ gridTemplateColumns: 'minmax(0,1.2fr) minmax(0,1fr)' }}>
        <div className="panel pad">
          <div className={cls('dropzone')} style={drag ? { borderColor: 'var(--gold)' } : undefined}
            onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
            onDrop={(e) => { e.preventDefault(); setDrag(false); handle(e.dataTransfer.files?.[0]); }}
            onClick={() => inputRef.current?.click()} data-testid="dropzone">
            <input ref={inputRef} type="file" accept=".json,application/json" style={{ display: 'none' }} onChange={(e) => { handle(e.target.files?.[0]); e.target.value = ''; }} data-testid="file-input" />
            <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 6 }}>{busy ? '正在解析…' : '点击选择或拖拽脱敏数据包（JSON）'}</div>
            <div className="note">文件仅在当前浏览器标签页的内存中解析与展示，不会上传到任何服务器，不写入 localStorage。上传前请自行确保内容已脱敏。</div>
          </div>
          {errors.length > 0 && <div className="alert-strip warn" style={{ marginTop: 10, display: 'block' }} data-testid="import-errors"><b>导入失败（{errors.length} 项）：</b><ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{errors.map((e, i) => <li key={i}>{e}</li>)}</ul></div>}
          {ok && <div className="alert-strip info" style={{ marginTop: 10 }} data-testid="import-ok">{ok}</div>}
          <div className="row" style={{ marginTop: 10 }}>
            <button onClick={() => downloadText('etf-quant-lab-demo-sample.json', JSON.stringify(buildDemoPackage()), 'application/json')} data-testid="download-sample">下载合成演示数据包（示例格式）</button>
            {mode === 'import' && <button onClick={() => { location.hash = '#/overview'; }}>返回总览</button>}
          </div>
          {mode === 'demo' && <div className="note" style={{ marginTop: 8 }}>当前为公开演示构建：仅内置合成演示数据；也可导入你自己准备的脱敏 JSON 包在内存中查看。</div>}
        </div>
        <div className="panel pad">
          <h2 style={{ marginBottom: 6 }}>数据包格式（import v1，最小字段集）</h2>
          <pre className="tiny mono" style={{ whiteSpace: 'pre-wrap', background: 'var(--panel2)', padding: 10, borderRadius: 6, lineHeight: 1.6 }}>{`{
  "format": "etf-quant-lab-import", "version": 1,
  "meta": { "app": {...}, "runs": [ { run_id, strategy_name, strategy_version,
      engine_code, engine_label, window, capital, start, end, ... } ],
    "targets": {cagr, mdd, calmar}, "conventions": {...} },
  "runs": { "<run_id>": {
      "summary": { headline, metrics[], monthly[], yearly[], rolling{},
                   drawdowns[], attribution{}, ledger{}, benchmark{}, ... },
      "daily": [{ d, eq, nav, cash, rec, mv, w, nh, pos:[{c,q,px,mv}], pnl, dd, ... }],
      "orders": [{ seq, sig_date, exec_date, code, name, side, action, kind, shares,
                   filled, reason_label, open_px, exec_px, notional, comm, slip_cost, ... }],
      "closed": [ ClosedTrade... ] } },
  "bars": { "<code>": { code, name, group, bars:[{d,o,h,l,c,v,a}],
              signal:[{d,o,h,l,c}], events:[{date,type,factor|div,...}] } },
  "verification": {...}, "comparison": {...}, "divergence": {...}
}`}</pre>
          <div className="note" style={{ marginTop: 6 }}>校验规则：format/version 必须匹配；每个 run 的 daily 必须非空（无逐日明细的运行不得按比例生成曲线）；日期须为 YYYY-MM-DD；文件 ≤ 80MB；未知 run 或缺失必要字段会拒绝并列出错误。交易日回测只应包含真实的成交与价格；缺字段时页面显示“缺数据”而非零。<br />点「下载合成演示数据包」可获得可直接导入的完整示例。</div>
        </div>
      </div>
    </div>
  );
};
