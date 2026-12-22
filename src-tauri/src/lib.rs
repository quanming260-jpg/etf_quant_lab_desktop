// ETF Quant Lab 桌面版 Tauri 2 壳（Rust 窄命令层）。
// 进程链路：WebView →（本文件枚举窄命令）→ 固定 Python Sidecar（NDJSON over stdio，不监听端口）→ 独立 worker。
// 安全边界：前端永远不接触本机路径、shell、命令行或 URL；所有文件读写均经原生对话框 + 不透明文件令牌 + SHA-256 复核。
mod sidecar;
mod tokens;
mod window_state;

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use sidecar::{CmdError, EventSink, SidecarManager};
use tokens::{is_valid_token, sha256_hex, FileEntry, FileKind, TokenStore};
use window_state::{MonitorRect, WindowState};

const MAX_SCRIPT_BYTES: u64 = 256 * 1024;
const MAX_MARKET_FILE_BYTES: u64 = 20 * 1024 * 1024;
const MAX_CODES: usize = 60;
const PRESETS: [&str; 1] = ["DEMO_MA"];
const DATA_SOURCES: [&str; 3] = ["synthetic", "public", "csv"];

pub struct AppState {
    sidecar: Arc<SidecarManager>,
    tokens: Arc<Mutex<TokenStore>>,
    active_jobs: Arc<Mutex<HashSet<String>>>,
    closing: Arc<AtomicBool>,
    close_in_progress: Arc<AtomicBool>,
}

type CmdResult<T> = Result<T, CmdError>;

fn bad(msg: &str) -> CmdError {
    CmdError::new("bad_request", msg)
}

async fn blocking<F, T>(f: F) -> CmdResult<T>
where
    F: FnOnce() -> CmdResult<T> + Send + 'static,
    T: Send + 'static,
{
    match tauri::async_runtime::spawn_blocking(f).await {
        Ok(r) => r,
        Err(e) => Err(CmdError::new("internal", format!("后台任务执行失败：{e}"))),
    }
}

// ---------------- 参数校验（白名单/枚举，拒绝任意值） ----------------
fn validate_run_id(s: &str) -> CmdResult<()> {
    if (4..=80).contains(&s.len()) && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')) {
        Ok(())
    } else {
        Err(bad("run_id 格式非法"))
    }
}

fn validate_job_id(s: &str) -> CmdResult<()> {
    if (4..=80).contains(&s.len()) && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')) {
        Ok(())
    } else {
        Err(bad("job_id 格式非法"))
    }
}

fn validate_code(s: &str) -> CmdResult<()> {
    if s.len() == 6 && s.chars().all(|c| c.is_ascii_digit()) {
        Ok(())
    } else {
        Err(bad("证券代码必须为 6 位数字"))
    }
}

fn validate_preset(s: &str) -> CmdResult<()> {
    if PRESETS.contains(&s) {
        Ok(())
    } else {
        Err(bad("未知预设策略"))
    }
}

fn validate_data_source(s: &str) -> CmdResult<()> {
    if DATA_SOURCES.contains(&s) {
        Ok(())
    } else {
        Err(bad("未知行情来源"))
    }
}

fn is_iso_date(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    if !b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit()) {
        return false;
    }
    let m = (b[5] - b'0') * 10 + (b[6] - b'0');
    let d = (b[8] - b'0') * 10 + (b[9] - b'0');
    (1..=12).contains(&m) && (1..=31).contains(&d)
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
struct RunParamsIn {
    capital: Option<f64>,
    start: Option<String>,
    end: Option<String>,
    slippage_bp: Option<f64>,
    commission: Option<f64>,
}

fn normalize_params(p: RunParamsIn) -> CmdResult<Value> {
    let capital = p.capital.ok_or_else(|| bad("缺少本金 capital"))?;
    if !capital.is_finite() || !(10000.0..=100_000_000.0).contains(&capital) {
        return Err(bad("本金需在 10,000 ~ 100,000,000 元之间"));
    }
    let start = p.start.unwrap_or_default();
    if !is_iso_date(&start) {
        return Err(bad("开始日期格式应为 YYYY-MM-DD"));
    }
    let end_raw = p.end.unwrap_or_default();
    let end = end_raw.trim().to_string();
    let end_opt = if end.is_empty() {
        None
    } else {
        if !is_iso_date(&end) {
            return Err(bad("结束日期格式应为 YYYY-MM-DD"));
        }
        if start > end {
            return Err(bad("开始日期不能晚于结束日期"));
        }
        Some(end)
    };
    let slip = p.slippage_bp.unwrap_or(10.0);
    if !slip.is_finite() || !((slip - 10.0).abs() < 1e-9 || (slip - 20.0).abs() < 1e-9) {
        return Err(bad("滑点仅支持 10bp 或 20bp"));
    }
    let commission = p.commission.unwrap_or(0.30);
    if !commission.is_finite() || (commission - 0.30).abs() > 1e-9 {
        return Err(bad("佣金固定为 0.30 元/笔"));
    }
    let mut obj = Map::new();
    let cap_val = if capital.fract() == 0.0 { json!(capital as i64) } else { json!(capital) };
    obj.insert("capital".into(), cap_val);
    obj.insert("start".into(), json!(start));
    if let Some(e) = end_opt {
        obj.insert("end".into(), json!(e));
    }
    let slip_val = if slip.fract() == 0.0 { json!(slip as i64) } else { json!(slip) };
    obj.insert("slippage_bp".into(), slip_val);
    obj.insert("commission".into(), json!(0.30));
    Ok(Value::Object(obj))
}

// ---------------- 文件读取/令牌 ----------------
fn file_name_of(path: &Path) -> String {
    path.file_name().and_then(|s| s.to_str()).filter(|s| !s.is_empty()).unwrap_or("file").to_string()
}

fn read_limited(path: &Path, max: u64) -> CmdResult<(Vec<u8>, String)> {
    let meta = std::fs::metadata(path).map_err(|e| CmdError::new("io_error", format!("无法读取文件信息：{e}")))?;
    if !meta.is_file() {
        return Err(bad("仅支持单个文件"));
    }
    if meta.len() == 0 {
        return Err(bad("文件为空"));
    }
    if meta.len() > max {
        return Err(CmdError::new("too_large", format!("文件超过大小上限（{} KB）", max / 1024)));
    }
    let bytes = std::fs::read(path).map_err(|e| CmdError::new("io_error", format!("读取文件失败：{e}")))?;
    if bytes.len() as u64 > max {
        return Err(CmdError::new("too_large", format!("文件超过大小上限（{} KB）", max / 1024)));
    }
    let sha = sha256_hex(&bytes);
    Ok((bytes, sha))
}

/// 重新读取文件并复核 SHA-256：选择后文件内容发生变化时返回 hash_mismatch（需重新选择并确认）。
fn read_and_verify(path: &Path, expected_sha: &str, max: u64, changed_msg: &str) -> CmdResult<(Vec<u8>, String)> {
    let (bytes, sha) = read_limited(path, max)?;
    if sha != expected_sha {
        return Err(CmdError::new("hash_mismatch", changed_msg));
    }
    Ok((bytes, sha))
}

fn insert_token(tokens: &Arc<Mutex<TokenStore>>, entry: FileEntry) -> CmdResult<String> {
    let mut g = tokens.lock().map_err(|_| CmdError::new("internal", "令牌仓库不可用"))?;
    Ok(g.insert(entry))
}

fn register_script_path(path: &Path, tokens: &Arc<Mutex<TokenStore>>) -> CmdResult<Value> {
    let filename = file_name_of(path);
    if !filename.to_ascii_lowercase().ends_with(".py") {
        return Err(bad("仅支持 .py 策略文件（单文件 UTF-8）"));
    }
    let (bytes, sha) = read_limited(path, MAX_SCRIPT_BYTES)?;
    let size = bytes.len() as u64;
    let token = insert_token(
        tokens,
        FileEntry { path: path.to_path_buf(), filename: filename.clone(), size, sha256: sha.clone(), kind: FileKind::Script },
    )?;
    Ok(json!({ "token": token, "filename": filename, "size": size, "sha256": sha }))
}

fn ensure_ext(mut path: PathBuf, ext: &str) -> PathBuf {
    let ok = path.extension().and_then(|s| s.to_str()).map(|s| s.eq_ignore_ascii_case(ext)).unwrap_or(false);
    if !ok {
        let mut s = path.into_os_string();
        s.push(".");
        s.push(ext);
        path = PathBuf::from(s);
    }
    path
}

fn write_output(path: &Path, bytes: &[u8]) -> CmdResult<()> {
    std::fs::write(path, bytes).map_err(|e| CmdError::new("save_failed", format!("写入文件失败：{e}")))
}

// ---------------- 枚举式窄命令 ----------------
#[tauri::command]
async fn desktop_boot(state: State<'_, AppState>) -> CmdResult<Value> {
    let sc = state.sidecar.clone();
    blocking(move || sc.request("meta", json!({}), Duration::from_secs(180))).await
}

#[tauri::command]
async fn desktop_catalog(state: State<'_, AppState>) -> CmdResult<Value> {
    let sc = state.sidecar.clone();
    blocking(move || sc.request("catalog", json!({}), Duration::from_secs(180))).await
}

#[tauri::command]
async fn desktop_get_run(state: State<'_, AppState>, run_id: String) -> CmdResult<Value> {
    validate_run_id(&run_id)?;
    let sc = state.sidecar.clone();
    blocking(move || sc.request("get_run", json!({ "run_id": run_id }), Duration::from_secs(120))).await
}

#[tauri::command]
async fn desktop_get_bars(state: State<'_, AppState>, code: String, run_id: Option<String>) -> CmdResult<Value> {
    validate_code(&code)?;
    if let Some(rid) = run_id.as_deref() {
        validate_run_id(rid)?;
    }
    let sc = state.sidecar.clone();
    blocking(move || sc.request("get_bars", json!({ "code": code, "run_id": run_id }), Duration::from_secs(120))).await
}

#[tauri::command]
async fn desktop_job_status(state: State<'_, AppState>, job_id: String) -> CmdResult<Value> {
    validate_job_id(&job_id)?;
    let sc = state.sidecar.clone();
    blocking(move || sc.request("job_status", json!({ "job_id": job_id }), Duration::from_secs(30))).await
}

#[tauri::command]
async fn desktop_cancel_job(state: State<'_, AppState>, job_id: String) -> CmdResult<Value> {
    validate_job_id(&job_id)?;
    let sc = state.sidecar.clone();
    let st = blocking(move || sc.request("cancel_run", json!({ "job_id": job_id }), Duration::from_secs(30))).await?;
    state.sidecar.note_job(&st);
    Ok(st)
}

#[tauri::command]
async fn desktop_market_refresh(state: State<'_, AppState>, preset_id: Option<String>, codes: Option<Vec<String>>) -> CmdResult<Value> {
    if let Some(p) = preset_id.as_deref() {
        validate_preset(p)?;
    }
    if let Some(list) = codes.as_ref() {
        if list.is_empty() || list.len() > MAX_CODES {
            return Err(bad("codes 数量必须在 1~60 之间"));
        }
        for c in list {
            validate_code(c)?;
        }
    }
    if preset_id.is_none() && codes.is_none() {
        return Err(bad("必须提供 preset_id 或 codes"));
    }
    let sc = state.sidecar.clone();
    blocking(move || sc.request("market_refresh", json!({ "preset_id": preset_id, "codes": codes }), Duration::from_secs(300))).await
}

#[tauri::command]
async fn desktop_pick_market_file(app: AppHandle, state: State<'_, AppState>) -> CmdResult<Option<Value>> {
    let tokens = state.tokens.clone();
    blocking(move || {
        let fp = app.dialog().file().add_filter("ETF 日线行情（CSV / Parquet）", &["csv", "parquet"]).blocking_pick_file();
        let Some(fp) = fp else { return Ok(None) };
        let path = fp.into_path().map_err(|_| bad("仅支持本机文件路径"))?;
        let filename = file_name_of(&path);
        let lower = filename.to_ascii_lowercase();
        if !(lower.ends_with(".csv") || lower.ends_with(".parquet")) {
            return Err(bad("仅支持 .csv 或 .parquet 行情文件"));
        }
        let (bytes, sha) = read_limited(&path, MAX_MARKET_FILE_BYTES)?;
        let size = bytes.len() as u64;
        let entry = FileEntry { path, filename: filename.clone(), size, sha256: sha, kind: FileKind::Market };
        let token = insert_token(&tokens, entry)?;
        Ok(Some(json!({ "token": token, "filename": filename, "size": size })))
    })
    .await
}

#[tauri::command]
async fn desktop_import_market_file(state: State<'_, AppState>, token: String, code: Option<String>) -> CmdResult<Value> {
    if let Some(c) = code.as_deref() {
        validate_code(c)?;
    }
    if !is_valid_token(&token) {
        return Err(CmdError::new("invalid_token", "行情文件令牌无效，请重新选择文件"));
    }
    let entry = {
        let g = state.tokens.lock().map_err(|_| CmdError::new("internal", "令牌仓库不可用"))?;
        g.get(&token)
    }
    .ok_or_else(|| CmdError::new("invalid_token", "行情文件令牌已失效，请重新选择文件"))?;
    if entry.kind != FileKind::Market {
        return Err(bad("令牌类型不匹配"));
    }
    let sc = state.sidecar.clone();
    blocking(move || {
        let (bytes, _sha) = read_and_verify(&entry.path, &entry.sha256, MAX_MARKET_FILE_BYTES, "文件内容已变化（哈希不一致），请重新选择行情文件")?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        sc.request("market_import", json!({ "content_b64": b64, "filename": entry.filename, "code": code }), Duration::from_secs(120))
    })
    .await
}

#[tauri::command]
async fn desktop_pick_script_file(app: AppHandle, state: State<'_, AppState>) -> CmdResult<Option<Value>> {
    let tokens = state.tokens.clone();
    blocking(move || {
        let fp = app.dialog().file().add_filter("Python 策略文件", &["py"]).blocking_pick_file();
        let Some(fp) = fp else { return Ok(None) };
        let path = fp.into_path().map_err(|_| bad("仅支持本机文件路径"))?;
        register_script_path(&path, &tokens).map(Some)
    })
    .await
}

#[tauri::command]
async fn desktop_start_script_run(
    state: State<'_, AppState>,
    token: String,
    data_source: String,
    params: RunParamsIn,
) -> CmdResult<Value> {
    validate_data_source(&data_source)?;
    let params_json = normalize_params(params)?;
    if !is_valid_token(&token) {
        return Err(CmdError::new("invalid_token", "策略文件令牌无效，请重新选择文件"));
    }
    let entry = {
        let g = state.tokens.lock().map_err(|_| CmdError::new("internal", "令牌仓库不可用"))?;
        g.get(&token)
    }
    .ok_or_else(|| CmdError::new("invalid_token", "策略文件令牌已失效，请重新选择文件"))?;
    if entry.kind != FileKind::Script {
        return Err(bad("令牌类型不匹配"));
    }
    let sc = state.sidecar.clone();
    let job = blocking(move || {
        // 运行前重读文件并复核 SHA-256：选择后内容变化则拒绝并要求重新确认
        let (bytes, sha) = read_and_verify(&entry.path, &entry.sha256, MAX_SCRIPT_BYTES, "文件内容已变化（哈希不一致），请重新选择策略文件并重新确认")?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        let staged = sc.request("stage_script", json!({ "content_b64": b64, "filename": entry.filename }), Duration::from_secs(60))?;
        let staged_sha = staged.get("sha256").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if staged_sha != sha {
            return Err(CmdError::new("hash_mismatch", "引擎复核 SHA-256 不一致，已中止执行"));
        }
        let staged_name = staged
            .get("filename")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(entry.filename.as_str())
            .to_string();
        sc.request(
            "start_run",
            json!({
                "kind": "script",
                "script_sha256": staged_sha,
                "client_sha256": sha,
                "script_filename": staged_name,
                "confirmed": true,
                "data_source": data_source,
                "params": params_json,
            }),
            Duration::from_secs(60),
        )
    })
    .await?;
    state.sidecar.note_job(&job);
    Ok(job)
}

#[tauri::command]
async fn desktop_start_preset_run(
    state: State<'_, AppState>,
    preset_id: String,
    data_source: String,
    params: RunParamsIn,
) -> CmdResult<Value> {
    validate_preset(&preset_id)?;
    validate_data_source(&data_source)?;
    let params_json = normalize_params(params)?;
    let sc = state.sidecar.clone();
    let job = blocking(move || {
        sc.request(
            "start_run",
            json!({
                "kind": "preset",
                "strategy_id": preset_id,
                "data_source": data_source,
                "params": params_json,
            }),
            Duration::from_secs(60),
        )
    })
    .await?;
    state.sidecar.note_job(&job);
    Ok(job)
}

async fn pick_save_path(app: &AppHandle, default_name: String, filter_name: &'static str, exts: &'static [&'static str]) -> CmdResult<Option<PathBuf>> {
    let app2 = app.clone();
    blocking(move || {
        let fp = app2.dialog().file().add_filter(filter_name, exts).set_file_name(default_name).blocking_save_file();
        match fp {
            None => Ok(None),
            Some(fp) => fp.into_path().map(Some).map_err(|_| bad("保存位置无效")),
        }
    })
    .await
}

#[tauri::command]
async fn desktop_export_csv(app: AppHandle, state: State<'_, AppState>, run_id: String) -> CmdResult<Value> {
    validate_run_id(&run_id)?;
    let sc = state.sidecar.clone();
    let res = blocking(move || sc.request("export_csv", json!({ "run_id": run_id }), Duration::from_secs(60))).await?;
    let filename = res.get("filename").and_then(|v| v.as_str()).unwrap_or("etf_quant_trades.csv").to_string();
    let content = res.get("content").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let rows = res.get("rows").and_then(|v| v.as_u64()).unwrap_or(0);
    let default_name = file_name_of(Path::new(&filename));
    let Some(chosen) = pick_save_path(&app, default_name, "CSV 交易流水", &["csv"]).await? else {
        return Ok(json!({ "saved": false, "cancelled": true }));
    };
    let final_path = ensure_ext(chosen, "csv");
    let out_name = file_name_of(&final_path);
    blocking(move || {
        // 与浏览器导出一致：UTF-8 BOM + 防公式注入内容（Sidecar 已按 = + - @ 前缀转义）
        let out = format!("\u{feff}{content}");
        write_output(&final_path, out.as_bytes())?;
        Ok(json!({ "saved": true, "filename": out_name, "rows": rows }))
    })
    .await
}

#[tauri::command]
async fn desktop_export_template(app: AppHandle, state: State<'_, AppState>) -> CmdResult<Value> {
    let sc = state.sidecar.clone();
    let res = blocking(move || sc.request("export_template", json!({}), Duration::from_secs(30))).await?;
    let filename = res.get("filename").and_then(|v| v.as_str()).unwrap_or("etf_quant_sdk_v1_template.py").to_string();
    let content = res.get("content").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let default_name = file_name_of(Path::new(&filename));
    let Some(chosen) = pick_save_path(&app, default_name, "Python 策略模板", &["py"]).await? else {
        return Ok(json!({ "saved": false, "cancelled": true }));
    };
    let final_path = ensure_ext(chosen, "py");
    let out_name = file_name_of(&final_path);
    blocking(move || {
        write_output(&final_path, content.as_bytes())?;
        Ok(json!({ "saved": true, "filename": out_name }))
    })
    .await
}

// ---------------- 窗口状态与退出流程 ----------------
fn monitor_rect(m: &tauri::Monitor) -> MonitorRect {
    let s = m.scale_factor();
    let pos = m.position();
    let size = m.size();
    MonitorRect { x: pos.x as f64 / s, y: pos.y as f64 / s, w: size.width as f64 / s, h: size.height as f64 / s }
}

fn apply_window_state(win: &tauri::WebviewWindow, config_dir: &Path) {
    let saved = window_state::load(config_dir);
    let primary = win.primary_monitor().ok().flatten().map(|m| monitor_rect(&m));
    let monitors: Vec<MonitorRect> = win.available_monitors().ok().unwrap_or_default().iter().map(monitor_rect).collect();
    let primary = primary.unwrap_or(MonitorRect { x: 0.0, y: 0.0, w: 1440.0, h: 900.0 });
    let target = window_state::resolve(saved.as_ref(), &monitors, &primary);
    let _ = win.set_size(tauri::LogicalSize::new(target.width, target.height));
    let _ = win.set_position(tauri::LogicalPosition::new(target.x, target.y));
}

fn save_window_state(app: &AppHandle) {
    let Some(win) = app.get_webview_window("main") else { return };
    let Ok(scale) = win.scale_factor() else { return };
    let (Ok(size), Ok(pos)) = (win.inner_size(), win.outer_position()) else { return };
    let Ok(dir) = app.path().app_config_dir() else { return };
    let st = WindowState {
        width: size.width as f64 / scale,
        height: size.height as f64 / scale,
        x: pos.x as f64 / scale,
        y: pos.y as f64 / scale,
    };
    let _ = window_state::save(&dir, &st);
}

fn request_exit(app: AppHandle) {
    let state = app.state::<AppState>();
    if state.closing.load(Ordering::SeqCst) {
        return;
    }
    if state.close_in_progress.swap(true, Ordering::SeqCst) {
        return;
    }
    let sidecar = state.sidecar.clone();
    let active_jobs = state.active_jobs.clone();
    let closing = state.closing.clone();
    let close_in_progress = state.close_in_progress.clone();
    tauri::async_runtime::spawn(async move {
        let running: Vec<String> = active_jobs.lock().map(|g| g.iter().cloned().collect()).unwrap_or_default();
        if !running.is_empty() {
            let app_dlg = app.clone();
            let msg = format!(
                "有 {} 个回测任务正在运行。退出将立即终止 Sidecar 与 worker 进程树，未完成的结果不会保存。确定退出吗？",
                running.len()
            );
            let confirmed = tauri::async_runtime::spawn_blocking(move || {
                app_dlg
                    .dialog()
                    .message(msg)
                    .title("ETF Quant Lab")
                    .kind(MessageDialogKind::Warning)
                    .buttons(MessageDialogButtons::OkCancelCustom("退出并终止任务".into(), "取消".into()))
                    .blocking_show()
            })
            .await
            .unwrap_or(false);
            if !confirmed {
                close_in_progress.store(false, Ordering::SeqCst);
                return;
            }
        }
        save_window_state(&app);
        closing.store(true, Ordering::SeqCst);
        let _ = tauri::async_runtime::spawn_blocking(move || {
            sidecar.shutdown_process_tree();
        })
        .await;
        app.exit(0);
    });
}

fn resolve_sidecar_program() -> PathBuf {
    if let Ok(p) = std::env::var("EQL_SIDECAR_BIN") {
        let pb = PathBuf::from(p);
        if pb.is_file() {
            return pb;
        }
    }
    let exe_name = if cfg!(windows) { "etf-sidecar.exe" } else { "etf-sidecar" };
    let triple = if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") { Some("aarch64-apple-darwin") } else { Some("x86_64-apple-darwin") }
    } else {
        None
    };
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let mut cands: Vec<PathBuf> = vec![dir.join(exe_name)];
            if let Some(t) = triple {
                cands.push(dir.join(format!("{exe_name}-{t}")));
            }
            cands.push(dir.join("binaries").join(exe_name));
            cands.push(dir.join("../Resources").join(exe_name));
            for c in cands {
                if c.is_file() {
                    return c;
                }
            }
        }
    }
    PathBuf::from(exe_name)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init());
    let builder = builder.invoke_handler(tauri::generate_handler![
        desktop_boot,
        desktop_catalog,
        desktop_get_run,
        desktop_get_bars,
        desktop_job_status,
        desktop_cancel_job,
        desktop_market_refresh,
        desktop_pick_market_file,
        desktop_import_market_file,
        desktop_pick_script_file,
        desktop_start_script_run,
        desktop_start_preset_run,
        desktop_export_csv,
        desktop_export_template,
    ]);
    builder
        .setup(|app| {
            let handle = app.handle().clone();
            let data_root = handle.path().app_local_data_dir()?;
            std::fs::create_dir_all(&data_root)?;
            let config_dir = handle.path().app_config_dir()?;
            let _ = std::fs::create_dir_all(&config_dir);
            let active_jobs = Arc::new(Mutex::new(HashSet::new()));
            let app_sink = handle.clone();
            let sink: EventSink = Arc::new(move |event, payload| {
                let _ = app_sink.emit(event, payload);
            });
            let program = resolve_sidecar_program();
            let sidecar = SidecarManager::spawn(&program, &data_root, active_jobs.clone(), sink);
            app.manage(AppState {
                sidecar,
                tokens: Arc::new(Mutex::new(TokenStore::new())),
                active_jobs,
                closing: Arc::new(AtomicBool::new(false)),
                close_in_progress: Arc::new(AtomicBool::new(false)),
            });
            if let Some(win) = app.get_webview_window("main") {
                apply_window_state(&win, &config_dir);
            }
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                request_exit(window.app_handle().clone());
            }
            WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                let app = window.app_handle().clone();
                let tokens = app.state::<AppState>().tokens.clone();
                let first = paths.first().cloned();
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    let payload = match first {
                        Some(p) => match register_script_path(&p, &tokens) {
                            Ok(v) => {
                                let mut obj = Map::new();
                                obj.insert("ok".into(), json!(true));
                                if let Value::Object(m) = v {
                                    for (k, val) in m {
                                        obj.insert(k, val);
                                    }
                                }
                                Value::Object(obj)
                            }
                            Err(e) => json!({ "ok": false, "error": e.message, "code": e.code }),
                        },
                        None => json!({ "ok": false, "error": "未检测到拖入的文件" }),
                    };
                    let _ = app.emit("eql-script-dropped", payload);
                });
            }
            WindowEvent::Destroyed => {
                save_window_state(window.app_handle());
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("error while building ETF Quant Lab desktop application")
        .run(|app, event| match event {
            RunEvent::ExitRequested { api, .. } => {
                let state = app.state::<AppState>();
                if !state.closing.load(Ordering::SeqCst) {
                    api.prevent_exit();
                    request_exit(app.clone());
                }
            }
            RunEvent::Exit => {
                let state = app.state::<AppState>();
                state.sidecar.shutdown_process_tree();
            }
            _ => {}
        });
}

