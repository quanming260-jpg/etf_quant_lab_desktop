// 桌面本机直跑版「新建回测 / 策略运行台」：内置预置策略一键回测 + 可信 .py 拖入确认运行 +
// 公开 ETF 行情缓存更新/CSV 导入 + 进度/取消 + 历史运行切换 + 交易流水 CSV 导出。
// 仅 desktop 入口注册渲染，不进入 dist-local / dist-demo。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from '../src/state/store';
import { cls, downloadText, fmtMoney, fmtPct, fmtNum, safeCsvCell } from '../src/lib/format';
import { desktopApi, DesktopApiError } from './api';
import type { DesktopCatalog, DesktopJob, DesktopRunRow } from './api';
import { bridge, IS_TAURI_RUNTIME as IS_TAURI, type ScriptPick } from './bridge';
import { FALLBACK_PRESETS, DEFAULT_PRESET_ID } from './presetsFallback';
import { ExtraPanel } from './extraPanelStub';

const CONFIRM_TEXT = '运行外部 Python 策略？该文件能以本机用户权限执行代码，程序未提供操作系统级沙箱，只运行你已审阅并信任的文件。（取消[默认] / 我信任该文件并运行一次）';

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error('当前环境不支持 Web Crypto，无法计算 SHA-256');
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function fmtBytes(n: number): string { return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`; }
function fmtTime(iso?: string | null): string { if (!iso) return '—'; const d = new Date(iso); return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('zh-CN', { hour12: false }); }

interface PendingScript { name: string; size: number; sha: string; bytes?: ArrayBuffer; token?: string }

export const RunPanel: React.FC = () => {
  const { s, refreshDataset } = useApp();
  const [open, setOpen] = useState(true);
  const [catalog, setCatalog] = useState<DesktopCatalog | null>(null);
  const [history, setHistory] = useState<DesktopRunRow[]>([]);
  const [preset, setPreset] = useState(DEFAULT_PRESET_ID);
  const [capital, setCapital] = useState('200000');
  const [start, setStart] = useState('2022-01-04');
  const [end, setEnd] = useState('');
  const [slippageBp, setSlippageBp] = useState(10);
  const [dataSource, setDataSource] = useState<'synthetic' | 'public' | 'csv'>('synthetic');
  const [msg, setMsg] = useState('');
  const [msgKind, setMsgKind] = useState<'info' | 'ok' | 'err'>('info');
  const [job, setJob] = useState<DesktopJob | null>(null);
  const [busy, setBusy] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [csvBusy, setCsvBusy] = useState(false);
  const [csvCode, setCsvCode] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [pending, setPending] = useState<PendingScript | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmErr, setConfirmErr] = useState('');
  const pollRef = useRef<any>(null);
  const scriptInputRef = useRef<HTMLInputElement>(null);
  const csvInputRef = useRef<HTMLInputElement>(null);

  const say = (text: string, kind: 'info' | 'ok' | 'err' = 'info') => { setMsg(text); setMsgKind(kind); };
  const stopPoll = () => {
    const cur = pollRef.current;
    if (typeof cur === 'function') { try { cur(); } catch { /* ignore */ } pollRef.current = null; }
    else if (cur) { clearInterval(cur); pollRef.current = null; }
  };

  const reloadCatalog = useCallback(async () => {
    try {
      const cat = await bridge.catalog();
      setCatalog(cat);
      setHistory(cat.runs || []);
      if (!end && cat.defaults?.end) setEnd(String(cat.defaults.end));
      return cat;
    } catch (e: any) {
      say('读取桌面运行台目录失败：' + (e?.message || e), 'err');
      return null;
    }
  }, [end]);

  const applyPendingPick = (p: PendingScript) => {
    setConfirmErr('');
    setPending(p);
    say(`已读取 ${p.name}（${fmtBytes(p.size)}）：确认前未上传、未导入、未执行任何代码。`, 'info');
  };

  useEffect(() => { void reloadCatalog(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { stopPoll(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Tauri 原生拖入 .py：Rust 读取字节并算 SHA-256 后仅回传不透明令牌（不暴露路径）
  useEffect(() => {
    if (!IS_TAURI) return;
    let dead = false;
    let un: (() => void) | null = null;
    void bridge.onScriptDropped((info) => {
      if (dead) return;
      if (info.ok && info.token && info.filename && info.sha256) {
        applyPendingPick({ name: info.filename, size: info.size || 0, sha: info.sha256, token: info.token });
      } else {
        say(info.error || '拖入文件无效：仅支持单个 .py 策略文件', 'err');
      }
    }).then((fn) => { if (dead) { try { fn(); } catch { /* ignore */ } } else un = fn; }).catch(() => { /* ignore */ });
    return () => { dead = true; if (un) { try { un(); } catch { /* ignore */ } } };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // 切换行情来源时，结束日期默认跟随该来源的数据最新日（用户仍可手动调整）
  useEffect(() => {
    const st0 = catalog?.data_status;
    if (!st0) return;
    if (dataSource === 'synthetic' && st0.synthetic?.end) setEnd(String(st0.synthetic.end));
    else if (dataSource === 'public' && st0.public?.available && st0.public.latest) setEnd(String(st0.public.latest));
    else if (dataSource === 'csv' && st0.csv?.available && st0.csv.end) setEnd(String(st0.csv.end));
  }, [dataSource, catalog]);

  const pollJob = useCallback((jobId: string) => {
    stopPoll();
    const handle = (st: DesktopJob) => {
      setJob(st);
      if (st.status === 'completed') {
        stopPoll(); setBusy(false);
        const rid = st.result?.run_id || st.run_id;
        say(`回测完成：${st.strategy_name}${st.kind_label ? ' · ' + st.kind_label : ''} · ${rid} · 期末权益 ${fmtMoney(st.result?.final_equity)} · 已切换为当前运行`, 'ok');
        void (async () => {
          await refreshDataset(rid);
          try {
            const cat = await bridge.catalog();
            if (cat) { setCatalog(cat); setHistory(cat.runs || []); }
          } catch { /* ignore */ }
        })();
      } else if (st.status === 'failed') {
        stopPoll(); setBusy(false);
        const lineNote = st.error_line ? `（第 ${st.error_line} 行）` : '';
        say(`回测失败：${st.error || '未知错误'}${lineNote}`, 'err');
      } else if (st.status === 'cancelled') {
        stopPoll(); setBusy(false);
        say(`已取消任务 ${jobId}，子进程树已清理，未提交任何结果。`, 'info');
      }
    };
    const onErr = (e: any) => {
      stopPoll(); setBusy(false);
      say('查询任务状态失败：' + (e?.message || e), 'err');
    };
    pollRef.current = bridge.watchJob(jobId, handle, onErr);
  }, [refreshDataset]); // eslint-disable-line react-hooks/exhaustive-deps

  const beginJob = useCallback(async (mk: () => Promise<DesktopJob>) => {
    setBusy(true); setMsg(''); setJob(null);
    try {
      const st = await mk();
      setJob(st);
      say(`任务已排队：${st.strategy_name} · ${st.data_source} 行情，正在独立 worker 中运行…`, 'info');
      pollJob(st.job_id);
    } catch (e: any) {
      setBusy(false);
      say('创建回测失败：' + (e?.message || e), 'err');
    }
  }, [pollJob]);

  const params = () => ({ capital: Number(capital), start, end: end || undefined, slippage_bp: Number(slippageBp), commission: 0.30 });
  const validateParams = (): string | null => {
    const cap = Number(capital);
    if (!Number.isFinite(cap) || cap < 10000 || cap > 100000000) return '本金需在 10,000 ~ 100,000,000 元之间';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) return '开始日期格式应为 YYYY-MM-DD';
    if (end && !/^\d{4}-\d{2}-\d{2}$/.test(end)) return '结束日期格式应为 YYYY-MM-DD';
    if (end && start > end) return '开始日期不能晚于结束日期';
    return null;
  };

  const runPreset = () => {
    const err = validateParams();
    if (err) { say(err, 'err'); return; }
    void beginJob(() => bridge.createPresetRun(preset, dataSource, params()));
  };

  const cancelJob = async () => {
    if (!job || !['queued', 'running'].includes(job.status)) return;
    try { const st = await bridge.cancelJob(job.job_id); setJob(st); say('已请求取消任务，正在终止子进程树…', 'info'); }
    catch (e: any) { say('取消失败：' + (e?.message || e), 'err'); }
  };

  // ---------- 外部 .py：读取字节 → 计算 SHA-256 → 弹出确认（确认前不上传、不执行） ----------
  const applyScriptPick = (p: ScriptPick) => {
    applyPendingPick({ name: p.filename, size: p.size, sha: p.sha256, token: p.token });
  };

  const pickScriptTauri = async () => {
    try {
      const p = await bridge.pickScriptFile();
      if (p) applyScriptPick(p);
    } catch (e: any) { say('读取策略文件失败：' + (e?.message || e), 'err'); }
  };

  const onScriptFile = async (file: File | null | undefined) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.py')) { say('仅支持 .py 策略文件（单文件 UTF-8）', 'err'); return; }
    if (file.size === 0) { say('策略文件为空', 'err'); return; }
    if (file.size > 256 * 1024) { say('策略文件超过 256KB 上限', 'err'); return; }
    try {
      const bytes = await file.arrayBuffer();
      const sha = await sha256Hex(bytes);
      applyPendingPick({ name: file.name, size: file.size, sha, bytes });
    } catch (e: any) { say('读取策略文件失败：' + (e?.message || e), 'err'); }
  };

  const cancelConfirm = () => {
    setPending(null); setConfirmBusy(false); setConfirmErr('');
    say('已取消：未上传、未导入、未执行该策略文件。', 'info');
  };

  const trustAndRun = async () => {
    if (!pending || confirmBusy) return;
    const err = validateParams();
    if (err) { setConfirmErr(err); return; }
    setConfirmBusy(true); setConfirmErr('');
    try {
      // 仅在用户明确点击「我信任该文件并运行一次」后才暂存文件字节（仅存字节、不执行）并在独立 worker 中运行一次
      let st: DesktopJob;
      if (IS_TAURI) {
        const tok = pending.token;
        if (!tok) { setConfirmErr('缺少策略文件令牌，请重新选择文件'); setConfirmBusy(false); return; }
        st = await bridge.startScriptRun(tok, dataSource, params());
      } else {
        const bytes = pending.bytes;
        if (!bytes) { setConfirmErr('缺少策略文件内容，请重新选择文件'); setConfirmBusy(false); return; }
        st = await bridge.startScriptRunBrowser(bytes, pending.name, pending.sha, dataSource, params());
      }
      const doneName = pending.name; const doneSha = pending.sha;
      setPending(null); setConfirmBusy(false);
      setBusy(true); setJob(st);
      say(`已确认信任并运行一次：${doneName} · SHA-256 ${doneSha.slice(0, 12)}…（用户脚本，未独立验证）`, 'info');
      pollJob(st.job_id);
    } catch (e: any) {
      setConfirmBusy(false);
      const ae = e as DesktopApiError & { code?: string | null };
      if (ae?.code === 'hash_mismatch' || ae?.status === 409) {
        setPending(null);
        say('文件内容已变化（哈希不一致），请重新选择文件并重新确认。', 'err');
      } else {
        setConfirmErr('运行失败：' + (e?.message || e));
      }
    }
  };

  // ---------- 公开行情更新 / CSV 导入 / 模板 / 导出 ----------
  const updatePublic = async () => {
    if (updating) return;
    setUpdating(true); say('正在拉取公开 ETF 日线（东方财富主源 + 新浪备源，增量更新最近 10 个交易日）…', 'info');
    try {
      const res = await bridge.updateData({ preset_id: preset });
      const rows: any[] = res.results || [];
      const okCount = rows.filter((r) => (r.em && r.em.ok) || (r.sina && r.sina.ok)).length;
      const dual = rows.filter((r) => r.status === 'dual_consistent').length;
      const conflict = rows.filter((r) => r.status === 'conflict_isolated').length;
      const single = rows.filter((r) => r.status === 'single_source').length;
      const latest = res.latest || rows.map((r) => r.validation?.em_latest || r.validation?.sina_latest).filter(Boolean).sort().pop();
      if (res.ok) {
        // 更新成功后自动切换到公开缓存行情，并把结束日期同步到最新完整交易日
        await reloadCatalog();
        setDataSource('public');
        if (latest) setEnd(String(latest));
        say(`公开行情更新完成：${okCount}/${rows.length} 只可用（最新 ${latest || '—'}）；双源一致 ${dual} · 单源待验 ${single} · 冲突隔离 ${conflict}。已切换至公开缓存行情，点击「运行回测」即可跑到最新交易日。`, 'ok');
      } else {
        // 后端已汇总首只标的 em / sina 具体失败原因，直接透出而非笼统提示
        say(`公开行情更新失败：${res.error || '所有来源均不可用'}（可继续使用内置合成行情或导入 CSV）`, 'err');
        await reloadCatalog();
      }
    } catch (e: any) { say('公开行情更新失败：' + (e?.message || e), 'err'); }
    finally { setUpdating(false); }
  };

  const importCsvByToken = async (token: string) => {
    setCsvBusy(true);
    try {
      const res = await bridge.importMarketToken(token, csvCode.trim() || undefined);
      say(`已导入行情：${res.filename} · 代码 ${res.codes.join(', ')} · ${res.rows} 行 · ${res.start} → ${res.end}`, 'ok');
      setDataSource('csv');
      await reloadCatalog();
    } catch (e: any) { say('行情导入失败：' + (e?.message || e), 'err'); }
    finally { setCsvBusy(false); }
  };

  const pickMarketTauri = async () => {
    try {
      const f = await bridge.pickMarketFile();
      if (f) await importCsvByToken(f.token);
    } catch (e: any) { say('读取行情文件失败：' + (e?.message || e), 'err'); }
  };

  const onCsvFile = async (file: File | null | undefined) => {
    if (!file) return;
    setCsvBusy(true);
    try {
      const res = await bridge.importMarketFile(file, csvCode.trim() || undefined);
      say(`已导入行情：${res.filename} · 代码 ${res.codes.join(', ')} · ${res.rows} 行 · ${res.start} → ${res.end}`, 'ok');
      setDataSource('csv');
      await reloadCatalog();
    } catch (e: any) { say('行情导入失败：' + (e?.message || e), 'err'); }
    finally { setCsvBusy(false); if (csvInputRef.current) csvInputRef.current.value = ''; }
  };

  const downloadTemplate = async () => {
    try {
      if (IS_TAURI) {
        const res = await bridge.saveTemplate();
        if (res.saved) say(`已导出 Strategy SDK v1 示例策略模板 ${res.filename || 'etf_quant_sdk_v1_template.py'}（原生另存为，UTF-8）`, 'ok');
        else say('已取消保存策略模板。', 'info');
        return;
      }
      const text = await desktopApi.template();
      downloadText('etf_quant_sdk_v1_template.py', text, 'text/x-python;charset=utf-8');
      say('已下载 Strategy SDK v1 示例策略模板 etf_quant_sdk_v1_template.py（可直接拖入运行）', 'ok');
    } catch (e: any) { say('下载模板失败：' + (e?.message || e), 'err'); }
  };

  const exportCsv = async () => {
    const b = s.bundle; if (!b) { say('当前没有可导出的运行', 'err'); return; }
    if (IS_TAURI) {
      try {
        const res = await bridge.exportCsv(b.summary.run.run_id);
        if (res.saved) say(`已导出交易流水 CSV（${res.rows ?? b.orders.length} 行，UTF-8，防公式注入已启用）：${res.filename || ''}`, 'ok');
        else say('已取消导出交易流水 CSV。', 'info');
      } catch (e: any) { say('导出失败：' + (e?.message || e), 'err'); }
      return;
    }
    const cols = ['seq', 'sig_date', 'exec_date', 'code', 'name', 'side', 'action', 'kind', 'shares', 'filled', 'reason_label', 'open_px', 'exec_px', 'notional', 'comm', 'slip_cost', 'pre_shares', 'post_shares'];
    const lines = [cols.join(',')];
    for (const o of b.orders) lines.push(cols.map((k) => safeCsvCell((o as any)[k] ?? '')).join(','));
    downloadText(`etf_quant_trades_${b.summary.run.run_id}.csv`, lines.join('\n') + '\n', 'text/csv;charset=utf-8');
    say(`已导出交易流水 CSV（${b.orders.length} 行，防公式注入已启用）`, 'ok');
  };

  const presets = catalog?.presets?.length ? catalog.presets : FALLBACK_PRESETS;
  const st = catalog?.data_status;
  const running = !!job && ['queued', 'running'].includes(job.status);
  const pct = job?.progress?.pct ?? 0;
  const publicInfo = st?.public;
  const csvInfo = st?.csv;
  // R12：公开缓存按「当前所选预设标的池」计算覆盖度（优先取 data_status 后端统计，缺失时按预设 universe 与 public.items 实时计算）
  const curPresetUni: string[] = ((presets.find((p: any) => p.id === preset)?.universe || []) as string[]);
  const pubCov = (() => {
    if (dataSource !== 'public') return null;
    const sc = publicInfo?.presets?.[preset];
    if (sc && typeof sc.total === 'number') {
      const miss: string[] = Array.isArray(sc.missing) ? sc.missing : [];
      return { covered: Number(sc.covered) || 0, total: Number(sc.total) || 0, missing: miss, latest: sc.latest || publicInfo?.latest || null };
    }
    if (!curPresetUni.length) return null;
    const coveredCodes = new Set(((publicInfo?.items || []) as any[]).filter((it) => (it.em_rows || 0) > 0 || (it.sina_rows || 0) > 0).map((it) => String(it.code)));
    const miss = curPresetUni.filter((c) => !coveredCodes.has(c));
    return { covered: curPresetUni.length - miss.length, total: curPresetUni.length, missing: miss, latest: publicInfo?.latest || null };
  })();

  return (
    <div className="panel desk-run" data-testid="desktop-run-panel">
      <div className="desk-run-head">
        <h2>新建回测 / 策略运行台</h2>
        <span className="tag gold">本机独立引擎 · 桌面统一口径</span>
        <span className="tiny">内置 {presets.length} 套预置策略一键回测 · 可信 .py 脚本（确认后独立 worker 运行）· 公开行情缓存 / CSV 导入</span>
        <span className="sp" />
        <button className="ghost tiny" onClick={() => setOpen((v) => !v)} data-testid="desktop-run-toggle" aria-expanded={open}>{open ? '收起 ▴' : '展开 ▾'}</button>
      </div>
      {open && (
        <div className="desk-run-body">
          <ExtraPanel catalog={catalog} dataSource={dataSource} params={params()} validateParams={validateParams} beginJob={beginJob} say={say} reloadCatalog={reloadCatalog} busy={busy} />
          <div className="desk-row">
            <span className="lbl">内置预设</span>
            <div className="seg" data-testid="desktop-preset-seg">
              {presets.map((p: any) => (
                <button key={p.id} className={preset === p.id ? 'on' : ''} onClick={() => setPreset(p.id)} data-testid={`desktop-preset-${p.id}`} title={p.desc || p.name}>{p.name.replace(' · ', ' ')} <span className="tiny">{p.version}</span></button>
              ))}
            </div>
            <span className="tiny">{presets.find((p: any) => p.id === preset)?.desc || ''}</span>
          </div>

          <div className="desk-row">
            <span className="lbl">本金</span>
            <input type="number" value={capital} min={10000} step={10000} onChange={(e) => setCapital(e.target.value)} data-testid="desktop-capital" style={{ width: 110 }} aria-label="本金（元）" />
            <span className="lbl">区间</span>
            <input type="date" value={start} onChange={(e) => setStart(e.target.value)} data-testid="desktop-start" aria-label="开始日期" />
            <span className="tiny">→</span>
            <input type="date" value={end} onChange={(e) => setEnd(e.target.value)} data-testid="desktop-end" aria-label="结束日期" />
            <span className="lbl">滑点</span>
            <select value={slippageBp} onChange={(e) => setSlippageBp(Number(e.target.value))} data-testid="desktop-slippage" aria-label="单边滑点">
              <option value={10}>10bp（默认）</option>
              <option value={20}>20bp</option>
            </select>
            <span className="tag dim">佣金 ¥0.30/笔（固定）</span>
          </div>

          <div className="desk-row">
            <span className="lbl">行情来源</span>
            <select value={dataSource} onChange={(e) => setDataSource(e.target.value as any)} data-testid="desktop-data-source" aria-label="行情来源">
              <option value="synthetic">内置合成离线示例行情（断网可用，非真实）</option>
              <option value="public">公开缓存行情（东方财富/新浪，需先更新）</option>
              <option value="csv">离线导入 CSV / Parquet 行情</option>
            </select>
            {dataSource === 'public' && pubCov && (
              <span
                className={cls('tag', 'desk-cov', pubCov.missing.length === 0 ? 'ok' : 'warn')}
                data-testid="desktop-public-coverage"
                data-preset={preset}
                data-covered={pubCov.covered}
                data-total={pubCov.total}
                data-missing={pubCov.missing.length}
                data-complete={pubCov.missing.length === 0 ? '1' : '0'}
                title={pubCov.missing.length === 0
                  ? `当前预设 ${preset} 标的池 ${pubCov.total} 只全部已缓存（公开行情）`
                  : `当前预设 ${preset} 还缺 ${pubCov.missing.length} 只：${pubCov.missing.join('、')}；缺只时公开行情回测会被拦截，请点击「一键更新公开行情」补齐`}
              >
                {pubCov.missing.length === 0
                  ? `${pubCov.total}/${pubCov.total} 只已齐 · 最新 ${pubCov.latest || publicInfo?.latest || '—'}`
                  : `当前预设已覆盖 ${pubCov.covered}/${pubCov.total} 只（缺 ${pubCov.missing.length} 只，请先一键更新）`}
              </span>
            )}
            <span className="tiny" data-testid="desktop-data-status" style={{ whiteSpace: 'normal' }}>
              {dataSource === 'synthetic' && st?.synthetic && <>合成示例：{st.synthetic.codes} 只 · {st.synthetic.rows} 行 · {st.synthetic.start} → {st.synthetic.end}</>}
              {dataSource === 'public' && (publicInfo?.available
                ? <>公开缓存：{publicInfo.codes} 只 · 最新 {publicInfo.latest || '—'} · 双源一致 {publicInfo.dual_consistent} / 单源待验 {publicInfo.single_source} / 冲突隔离 {publicInfo.conflict}</>
                : '尚无公开缓存：点击「一键更新公开行情」拉取所选预设标的池（或改用合成行情/CSV）')}
              {dataSource === 'csv' && (csvInfo?.available
                ? <>已导入：{csvInfo.codes.join(', ')} · {csvInfo.rows} 行 · {csvInfo.start} → {csvInfo.end}</>
                : '尚未导入 CSV/Parquet：点击右侧选择文件（可填 6 位代码，文件也可含 code/代码 列）')}
            </span>
            <span className="sp" />
            <button onClick={() => void updatePublic()} disabled={updating} data-testid="desktop-data-update" title="拉取所选预设标的池的公开 ETF 日线（东方财富主源 + 新浪备源，增量更新最近 10 个交易日；冲突日隔离）">{updating ? '更新中…' : '一键更新公开行情'}</button>
          </div>

          <div className="desk-row">
            <span className="lbl">离线行情</span>
            <input value={csvCode} onChange={(e) => setCsvCode(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))} placeholder="代码（可空）" data-testid="desktop-csv-code" style={{ width: 90 }} aria-label="CSV 代码" />
            {IS_TAURI ? (
              <button onClick={() => void pickMarketTauri()} disabled={csvBusy} data-testid="desktop-csv-pick" title="原生文件选择对话框（CSV / Parquet）">选择 CSV / Parquet 文件</button>
            ) : (
              <input ref={csvInputRef} type="file" accept=".csv,.parquet" onChange={(e) => void onCsvFile(e.target.files?.[0])} data-testid="desktop-csv-input" disabled={csvBusy} aria-label="导入 CSV 或 Parquet 行情" />
            )}
            {csvBusy && <span className="tiny">导入中…</span>}
            <span className="tiny">支持列：date/日期、open、high、low、close、volume、amount、code（可省，需填代码）</span>
          </div>

          <div className="desk-row">
            <span className="lbl">外部脚本</span>
            <div
              className={cls('desk-drop', dragOver && 'over')}
              data-testid="desktop-script-drop"
              onDragOver={(e) => { if (IS_TAURI) return; e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => { if (IS_TAURI) return; e.preventDefault(); setDragOver(false); void onScriptFile(e.dataTransfer.files?.[0]); }}
              onClick={() => { if (IS_TAURI) void pickScriptTauri(); else scriptInputRef.current?.click(); }}
              role="button" tabIndex={0}
              title="拖入或点击选择 .py 策略文件（读取字节并计算 SHA-256，确认前不导入不执行）"
            >
              拖入 .py 策略文件到此，或点击选择（读取字节并计算 SHA-256；确认前不导入、不执行）
              {!IS_TAURI && (
                <input ref={scriptInputRef} type="file" accept=".py" style={{ display: 'none' }} data-testid="desktop-script-input" onChange={(e) => { void onScriptFile(e.target.files?.[0]); e.currentTarget.value = ''; }} />
              )}
            </div>
            <button className="ghost" onClick={() => void downloadTemplate()} data-testid="desktop-template-download" title="下载 Strategy SDK v1 示例策略模板（.py）">下载 .py 模板</button>
          </div>

          <div className="desk-row" style={{ marginTop: 2 }}>
            <button className="primary" onClick={runPreset} disabled={busy || updating} data-testid="desktop-run-btn" title="以当前预设与参数运行回测（独立 Python worker）">{busy ? '运行中…' : `运行回测（${preset} · 预设）`}</button>
            {running && job && <button className="ghost" onClick={() => void cancelJob()} data-testid="desktop-cancel-btn" title="取消任务并终止子进程树，不提交任何结果">取消任务</button>}
            <button className="ghost" onClick={exportCsv} disabled={!s.bundle} data-testid="desktop-export-csv" title="导出当前运行的交易流水 CSV（防公式注入）">导出交易流水 CSV</button>
            <span className="tiny">预设结果标注“桌面统一口径”；外部脚本结果标注“用户脚本，未独立验证”。</span>
          </div>

          {job && (
            <div className="desk-progress" data-testid="desktop-progress" data-status={job.status}>
              <div className="desk-progress-track"><div className="desk-progress-bar" data-testid="desktop-progress-bar" style={{ width: `${Math.max(0, Math.min(100, pct * 100))}%` }} /></div>
              <div className="tiny mono" data-testid="desktop-progress-text">
                {job.strategy_name} · 状态 {job.status} · {job.progress?.day || 0}/{job.progress?.total || 0} 日 {job.progress?.date || ''} · {Math.round(pct * 100)}%（{job.job_id}）
              </div>
            </div>
          )}

          {msg && (
            <div className={cls('desk-msg', msgKind === 'ok' ? 'ok' : msgKind === 'err' ? 'err' : 'info')} data-testid="desktop-run-msg" role="status">{msg}</div>
          )}

          <div className="desk-history" data-testid="desktop-history">
            <div className="row wrap" style={{ marginBottom: 4 }}>
              <b style={{ fontSize: 12.5 }}>历史运行（{history.length}）</b>
              <span className="tiny">点击切换当前 run_id；重启服务后仍可复查（结果已原子写入本地缓存）</span>
              <span className="sp" />
              <button className="ghost tiny" onClick={() => void reloadCatalog()} data-testid="desktop-history-refresh">刷新列表</button>
            </div>
            {history.length === 0 && <div className="tiny" data-testid="desktop-history-empty">尚无本机运行记录：选择上方预设点击「运行回测」即可生成第一条。</div>}
            <div className="desk-history-list">
              {history.map((r) => (
                <button key={r.run_id} className={cls('desk-hist-item', s.runId === r.run_id && 'on')} onClick={() => { void refreshDataset(r.run_id); say(`已切换到历史运行 ${r.run_id}`, 'ok'); }} data-testid={`desktop-history-${r.run_id}`} title={`点击切换为当前运行：${r.run_id}`}>
                  <span className="desk-hist-main"><b>{r.strategy_name}</b> <span className="tag dim">{r.version}</span> <span className={cls('tag', r.kind === 'preset' ? 'gold' : 'warn')}>{r.kind === 'preset' ? '预设 · 桌面统一口径' : (r.kind_label || '用户脚本 · 未独立验证')}</span></span>
                  <span className="tiny">{r.run_id} · {r.data_source} · {fmtTime(r.created_at)} · 期末 {fmtMoney(r.final_equity)} · 年化 {fmtPct(r.cagr)} · 回撤 {fmtPct(r.mdd, 2, false)} · 成交 {r.n_filled ?? '—'} 笔</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {pending && (
        <div className="doc-overlay" data-testid="desktop-script-confirm" role="dialog" aria-modal="true" aria-label="确认运行外部 Python 策略" onClick={(e) => { if (e.target === e.currentTarget && !confirmBusy) cancelConfirm(); }}>
          <div className="doc-card desk-confirm-card">
            <div className="doc-head">
              <div className="doc-head-title">确认运行外部 Python 策略<span className="tiny">（每次运行需单独确认；文件内容变化需重新确认）</span></div>
              <button className="ghost doc-close" onClick={cancelConfirm} disabled={confirmBusy} aria-label="关闭确认弹窗">✕</button>
            </div>
            <div className="doc-scroll" style={{ padding: '12px 16px 16px' }}>
              <div className="desk-confirm-meta">
                <div><span className="mut">文件名</span><b data-testid="desktop-script-name">{pending.name}</b></div>
                <div><span className="mut">大小</span><b data-testid="desktop-script-size">{fmtBytes(pending.size)}（{pending.size} 字节）</b></div>
                <div style={{ gridColumn: '1 / -1' }}><span className="mut">SHA-256</span><code className="mono" data-testid="desktop-confirm-sha" style={{ wordBreak: 'break-all' }}>{pending.sha}</code></div>
              </div>
              <div className="alert-strip warn" style={{ marginTop: 10, whiteSpace: 'normal', lineHeight: 1.75 }} data-testid="desktop-confirm-text">{CONFIRM_TEXT}</div>
              {confirmErr && <div className="desk-msg err" style={{ marginTop: 8 }} data-testid="desktop-confirm-err">{confirmErr}</div>}
              <div className="row" style={{ marginTop: 12, justifyContent: 'flex-end', gap: 8 }}>
                <button onClick={cancelConfirm} disabled={confirmBusy} data-testid="desktop-confirm-cancel" autoFocus>取消（默认）</button>
                <button className="primary" onClick={() => void trustAndRun()} disabled={confirmBusy} data-testid="desktop-confirm-run" style={{ background: '#b4423f', borderColor: '#b4423f', color: '#fff' }}>{confirmBusy ? '正在暂存并运行…' : '我信任该文件并运行一次'}</button>
              </div>
              <div className="tiny" style={{ marginTop: 8 }}>{IS_TAURI
                ? '点击「我信任该文件并运行一次」后才会把文件内容送入本机引擎暂存区（仅存字节、不执行），并在独立 Python worker 子进程中运行一次；桌面引擎不监听任何本机端口。'
                : '点击「我信任该文件并运行一次」后才会把文件字节上传到本机服务暂存区，并在独立 Python 子进程 worker 中执行一次；服务端只监听 127.0.0.1。'}</div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
