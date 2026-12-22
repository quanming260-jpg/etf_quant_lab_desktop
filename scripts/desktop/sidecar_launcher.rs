// ETF Quant Lab 桌面版固定 Sidecar 启动器（Tauri externalBin）。
// 职责单一：定位随包分发的 PyInstaller onedir 引擎目录（保留 _internal 与相对布局），
// 原样透传参数（--data-dir 等）并以当前进程替换（Unix exec），不解析、不拼接用户输入。
use std::env;
use std::path::PathBuf;
use std::process::exit;

fn resolve_sidecar() -> Option<PathBuf> {
    if let Ok(p) = env::var("EQL_SIDECAR_BIN") {
        let pb = PathBuf::from(p);
        if pb.is_file() {
            return Some(pb);
        }
    }
    let exe = env::current_exe().ok()?;
    let dir = exe.parent()?.to_path_buf();
    let name = if cfg!(windows) { "etf-sidecar.exe" } else { "etf-sidecar" };
    let candidates = [
        dir.join("etf-sidecar-dist").join(name),
        dir.join("../Resources/etf-sidecar-dist").join(name),
        dir.join("../Resources/binaries/etf-sidecar-dist").join(name),
        dir.join("resources/etf-sidecar-dist").join(name),
    ];
    for c in candidates.iter() {
        if c.is_file() {
            if let Ok(canon) = c.canonicalize() {
                return Some(canon);
            }
        }
    }
    None
}

fn main() {
    let bin = match resolve_sidecar() {
        Some(b) => b,
        None => {
            eprintln!("[etf-sidecar-launcher] 未找到随包分发的引擎目录（etf-sidecar-dist/etf-sidecar）");
            exit(127);
        }
    };
    let args: Vec<String> = env::args().skip(1).collect();
    let _ = env::set_var("EQL_SIDECAR_DIR", bin.parent().unwrap_or_else(|| std::path::Path::new(".")));
    let mut cmd = std::process::Command::new(&bin);
    cmd.args(&args);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let err = cmd.exec();
        eprintln!("[etf-sidecar-launcher] 启动引擎失败：{} ({})", bin.display(), err);
        exit(127);
    }
    #[cfg(not(unix))]
    {
        match cmd.status() {
            Ok(st) => exit(st.code().unwrap_or(1)),
            Err(e) => {
                eprintln!("[etf-sidecar-launcher] 启动引擎失败：{} ({})", bin.display(), e);
                exit(127);
            }
        }
    }
}
