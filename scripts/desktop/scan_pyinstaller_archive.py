#!/usr/bin/env python3
"""扫描 PyInstaller 归档（CArchive TOC + PYZ 内所有模块字节码常量）是否含禁用内容。

用法：python scripts/desktop/scan_pyinstaller_archive.py <etf-sidecar 可执行文件> <scan_config.json>
输出：stdout 单行 JSON（ok/hits/stats）；PyInstaller 不可用时退出码 3。
"""
from __future__ import annotations

import json
import re
import sys
import types
from pathlib import Path

try:
    from PyInstaller.archive.readers import CArchiveReader
except Exception as exc:  # noqa: BLE001
    print(json.dumps({"ok": False, "error": f"PyInstaller 不可用：{type(exc).__name__}: {exc}"}, ensure_ascii=False))
    sys.exit(3)


def scan_text(text: str, cfg: dict, where: str, hits: list[str], state: dict, strict_codes: bool) -> None:
    if not text:
        return
    if len(text) > 2_000_000:
        text = text[:2_000_000]
    state["strings"] += 1
    for lit in cfg["literals"]:
        if lit and lit in text:
            hits.append(f"{where}: 含禁用字符串 [{lit}]")
    for pat in cfg["regexes"]:
        if re.search(pat, text):
            hits.append(f"{where}: 命中禁用正则 [{pat}]")
    if strict_codes:
        # 公开隔离版：首方模块（engine.*）常量不得出现私有策略/同步标识（由调用方按 --edition public 传入）
        for lit in cfg.get("publicLiterals", []):
            if lit and lit in text:
                hits.append(f"{where}: 命中公开隔离禁用标识 [{lit}]")
    for code in cfg["bannedCodes"]:
        if code in text:
            hits.append(f"{where}: 含禁用代码 [{code}]")
    rx = cfg.get("codeRegex")
    if strict_codes and rx:
        for m in re.finditer(rx, text):
            code = m.group(0)
            if code not in cfg["allowedCodes"]:
                hits.append(f"{where}: 未授权 ETF 代码 [{code}]")
                if len(hits) > 120:
                    return


def scan_code(code: types.CodeType, cfg: dict, where: str, hits: list[str], state: dict, strict_codes: bool, depth: int = 0) -> None:
    if depth > 20 or len(hits) > 120:
        return
    state["codes"] += 1
    scan_text(code.co_filename or "", cfg, where + " co_filename", hits, state, strict_codes)
    for name in code.co_names:
        scan_text(name, cfg, where + " co_names", hits, state, strict_codes)
    for const in code.co_consts:
        if isinstance(const, types.CodeType):
            scan_code(const, cfg, where, hits, state, strict_codes, depth + 1)
        elif isinstance(const, str):
            scan_text(const, cfg, where, hits, state, strict_codes)
        elif isinstance(const, (bytes, bytearray)):
            try:
                scan_text(bytes(const).decode("utf-8", "ignore"), cfg, where + " bytes", hits, state, strict_codes)
            except Exception:  # noqa: BLE001
                pass


def is_first_party(name: str, prefixes: list[str]) -> bool:
    for p in prefixes:
        if name == p or name.startswith(p + ".") or name.startswith(p + "/"):
            return True
    return False


def main() -> int:
    if len(sys.argv) < 3:
        print(json.dumps({"ok": False, "error": "参数不足"}, ensure_ascii=False))
        return 2
    exe = Path(sys.argv[1])
    cfg = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
    if not exe.is_file():
        print(json.dumps({"ok": False, "error": f"未找到归档文件：{exe}"}, ensure_ascii=False))
        return 2
    hits: list[str] = []
    state = {"strings": 0, "codes": 0, "modules": 0, "skipped": 0, "toc": 0}
    archive = CArchiveReader(str(exe))
    toc = archive.toc or {}
    state["toc"] = len(toc)
    prefixes = cfg.get("firstPartyPrefixes", ["engine", "sidecar_main"])
    forbidden_modules = cfg.get("forbiddenModules", [])

    def check_forbidden_module(mod: str, where: str) -> None:
        for fm in forbidden_modules:
            if mod == fm or mod.startswith(fm + ".") or mod.startswith(fm + "/"):
                hits.append(f"{where}: 公开隔离版出现禁止模块 [{mod}]")
                break

    for name in toc.keys():
        check_forbidden_module(name, "TOC")
        scan_text(name, cfg, "TOC", hits, state, True)
    for name, entry in toc.items():
        typecode = entry[4] if len(entry) > 4 else ""
        if typecode == "z":
            continue
        try:
            obj = archive.extract(name)
        except Exception:  # noqa: BLE001
            state["skipped"] += 1
            continue
        if isinstance(obj, types.CodeType):
            state["modules"] += 1
            scan_code(obj, cfg, f"exe:{name}", hits, state, is_first_party(name, prefixes))
        elif isinstance(obj, (bytes, bytearray)):
            # 二进制条目已由 Node 侧对可执行文件原始字节扫描；此处仅查 UTF-8 可见串
            scan_text(bytes(obj).decode("utf-8", "ignore"), cfg, f"exe-bin:{name}", hits, state, False)
    pyz_name = "PYZ.pyz"
    if pyz_name in toc:
        pyz = archive.open_embedded_archive(pyz_name)
        for mod in list(pyz.toc.keys()):
            check_forbidden_module(mod, "PYZ")
            try:
                obj = pyz.extract(mod)
            except Exception:  # noqa: BLE001
                state["skipped"] += 1
                continue
            if isinstance(obj, types.CodeType):
                state["modules"] += 1
                scan_code(obj, cfg, f"pyz:{mod}", hits, state, is_first_party(mod, prefixes))
    dedup = list(dict.fromkeys(hits))
    print(json.dumps({
        "ok": True,
        "hits": dedup[:80],
        "hitCount": len(dedup),
        "stats": state,
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
