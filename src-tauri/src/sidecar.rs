// 固定 Python Sidecar 引擎进程管理（Tauri 主进程侧）。
// - 仅通过 stdin/stdout UTF-8 NDJSON 协议（protocol=eql-ipc, version=1）通信；不监听任何本机端口。
// - 请求按自增 id 匹配响应；任务事件（event=job）通过 EventSink 转发给前端并维护运行中任务集合。
// - 退出时先发送 shutdown 并关闭 stdin，超时后按进程组/后代进程树强制终止，确保不留孤儿进程。
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const PROTOCOL: &str = "eql-ipc";
pub const IPC_VERSION: u64 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CmdError {
    pub code: String,
    pub message: String,
}

impl CmdError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_string(), message: message.into() }
    }
}

impl std::fmt::Display for CmdError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
impl std::error::Error for CmdError {}

pub type EventSink = Arc<dyn Fn(&str, Value) + Send + Sync>;

struct Shared {
    pending: Mutex<HashMap<u64, mpsc::Sender<Result<Value, CmdError>>>>,
    alive: AtomicBool,
    active_jobs: Arc<Mutex<HashSet<String>>>,
    sink: EventSink,
}

pub struct SidecarManager {
    shared: Arc<Shared>,
    child: Mutex<Option<Child>>,
    stdin: Mutex<Option<ChildStdin>>,
    next_id: AtomicU64,
    startup_error: Mutex<Option<String>>,
    shutdown_started: AtomicBool,
}

fn update_active_jobs(set: &Mutex<HashSet<String>>, job: &Value) {
    let Some(jid) = job.get("job_id").and_then(|x| x.as_str()) else { return };
    let status = job.get("status").and_then(|x| x.as_str()).unwrap_or("");
    let mut g = match set.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    if status == "queued" || status == "running" {
        g.insert(jid.to_string());
    } else if matches!(status, "completed" | "failed" | "cancelled") {
        g.remove(jid);
    }
}

impl SidecarManager {
    /// 启动 Sidecar 进程（程序路径由 Rust 固定解析，不接受前端输入）。
    pub fn spawn(program: &Path, data_dir: &Path, active_jobs: Arc<Mutex<HashSet<String>>>, sink: EventSink) -> Arc<Self> {
        let mut cmd = Command::new(program);
        cmd.arg("--data-dir").arg(data_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        match cmd.spawn() {
            Ok(mut child) => {
                let stdin = child.stdin.take();
                let stdout = child.stdout.take();
                let stderr = child.stderr.take();
                let shared = Arc::new(Shared {
                    pending: Mutex::new(HashMap::new()),
                    alive: AtomicBool::new(true),
                    active_jobs,
                    sink,
                });
                if let Some(out) = stdout {
                    let sh = shared.clone();
                    let _ = std::thread::Builder::new().name("eql-sidecar-stdout".into()).spawn(move || {
                        let reader = BufReader::new(out);
                        for line in reader.lines() {
                            let Ok(line) = line else { break };
                            let line = line.trim();
                            if line.is_empty() { continue; }
                            let Ok(v) = serde_json::from_str::<Value>(line) else { continue; };
                            let typ = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
                            if typ == "event" {
                                let ev = v.get("event").and_then(|x| x.as_str()).unwrap_or("").to_string();
                                let payload = v.get("payload").cloned().unwrap_or(Value::Null);
                                if ev == "job" {
                                    update_active_jobs(&sh.active_jobs, &payload);
                                }
                                (sh.sink)(&ev, payload);
                            } else if let Some(id) = v.get("id").and_then(|x| x.as_u64()) {
                                let tx = match sh.pending.lock() {
                                    Ok(mut g) => g.remove(&id),
                                    Err(p) => p.into_inner().remove(&id),
                                };
                                if let Some(tx) = tx {
                                    let res = if typ == "error" {
                                        let p = v.get("payload").cloned().unwrap_or(Value::Null);
                                        let code = p.get("code").and_then(|x| x.as_str()).unwrap_or("error").to_string();
                                        let msg = p.get("error").and_then(|x| x.as_str()).unwrap_or("桌面引擎返回错误").to_string();
                                        Err(CmdError::new(&code, msg))
                                    } else {
                                        Ok(v.get("payload").cloned().unwrap_or(Value::Null))
                                    };
                                    let _ = tx.send(res);
                                }
                            }
                        }
                        // stdout EOF：Sidecar 已退出，唤醒所有等待中的请求
                        sh.alive.store(false, Ordering::SeqCst);
                        drain_pending(&sh.pending, || CmdError::new("sidecar_exited", "桌面引擎进程已退出"));
                    });
                }
                if let Some(err) = stderr {
                    let log_path: PathBuf = data_dir.join("logs").join("sidecar_stderr.log");
                    let _ = std::thread::Builder::new().name("eql-sidecar-stderr".into()).spawn(move || {
                        let reader = BufReader::new(err);
                        let mut written: u64 = std::fs::metadata(&log_path).map(|m| m.len()).unwrap_or(0);
                        let mut file: Option<std::fs::File> = None;
                        for line in reader.lines() {
                            let Ok(line) = line else { break };
                            // stderr 限量落盘（<=256KB），避免日志无限增长；仅本机应用数据目录
                            if written >= 256 * 1024 { continue; }
                            if file.is_none() {
                                if let Some(parent) = log_path.parent() {
                                    let _ = std::fs::create_dir_all(parent);
                                }
                                file = std::fs::OpenOptions::new().create(true).append(true).open(&log_path).ok();
                            }
                            if let Some(f) = file.as_mut() {
                                let _ = writeln!(f, "{}", line);
                                written += line.len() as u64 + 1;
                            }
                        }
                    });
                }
                Arc::new(Self {
                    shared,
                    child: Mutex::new(Some(child)),
                    stdin: Mutex::new(stdin),
                    next_id: AtomicU64::new(1),
                    startup_error: Mutex::new(None),
                    shutdown_started: AtomicBool::new(false),
                })
            }
            Err(e) => {
                let msg = format!("无法启动桌面引擎（{}）：{e}", program.display());
                let shared = Arc::new(Shared {
                    pending: Mutex::new(HashMap::new()),
                    alive: AtomicBool::new(false),
                    active_jobs,
                    sink,
                });
                Arc::new(Self {
                    shared,
                    child: Mutex::new(None),
                    stdin: Mutex::new(None),
                    next_id: AtomicU64::new(1),
                    startup_error: Mutex::new(Some(msg)),
                    shutdown_started: AtomicBool::new(false),
                })
            }
        }
    }

    pub fn is_alive(&self) -> bool {
        self.shared.alive.load(Ordering::SeqCst)
    }

    pub fn note_job(&self, job: &Value) {
        update_active_jobs(&self.shared.active_jobs, job);
    }

    pub fn request(&self, command: &str, payload: Value, timeout: Duration) -> Result<Value, CmdError> {
        if let Some(err) = self.startup_error.lock().map(|g| g.clone()).unwrap_or(None) {
            return Err(CmdError::new("sidecar_unavailable", err));
        }
        if !self.is_alive() {
            return Err(CmdError::new("sidecar_exited", "桌面引擎未在运行（可能已退出）"));
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        {
            let mut pend = match self.shared.pending.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            pend.insert(id, tx);
        }
        let req = json!({
            "protocol": PROTOCOL,
            "version": IPC_VERSION,
            "id": id,
            "command": command,
            "payload": payload,
        });
        let line = format!("{}\n", req);
        {
            let mut guard = match self.stdin.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            let write_res = match guard.as_mut() {
                Some(stdin) => stdin.write_all(line.as_bytes()).and_then(|_| stdin.flush()),
                None => Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "stdin 不可用")),
            };
            if let Err(e) = write_res {
                if let Ok(mut pend) = self.shared.pending.lock() {
                    pend.remove(&id);
                }
                return Err(CmdError::new("sidecar_write_failed", format!("写入桌面引擎失败：{e}")));
            }
        }
        match rx.recv_timeout(timeout) {
            Ok(res) => res,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Ok(mut pend) = self.shared.pending.lock() {
                    pend.remove(&id);
                }
                Err(CmdError::new("timeout", format!("桌面引擎响应超时（{command}）")))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if let Ok(mut pend) = self.shared.pending.lock() {
                    pend.remove(&id);
                }
                Err(CmdError::new("sidecar_exited", "桌面引擎进程已退出"))
            }
        }
    }

    fn wait_exit(&self, timeout: Duration) -> bool {
        let start = Instant::now();
        loop {
            {
                let mut guard = match self.child.lock() {
                    Ok(g) => g,
                    Err(p) => p.into_inner(),
                };
                if let Some(child) = guard.as_mut() {
                    match child.try_wait() {
                        Ok(Some(_)) | Err(_) => {
                            *guard = None;
                            return true;
                        }
                        Ok(None) => {}
                    }
                } else {
                    return true;
                }
            }
            if start.elapsed() >= timeout {
                return false;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn mark_dead(&self) {
        self.shared.alive.store(false, Ordering::SeqCst);
        drain_pending(&self.shared.pending, || CmdError::new("sidecar_exited", "桌面引擎已关闭"));
    }

    /// 关闭 Sidecar 并终止其整个进程树（幂等）。先走协议 shutdown（Sidecar 会取消任务并终止 worker 进程组），
    /// 超时则按进程组与后代进程强制终止，最后清理整个进程树，确保不留孤儿进程。
    pub fn shutdown_process_tree(&self) {
        if self.shutdown_started.swap(true, Ordering::SeqCst) {
            return;
        }
        #[cfg(unix)]
        let descendants_before: Vec<u32> = self
            .child
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|c| c.id()))
            .map(collect_descendants)
            .unwrap_or_default();

        // 1) 发送 shutdown 命令并关闭 stdin（Sidecar 收到后取消运行中任务并终止 worker）
        {
            let mut guard = match self.stdin.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            if let Some(stdin) = guard.as_mut() {
                let line = format!(
                    "{{\"protocol\":\"{PROTOCOL}\",\"version\":{IPC_VERSION},\"id\":0,\"command\":\"shutdown\",\"payload\":{{}}}}\n"
                );
                let _ = stdin.write_all(line.as_bytes());
                let _ = stdin.flush();
            }
            *guard = None;
        }
        let mut exited = self.wait_exit(Duration::from_millis(4500));

        let pid = self.child.lock().ok().and_then(|g| g.as_ref().map(|c| c.id()));
        #[cfg(unix)]
        let descendants_after: Vec<u32> = pid.map(collect_descendants).unwrap_or_default();

        if !exited {
            if let Some(pid) = pid {
                // 2) 温和终止：Sidecar 所在进程组 + 全部后代进程
                #[cfg(unix)]
                unsafe {
                    libc::kill(-(pid as i32), libc::SIGTERM);
                    libc::kill(pid as i32, libc::SIGTERM);
                }
                #[cfg(unix)]
                for d in descendants_before.iter().chain(descendants_after.iter()) {
                    kill_pid_tree(*d, libc::SIGTERM);
                }
                #[cfg(windows)]
                {
                    let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).output();
                }
                exited = self.wait_exit(Duration::from_millis(1500));
            }
        }
        if !exited {
            if let Some(pid) = pid {
                // 3) 强制终止
                #[cfg(unix)]
                unsafe {
                    libc::kill(-(pid as i32), libc::SIGKILL);
                    libc::kill(pid as i32, libc::SIGKILL);
                }
                #[cfg(unix)]
                for d in descendants_before.iter().chain(descendants_after.iter()) {
                    kill_pid_tree(*d, libc::SIGKILL);
                }
                #[cfg(windows)]
                {
                    if let Ok(mut g) = self.child.lock() {
                        if let Some(c) = g.as_mut() {
                            let _ = c.kill();
                        }
                    }
                }
                let _ = self.wait_exit(Duration::from_millis(800));
            }
        }
        // 4) 最终清扫：Sidecar 已退出后，若仍有后代进程（例如 worker 在独立会话中），一并终止
        #[cfg(unix)]
        {
            let mut remaining: Vec<u32> = descendants_before
                .into_iter()
                .chain(descendants_after.into_iter())
                .filter(|p| process_alive(*p))
                .collect();
            remaining.sort_unstable();
            remaining.dedup();
            for d in &remaining {
                kill_pid_tree(*d, libc::SIGTERM);
            }
            if !remaining.is_empty() {
                let start = Instant::now();
                while start.elapsed() < Duration::from_millis(400) {
                    if remaining.iter().all(|p| !process_alive(*p)) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(40));
                }
                for d in &remaining {
                    if process_alive(*d) {
                        kill_pid_tree(*d, libc::SIGKILL);
                    }
                }
            }
        }
        self.mark_dead();
    }
}

fn drain_pending(
    pending: &Mutex<HashMap<u64, mpsc::Sender<Result<Value, CmdError>>>>,
    make_err: impl Fn() -> CmdError,
) {
    let mut pend = match pending.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    let keys: Vec<u64> = pend.keys().copied().collect();
    for k in keys {
        if let Some(tx) = pend.remove(&k) {
            let _ = tx.send(Err(make_err()));
        }
    }
}

#[cfg(unix)]
pub fn process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let rc = unsafe { libc::kill(pid as i32, 0) };
    rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(unix)]
pub fn collect_descendants(root: u32) -> Vec<u32> {
    let Ok(out) = Command::new("/bin/ps").args(["-axo", "pid=,ppid="]).output() else { return Vec::new(); };
    let text = String::from_utf8_lossy(&out.stdout);
    let mut pairs: Vec<(u32, u32)> = Vec::new();
    for line in text.lines() {
        let mut it = line.split_whitespace();
        if let (Some(a), Some(b)) = (it.next(), it.next()) {
            if let (Ok(p), Ok(pp)) = (a.parse::<u32>(), b.parse::<u32>()) {
                pairs.push((p, pp));
            }
        }
    }
    let mut result: Vec<u32> = Vec::new();
    let mut frontier = vec![root];
    while let Some(cur) = frontier.pop() {
        for (p, pp) in &pairs {
            if *pp == cur && *p != cur && !result.contains(p) {
                result.push(*p);
                frontier.push(*p);
            }
        }
    }
    result
}

#[cfg(unix)]
pub fn kill_pid_tree(pid: u32, sig: i32) {
    if pid <= 1 || pid == std::process::id() {
        return;
    }
    unsafe {
        // 若该 pid 为进程组长（worker 以 start_new_session=True 启动），负 pid 覆盖其全部子进程
        libc::kill(-(pid as i32), sig);
        libc::kill(pid as i32, sig);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use std::time::Instant;

    fn packaged_sidecar() -> PathBuf {
        let name = if cfg!(windows) { "etf-sidecar.exe" } else { "etf-sidecar" };
        Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries").join("etf-sidecar-dist").join(name)
    }

    fn temp_data_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("eql_r11_{tag}_{}_{nanos}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        // 规范化（macOS /var → /private/var），与 Sidecar 内部 resolve 后的路径一致
        std::fs::canonicalize(&dir).unwrap_or(dir)
    }

    fn param_json() -> Value {
        json!({"capital": 200000, "start": "2022-01-04", "end": "2024-12-31", "slippage_bp": 10, "commission": 0.30})
    }

    struct Harness {
        mgr: Arc<SidecarManager>,
        rx: mpsc::Receiver<(String, Value)>,
        dir: PathBuf,
    }

    fn start(tag: &str) -> Option<Harness> {
        let program = packaged_sidecar();
        if !program.is_file() {
            eprintln!("skip: 未找到打包 Sidecar（请先运行 scripts/desktop/build_sidecar.py）");
            return None;
        }
        let dir = temp_data_dir(tag);
        let (tx, rx) = mpsc::channel();
        let sink: EventSink = Arc::new(move |ev, payload| {
            let _ = tx.send((ev.to_string(), payload));
        });
        let active = Arc::new(Mutex::new(HashSet::new()));
        let mgr = SidecarManager::spawn(&program, &dir, active, sink);
        Some(Harness { mgr, rx, dir })
    }

    fn wait_terminal(h: &Harness, job_id: &str, timeout: Duration) -> Value {
        let start = Instant::now();
        loop {
            let left = timeout.checked_sub(start.elapsed()).unwrap_or(Duration::from_millis(0));
            if left.is_zero() {
                panic!("等待任务终态超时：{job_id}");
            }
            match h.rx.recv_timeout(left) {
                Ok((ev, payload)) => {
                    if ev == "job" && payload.get("job_id").and_then(|v| v.as_str()) == Some(job_id) {
                        let st = payload.get("status").and_then(|v| v.as_str()).unwrap_or("");
                        if matches!(st, "completed" | "failed" | "cancelled") {
                            return payload;
                        }
                    }
                }
                Err(_) => panic!("等待任务终态超时（无事件）：{job_id}"),
            }
        }
    }

    #[test]
    fn packaged_sidecar_preset_script_hash_cancel_and_tree_shutdown() {
        let Some(h) = start("ipc") else { return };
        let m = &h.mgr;
        // 1) hello：协议、版本与“不监听任何本机端口”
        let hello = m.request("hello", json!({}), Duration::from_secs(30)).expect("hello");
        let sidecar_pid = hello["pid"].as_u64().unwrap_or(0) as u32;
        assert_eq!(hello["protocol"], json!("eql-ipc"));
        assert_eq!(hello["version"], json!(1));
        assert!(hello["pid"].as_u64().unwrap_or(0) > 0);
        assert_eq!(hello["http_ports"], json!([]));
        // 2) catalog：4 预设 + 18 只合成示例
        let cat = m.request("catalog", json!({}), Duration::from_secs(60)).expect("catalog");
        let ids: Vec<String> = cat["presets"].as_array().expect("presets").iter().map(|p| p["id"].as_str().unwrap_or("").to_string()).collect();
        assert_eq!(ids, vec!["S1", "S2", "S3A", "S3D"]);
        assert_eq!(cat["data_status"]["synthetic"]["codes"], json!(18));
        // 3) 预设 S2 合成运行：事件 + 终态 + 独立账本 + 结果/流水/导出
        let job = m
            .request(
                "start_run",
                json!({"kind": "preset", "strategy_id": "S2", "data_source": "synthetic", "params": param_json()}),
                Duration::from_secs(30),
            )
            .expect("start_run preset");
        let jid = job["job_id"].as_str().expect("job_id").to_string();
        let term = wait_terminal(&h, &jid, Duration::from_secs(60));
        assert_eq!(term["status"], json!("completed"), "预设运行失败：{:?}", term.get("error"));
        assert_eq!(term["result"]["ledger_passed"], json!(true));
        let rid = term["result"]["run_id"].as_str().expect("run_id").to_string();
        assert!(term["result"]["n_filled"].as_u64().unwrap_or(0) > 0);
        let run = m.request("get_run", json!({"run_id": rid}), Duration::from_secs(30)).expect("get_run");
        assert!(run["daily"].as_array().map(|a| a.len()).unwrap_or(0) > 100);
        assert!(run["orders"].as_array().map(|a| a.len()).unwrap_or(0) > 0);
        let bars = m.request("get_bars", json!({"code": "510300", "run_id": rid}), Duration::from_secs(30)).expect("get_bars");
        assert!(bars["bars"].as_array().map(|a| a.len()).unwrap_or(0) > 100);
        let csv = m.request("export_csv", json!({"run_id": rid}), Duration::from_secs(30)).expect("export_csv");
        let content = csv["content"].as_str().unwrap_or("");
        assert!(csv["rows"].as_u64().unwrap_or(0) > 0);
        assert!(content.starts_with("seq,sig_date,exec_date,code,name,side,action,kind,shares,filled,reason_label,open_px,exec_px,notional,comm,slip_cost,pre_shares,post_shares"));
        // 4) 策略模板：导出 → 暂存 → 信任运行 → 身份标注用户脚本
        let tpl = m.request("export_template", json!({}), Duration::from_secs(30)).expect("template");
        let tpl_text = tpl["content"].as_str().expect("template content").to_string();
        assert!(tpl_text.contains("on_close") && tpl_text.len() > 200);
        let tpl_bytes = tpl_text.as_bytes();
        let tpl_sha = crate::tokens::sha256_hex(tpl_bytes);
        let b64 = base64::engine::general_purpose::STANDARD.encode(tpl_bytes);
        let staged = m
            .request("stage_script", json!({"content_b64": b64, "filename": "etf_quant_sdk_v1_template.py"}), Duration::from_secs(30))
            .expect("stage_script");
        assert_eq!(staged["sha256"], json!(tpl_sha));
        let sjob = m
            .request(
                "start_run",
                json!({"kind": "script", "script_sha256": tpl_sha, "client_sha256": tpl_sha, "script_filename": "etf_quant_sdk_v1_template.py", "confirmed": true, "data_source": "synthetic", "params": param_json()}),
                Duration::from_secs(30),
            )
            .expect("start script");
        let sjid = sjob["job_id"].as_str().unwrap_or("").to_string();
        let sterm = wait_terminal(&h, &sjid, Duration::from_secs(60));
        assert_eq!(sterm["status"], json!("completed"), "策略模板运行失败：{:?}", sterm.get("error"));
        let srid = sterm["result"]["run_id"].as_str().unwrap_or("").to_string();
        let srun = m.request("get_run", json!({"run_id": srid}), Duration::from_secs(30)).expect("script get_run");
        assert!(serde_json::to_string(&srun["summary"]).unwrap_or_default().contains("user_script"), "用户脚本身份标注缺失");
        // 5) 暂存文件被篡改 → start_run 必须 hash_mismatch 拒绝
        let staged_path = h.dir.join("staged_scripts").join(format!("{tpl_sha}.py"));
        let mut tampered = std::fs::read(&staged_path).expect("staged file");
        tampered.extend_from_slice(b"\n# tampered\n");
        std::fs::write(&staged_path, tampered).expect("tamper");
        let err = m
            .request(
                "start_run",
                json!({"kind": "script", "script_sha256": tpl_sha, "client_sha256": tpl_sha, "script_filename": "tampered.py", "confirmed": true, "data_source": "synthetic", "params": param_json()}),
                Duration::from_secs(30),
            )
            .expect_err("篡改后必须拒绝");
        assert_eq!(err.code, "hash_mismatch");
        // 6) 慢脚本：取消任务 → 终态 cancelled、无结果目录、worker 清理后仍可再次运行
        let slow = b"SDK_VERSION = 1\nimport time\n\ndef on_close(ctx):\n    time.sleep(30)\n    return []\n";
        let slow_sha = crate::tokens::sha256_hex(slow);
        let slow_b64 = base64::engine::general_purpose::STANDARD.encode(slow);
        m.request("stage_script", json!({"content_b64": slow_b64, "filename": "slow.py"}), Duration::from_secs(30)).expect("stage slow");
        let cjob = m
            .request(
                "start_run",
                json!({"kind": "script", "script_sha256": slow_sha, "client_sha256": slow_sha, "script_filename": "slow.py", "confirmed": true, "data_source": "synthetic", "params": param_json()}),
                Duration::from_secs(30),
            )
            .expect("start slow");
        let cjid = cjob["job_id"].as_str().unwrap_or("").to_string();
        let crid = cjob["run_id"].as_str().unwrap_or("").to_string();
        std::thread::sleep(Duration::from_millis(600));
        m.request("cancel_run", json!({"job_id": cjid}), Duration::from_secs(30)).expect("cancel");
        let cterm = wait_terminal(&h, &cjid, Duration::from_secs(15));
        assert_eq!(cterm["status"], json!("cancelled"));
        assert!(!h.dir.join("runs").join(&crid).exists(), "取消的任务不得提交结果目录");
        // 再跑一个短任务验证队列未被卡死
        let job2 = m
            .request("start_run", json!({"kind": "preset", "strategy_id": "S1", "data_source": "synthetic", "params": param_json()}), Duration::from_secs(30))
            .expect("start_run after cancel");
        let jid2 = job2["job_id"].as_str().unwrap_or("").to_string();
        let term2 = wait_terminal(&h, &jid2, Duration::from_secs(60));
        assert_eq!(term2["status"], json!("completed"));
        // 7) 运行中关闭/退出：shutdown_process_tree 必须终止 Sidecar 与 worker 进程树（无孤儿）
        let cjob2 = m
            .request(
                "start_run",
                json!({"kind": "script", "script_sha256": slow_sha, "client_sha256": slow_sha, "script_filename": "slow.py", "confirmed": true, "data_source": "synthetic", "params": param_json()}),
                Duration::from_secs(30),
            )
            .expect("start slow before shutdown");
        let cjid2 = cjob2["job_id"].as_str().unwrap_or("").to_string();
        let crid2 = cjob2["run_id"].as_str().unwrap_or("").to_string();
        std::thread::sleep(Duration::from_millis(900));
        let st_running = m.request("job_status", json!({"job_id": cjid2}), Duration::from_secs(30)).expect("job_status running");
        assert_eq!(st_running["status"], json!("running"));
        let worker_pid = st_running["worker_pid"].as_u64().unwrap_or(0) as u32;
        assert!(worker_pid > 0, "运行中任务应暴露 worker_pid 供进程树核验");
        assert!(process_alive(worker_pid), "运行中 worker 应存活");
        assert!(process_alive(sidecar_pid), "运行中 Sidecar 应存活");
        let t0 = Instant::now();
        m.shutdown_process_tree();
        let elapsed = t0.elapsed();
        assert!(!m.is_alive());
        assert!(elapsed < Duration::from_secs(12), "关闭耗时过长：{:?}", elapsed);
        assert!(!process_alive(sidecar_pid), "Sidecar 进程未终止");
        let mut worker_alive = true;
        for _ in 0..40 {
            if !process_alive(worker_pid) {
                worker_alive = false;
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(!worker_alive, "worker 进程未终止（孤儿进程）");
        assert!(!h.dir.join("runs").join(&crid2).exists(), "关闭时不得提交未完成结果");
        let _ = std::fs::remove_dir_all(&h.dir);
    }
}
