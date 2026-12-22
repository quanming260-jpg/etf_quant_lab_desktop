#!/usr/bin/env python3
"""跨平台构建 PyInstaller onedir 固定 Sidecar 引擎并放置到 Tauri externalBin 规范位置。

用法：
  python scripts/desktop/build_sidecar.py [--target-triple aarch64-apple-darwin] [--edition public|friends]
                                         [--skip-launcher] [--skip-pyinstaller]

版本隔离（EQL_EDITION，默认 friends；也可用同名环境变量提供）：
  friends：保留全部内置预设与策略同步引擎（engine/strategy_sync.py）；
  public ：仅打包公开隔离版引擎（仅 DEMO_MA 教学示例、无同步模块）。在源码树中执行时先准备临时 public Python 源树
           （替换 presets/edition_features/edition/market_data，剔除 strategy_sync 等私有/同步模块），构建后校验归档模块名
           与首方字符串常量，确保物理不存在私有策略与同步模块。

产物：
  src-tauri/binaries/etf-sidecar-dist/            PyInstaller onedir 完整目录（etf-sidecar[.exe] + _internal + 动态库，相对布局）
  src-tauri/binaries/etf-sidecar-<triple>[.exe]  固定启动器（Tauri externalBin；仅允许枚举命令透传，不监听端口）

目标三元组：
  macOS Apple Silicon → aarch64-apple-darwin（首批实机目标）
  macOS Intel         → x86_64-apple-darwin
  Windows x64         → x86_64-pc-windows-msvc（预留配置；需在 Windows runner 原生构建）
"""
from __future__ import annotations

import argparse
import os
import platform
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

LAB_ROOT = Path(__file__).resolve().parents[2]
TAURI_DIR = LAB_ROOT / "src-tauri"
BIN_DIR = TAURI_DIR / "binaries"
DIST_DIR = BIN_DIR / "etf-sidecar-dist"
LAUNCHER_SRC = LAB_ROOT / "scripts" / "desktop" / "sidecar_launcher.rs"
SUPPORTED = {
    "aarch64-apple-darwin": {"exe": "etf-sidecar", "rustc_target": "aarch64-apple-darwin"},
    "x86_64-apple-darwin": {"exe": "etf-sidecar", "rustc_target": "x86_64-apple-darwin"},
    "x86_64-pc-windows-msvc": {"exe": "etf-sidecar.exe", "rustc_target": "x86_64-pc-windows-msvc"},
}
EDITIONS = ("friends", "public")
# 公开隔离版归档中物理不得出现的模块名（严格校验 PyInstaller 归档 TOC/PYZ）
PUBLIC_FORBIDDEN_MODULES = ("engine.strategy_sync", "engine.presets_public", "engine.edition_features_public",
                            "strategy_sync", "presets_public", "edition_features_public")
# 公开隔离版归档首方模块字符串常量不得出现的私有策略/同步标识
PUBLIC_FORBIDDEN_STRINGS = (
    "S1Strategy", "S2Strategy", "S3AStrategy", "S3DStrategy",
    "s1_main_on", "s1_growth_on", "s1_defense", "s1_trend_off", "s1_month_rebalance",
    "ma60_exit", "rank_exit", "rank_entry", "s3a_tier", "s3a_weak_rebound_probe",
    "s3d_ma20_exit", "s3d_trailing_stop", "s3d_industry_momentum", "s3d_rebound_probe", "s3d_check_exit",
    "稳健月调", "动量波段", "分档趋势", "行业波段",
    "strategy_sync", "SyncManager", "synced_strategies", "synced_index", "desktop_sync_", "SyncModal",
    "云同步", "私有仓策略", "信任并同步到本地", "Fine-grained", "Contents: Read-only",
)


def detect_triple() -> str:
    sysname = platform.system().lower()
    machine = platform.machine().lower()
    if sysname == "darwin":
        return "aarch64-apple-darwin" if machine in ("arm64", "aarch64") else "x86_64-apple-darwin"
    if sysname == "windows":
        return "x86_64-pc-windows-msvc"
    raise SystemExit(f"不支持的构建平台：{platform.system()} {platform.machine()}（仅支持 macOS / Windows 原生构建）")


def find_rustc() -> str | None:
    cand = shutil.which("rustc")
    if cand:
        return cand
    home = Path.home() / ".cargo" / "bin" / "rustc"
    return str(home) if home.exists() else None


def _unlink_tree(target: Path) -> int:
    """逐文件清理目录（不使用批量递归删除），返回删除文件数。"""
    if not target.exists():
        return 0
    removed = 0
    for root, dirs, files in os.walk(target, topdown=False):
        for name in files:
            os.unlink(Path(root) / name)
            removed += 1
        for name in dirs:
            d = Path(root) / name
            try:
                d.rmdir()
            except OSError:
                pass
    try:
        target.rmdir()
    except OSError:
        pass
    return removed


def prune_onedir(dist_root: Path) -> None:
    """裁掉第三方包携带的测试数据、C++ 头文件与构建源文件（运行时不需要，且避免夹带数据文件）。

    注意：仅裁剪 pyarrow 测试/头文件/构建源码与（若存在）akshare 接口目录，不触碰 requests/urllib3/certifi/ssl 及 pandas/pyarrow 运行时。
    """
    removed = 0
    internal = dist_root / "_internal"
    for rel in (Path("pyarrow") / "tests", Path("pyarrow") / "include"):
        removed += _unlink_tree(internal / rel)
    # akshare 的接口目录（含全部 API 示例代码，无关行情适配且会夹带大量未授权示例代码）
    for rel in (Path("akshare") / "data" / "interfaces.json",):
        fp = internal / rel
        if fp.exists():
            os.unlink(fp)
            removed += 1
    dev_exts = {".pxd", ".pyx", ".pxi", ".h", ".hpp", ".cc", ".cmake"}
    for root, dirs, files in os.walk(dist_root):
        for name in files:
            fp = Path(root) / name
            low = fp.suffix.lower()
            in_pkg = "pyarrow" in fp.parts or "akshare" in fp.parts
            if in_pkg and (low in dev_exts or low in {".py", ".pyi"}):
                os.unlink(fp)
                removed += 1
    for root, dirs, files in os.walk(dist_root, topdown=False):
        for name in dirs:
            d = Path(root) / name
            try:
                d.rmdir()
            except OSError:
                pass
    if removed:
        print(f"  已裁剪第三方测试/头文件/源码副本：{removed} 个文件", flush=True)


def _is_public_tree(root: Path) -> bool:
    """判断当前根目录是否已是公开隔离版暂存树（物理无 strategy_sync / public 变体 / 版本默认 public）。"""
    ed = root / "engine" / "edition.py"
    if not ed.is_file():
        return False
    txt = ed.read_text(encoding="utf-8")
    return ('_DEFAULT_EDITION = "public"' in txt and not (root / "engine" / "strategy_sync.py").exists()
            and not (root / "engine" / "presets_public.py").exists())


def prepare_public_python_tree(root: Path) -> Path:
    """返回 public 构建使用的 Python 源根目录。

    - 若当前已是 public 暂存树：直接使用 root；
    - 否则（源码树 / friends 树）：在系统临时目录生成临时 public 源树，替换 presets/edition_features/edition/market_data，
      并剔除 strategy_sync 与 *._public 变体文件（不触碰原始源码）。
    """
    if _is_public_tree(root):
        return root
    src_engine = root / "engine"
    for need in ("presets_public.py", "edition_features_public.py", "market_data.py", "edition.py"):
        if not (src_engine / need).is_file():
            raise SystemExit(f"公开隔离版构建失败：缺少 engine/{need}")
    tmp_root = Path(tempfile.mkdtemp(prefix="eql_public_engine_"))
    dst_engine = tmp_root / "engine"
    dst_engine.mkdir(parents=True, exist_ok=True)
    skip = {"__pycache__", "presets_public.py", "edition_features_public.py", "strategy_sync.py", "tests"}
    for ent in src_engine.iterdir():
        if ent.is_dir():
            if ent.name in ("__pycache__", "tests"):
                continue
            continue
        if not ent.is_file() or ent.suffix != ".py":
            continue
        if ent.name in skip:
            continue
        shutil.copy2(ent, dst_engine / ent.name)
    # 物理替换为公开隔离版实现
    shutil.copy2(src_engine / "presets_public.py", dst_engine / "presets.py")
    shutil.copy2(src_engine / "edition_features_public.py", dst_engine / "edition_features.py")
    ed_txt = (dst_engine / "edition.py").read_text(encoding="utf-8")
    if '_DEFAULT_EDITION = "friends"' not in ed_txt:
        raise SystemExit("公开隔离版构建失败：engine/edition.py 未找到默认版本标记")
    (dst_engine / "edition.py").write_text(ed_txt.replace('_DEFAULT_EDITION = "friends"', '_DEFAULT_EDITION = "public"'), encoding="utf-8")
    md_txt = (dst_engine / "market_data.py").read_text(encoding="utf-8")
    import re as _re
    md_new, n = _re.subn(r"PRESET_UNIVERSES: dict\[str, list\[str\]\] = \{[\s\S]*?\n\}",
                         'PRESET_UNIVERSES: dict[str, list[str]] = {\n    "DEMO_MA": ["510300", "518880"],\n}',
                         md_txt, count=1)
    if n != 1:
        raise SystemExit("公开隔离版构建失败：未能定位 engine/market_data.py PRESET_UNIVERSES 块")
    (dst_engine / "market_data.py").write_text(md_new, encoding="utf-8")
    return tmp_root


def _walk_code_strings(code, out: list[str], depth: int = 0) -> None:
    import types
    if depth > 20:
        return
    for const in code.co_consts:
        if isinstance(const, types.CodeType):
            _walk_code_strings(const, out, depth + 1)
        elif isinstance(const, str):
            out.append(const)


def _assert_public_archive(exe: Path) -> None:
    """公开隔离版归档物理校验：PyInstaller TOC/PYZ 不得含同步/私有实现模块，首方字符串常量不得含私有策略/同步标识。"""
    try:
        from PyInstaller.archive.readers import CArchiveReader
    except Exception as exc:  # noqa: BLE001
        raise SystemExit(f"公开隔离版归档校验失败：PyInstaller 不可用（{type(exc).__name__}: {exc}）")
    import types
    archive = CArchiveReader(str(exe))
    toc = archive.toc or {}
    bad_mods: list[str] = []
    first_party: list[str] = []
    hits: list[str] = []
    seen_modules: list[str] = []

    def check_mod(name: str) -> None:
        seen_modules.append(name)
        for fm in PUBLIC_FORBIDDEN_MODULES:
            if name == fm or name.startswith(fm + ".") or name.startswith(fm + "/"):
                bad_mods.append(name)

    for name, entry in toc.items():
        check_mod(name)
        typecode = entry[4] if len(entry) > 4 else ""
        if typecode == "z":
            continue
        try:
            obj = archive.extract(name)
        except Exception:  # noqa: BLE001
            continue
        if isinstance(obj, types.CodeType):
            if name.startswith("engine") or name.startswith("sidecar_main"):
                first_party.append(name)
                strings: list[str] = []
                _walk_code_strings(obj, strings)
                for st in strings:
                    for lit in PUBLIC_FORBIDDEN_STRINGS:
                        if lit in st:
                            hits.append(f"{name}: {lit}")
    if "PYZ.pyz" in toc:
        pyz = archive.open_embedded_archive("PYZ.pyz")
        for mod in list(pyz.toc.keys()):
            check_mod(mod)
            try:
                obj = pyz.extract(mod)
            except Exception:  # noqa: BLE001
                continue
            if isinstance(obj, types.CodeType):
                if mod.startswith("engine") or mod.startswith("sidecar_main"):
                    first_party.append(mod)
                    strings = []
                    _walk_code_strings(obj, strings)
                    for st in strings:
                        for lit in PUBLIC_FORBIDDEN_STRINGS:
                            if lit in st:
                                hits.append(f"{mod}: {lit}")
    if bad_mods:
        raise SystemExit("公开隔离版归档包含禁止模块：" + ", ".join(sorted(set(bad_mods))[:10]))
    if hits:
        raise SystemExit("公开隔离版归档含私有策略/同步标识：" + "; ".join(sorted(set(hits))[:10]))
    if "engine.presets" not in seen_modules or "engine.desktop_service" not in seen_modules:
        raise SystemExit("公开隔离版归档缺少预期引擎模块（engine.presets / engine.desktop_service）")
    demo_found = False
    if "PYZ.pyz" in toc:
        pyz = archive.open_embedded_archive("PYZ.pyz")
        if "engine.presets" in pyz.toc:
            obj = pyz.extract("engine.presets")
            if isinstance(obj, types.CodeType):
                strings = []
                _walk_code_strings(obj, strings)
                demo_found = any("DEMO_MA" in x for x in strings)
    if not demo_found:
        raise SystemExit("公开隔离版归档缺少 DEMO_MA 教学策略实现")
    print(f"  公开隔离版归档校验通过：模块 {len(seen_modules)}，首方 {len(first_party)}，0 私有/同步标识", flush=True)


def validate_onedir(dist_root: Path, exe_name: str, edition: str = "friends") -> None:
    """校验 onedir 完整性：主程序 + _internal；拒绝任何指向开发机绝对路径/越界的符号链接。"""
    exe = dist_root / exe_name
    if not exe.is_file():
        raise SystemExit(f"构建失败：未找到主程序 {exe}")
    internal = dist_root / "_internal"
    if not internal.is_dir():
        raise SystemExit(f"构建失败：未找到 _internal 目录 {internal}")
    root = dist_root.resolve()
    bad: list[str] = []
    for dirpath, dirnames, filenames in os.walk(dist_root, followlinks=False):
        for name in list(dirnames) + list(filenames):
            p = Path(dirpath) / name
            if p.is_symlink():
                raw = os.readlink(p)
                if os.path.isabs(raw):
                    bad.append(f"{p.relative_to(dist_root)} -> {raw}（绝对路径符号链接）")
                    continue
                resolved = (p.parent / raw).resolve()
                try:
                    resolved.relative_to(root)
                except ValueError:
                    bad.append(f"{p.relative_to(dist_root)} -> {raw}（越界符号链接）")
    if bad:
        raise SystemExit("拒绝越界/绝对路径符号链接：\n  " + "\n  ".join(bad[:20]))
    if os.name != "nt":
        mode = exe.stat().st_mode
        if not (mode & 0o111):
            raise SystemExit(f"主程序缺少可执行权限：{exe}")
    # 产物目录不得出现源码映射/数据文件/本地缓存
    for forbidden in (".map", ".pyc.tmp", ".parquet", ".orc", ".feather", ".csv", ".db", ".sqlite", ".sqlite3", ".log"):
        hits = list(dist_root.rglob(f"*{forbidden}"))
        if hits:
            raise SystemExit(f"产物包含禁止文件：{hits[0]}")
    for pem in dist_root.rglob("*.pem"):
        if "certifi" not in pem.parts:
            raise SystemExit(f"产物包含非白名单 PEM 文件：{pem}")
    # 冻结态公开行情必须自带 CA 证书（SSL_CERT_FILE / REQUESTS_CA_BUNDLE 指向此文件）
    if not (dist_root / "_internal" / "certifi" / "cacert.pem").is_file():
        raise SystemExit("产物缺少 _internal/certifi/cacert.pem（公开行情 HTTPS 证书链不可用）")
    if edition == "public":
        # 公开隔离版：onedir 目录不得残留私有/同步引擎源码文件，并校验归档模块与首方常量
        for fp in dist_root.rglob("*"):
            low = fp.name.lower()
            if any(tok in low for tok in ("strategy_sync", "presets_public", "edition_features_public", "sync.rs")):
                raise SystemExit(f"公开隔离版产物包含禁止文件：{fp}")
        _assert_public_archive(exe)


def build_pyinstaller(exe_name: str, edition: str = "friends") -> Path:
    py = sys.executable
    tmp = Path(tempfile.mkdtemp(prefix="eql_sidecar_build_"))
    dist_parent = tmp / "dist"
    work = tmp / "work"
    spec = tmp / "spec"
    py_root = prepare_public_python_tree(LAB_ROOT) if edition == "public" else LAB_ROOT
    hidden = ["engine.sidecar_main", "engine.worker", "engine.desktop_service", "engine.presets"]
    if edition == "public":
        hidden += ["engine.edition", "engine.edition_features"]
    excludes = ["tkinter", "matplotlib", "IPython", "pytest", "PyQt5", "PySide6"]
    if edition == "public":
        excludes += ["engine.strategy_sync", "engine.presets_public", "engine.edition_features_public"]
    args = [
        # 注意：不使用 --clean（会清理用户级 PyInstaller 缓存目录，可能触发系统级批量删除保护）；
        # 源码变更由 PyInstaller 依赖分析自动重建，workpath/specpath 始终为全新临时目录。
        py, "-m", "PyInstaller", "--noconfirm", "--onedir", "--name", "etf-sidecar", "--optimize", "2",
        "--distpath", str(dist_parent), "--workpath", str(work), "--specpath", str(spec),
        "--paths", str(py_root),
        *[x for m in hidden for x in ("--hidden-import", m)],
        # 公开行情改用轻量 requests 直连（东财 push2his JSON / 新浪 KLineData JSON），
        # 冻结态不再收集 akshare 与重型 JS 引擎 py_mini_racer，避免证书/V8 依赖缺失导致双源全灭
        "--hidden-import", "requests", "--hidden-import", "urllib3", "--hidden-import", "certifi",
        "--collect-data", "certifi",
        "--hidden-import", "pandas", "--hidden-import", "pyarrow", "--hidden-import", "pyarrow.parquet",
        *[x for m in excludes for x in ("--exclude-module", m)],
        str(py_root / "engine" / "sidecar_main.py"),
    ]
    print(f"[1/4] PyInstaller onedir 构建（edition={edition}，约 1-3 分钟）…", flush=True)
    p = subprocess.run(args, cwd=str(py_root))
    if p.returncode != 0:
        raise SystemExit("PyInstaller 构建失败")
    dist_root = dist_parent / "etf-sidecar"
    if not dist_root.is_dir():
        raise SystemExit(f"PyInstaller 未生成预期目录：{dist_root}")
    _ = exe_name
    return dist_root


def copy_dist(src: Path) -> None:
    """将 PyInstaller onedir 产物同步到 externalBin 目录。

    采用原地叠加 + 逐文件清理旧文件，避免整目录递归批量删除（更安全，也加快增量重建）。
    """
    BIN_DIR.mkdir(parents=True, exist_ok=True)
    print(f"[2/4] 放置 onedir 引擎 → {DIST_DIR.relative_to(LAB_ROOT)}", flush=True)
    if not DIST_DIR.exists():
        shutil.copytree(src, DIST_DIR, symlinks=True)
        return
    for root, dirs, files in os.walk(src):
        rel = Path(root).relative_to(src)
        target_dir = DIST_DIR / rel
        target_dir.mkdir(parents=True, exist_ok=True)
        for name in files:
            s = Path(root) / name
            d = target_dir / name
            if s.is_symlink():
                if d.exists() or d.is_symlink():
                    os.unlink(d)
                os.symlink(os.readlink(s), d)
            else:
                if d.is_symlink():
                    os.unlink(d)
                shutil.copy2(s, d)
        for name in dirs:
            s = Path(root) / name
            d = target_dir / name
            if s.is_symlink():
                if d.exists() or d.is_symlink():
                    os.unlink(d)
                os.symlink(os.readlink(s), d)
    src_rel = {p.relative_to(src) for p in src.rglob("*") if p.is_file() or p.is_symlink()}
    removed = 0
    for root, dirs, files in os.walk(DIST_DIR, topdown=False):
        for name in files:
            fp = Path(root) / name
            if fp.relative_to(DIST_DIR) not in src_rel:
                os.unlink(fp)
                removed += 1
        for name in dirs:
            d = Path(root) / name
            if d.is_symlink():
                os.unlink(d)
            else:
                try:
                    d.rmdir()
                except OSError:
                    pass
    if removed:
        print(f"  已清理旧文件 {removed} 个", flush=True)


def build_launcher(triple: str) -> Path:
    conf = SUPPORTED[triple]
    out = BIN_DIR / (f"etf-sidecar-{triple}" + (".exe" if conf["exe"].endswith(".exe") else ""))
    rustc = find_rustc()
    if not rustc:
        raise SystemExit("未找到 rustc：请先安装 Rust 工具链（https://rustup.rs），或使用 --skip-launcher 仅构建引擎目录")
    host_triple = detect_triple()
    if triple != host_triple:
        if triple == "x86_64-pc-windows-msvc":
            raise SystemExit("预留目标 x86_64-pc-windows-msvc 需在 Windows runner 原生构建（本脚本已包含目标配置）")
        # macOS 交叉编译同架构工具链可尝试 rustc --target；无对应 std 时给出明确指引
        pass
    print(f"[3/4] 编译固定启动器（rustc -O）→ {out.name}", flush=True)
    target_args = ["--target", conf["rustc_target"]] if triple != host_triple else []
    # 去掉工具链与构建机绝对路径（二进制字符串防泄漏）
    home = Path.home()
    remap = [
        f"--remap-path-prefix={home / '.rustup' / 'toolchains'}=/rustup/toolchains",
        f"--remap-path-prefix={home / '.cargo' / 'registry'}=/cargo/registry",
        f"--remap-path-prefix={LAB_ROOT}=/build/etf_quant_lab",
    ]
    # strip=symbols 去掉链接 std rlib 时写入的构建机绝对路径/调试符号
    cmd = [rustc, "-O", "-C", "strip=symbols", *remap, str(LAUNCHER_SRC), "-o", str(out), *target_args]
    p = subprocess.run(cmd, cwd=str(LAB_ROOT))
    if p.returncode != 0:
        raise SystemExit("启动器编译失败（如为跨架构目标，请在对应平台构建或安装对应 rust-std target）")
    if os.name != "nt":
        os.chmod(out, 0o755)
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--target-triple", default=detect_triple())
    ap.add_argument("--edition", default=os.environ.get("EQL_EDITION", "friends").strip().lower())
    ap.add_argument("--skip-launcher", action="store_true")
    ap.add_argument("--skip-pyinstaller", action="store_true")
    args = ap.parse_args()
    triple = args.target_triple
    if triple not in SUPPORTED:
        raise SystemExit(f"不支持的 target triple：{triple}（支持：{', '.join(SUPPORTED)}）")
    edition = args.edition
    if edition not in EDITIONS:
        raise SystemExit(f"不支持的 edition：{edition}（仅支持 public / friends）")
    if _is_public_tree(LAB_ROOT) and edition != "public":
        raise SystemExit("当前目录为公开隔离版暂存树，只能使用 --edition public 构建")
    conf = SUPPORTED[triple]
    if not args.skip_pyinstaller:
        built = build_pyinstaller(conf["exe"], edition)
        prune_onedir(built)
        validate_onedir(built, conf["exe"], edition)
        copy_dist(built)
        # 临时构建目录位于系统临时目录（/var/folders 或 %TEMP%），交由操作系统回收，避免批量递归删除。
    validate_onedir(DIST_DIR, conf["exe"], edition)
    if not args.skip_launcher:
        build_launcher(triple)
    print(f"[4/4] 完成：target={triple}  edition={edition}  exe={DIST_DIR / conf['exe']}")
    total = sum(p.stat().st_size for p in DIST_DIR.rglob("*") if p.is_file())
    print(f"onedir 体积：{total / 1e6:.1f} MB（仅本机引擎 + 运行时，不含前端）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
