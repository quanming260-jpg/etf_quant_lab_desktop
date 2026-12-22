#!/usr/bin/env python3
"""生成 ETF Quant Lab 桌面图标源图（1024×1024 PNG，纯标准库，无第三方依赖）。

图案：深色圆角方块 + 金色 K 线柱 + 收益曲线上行折线（不含任何文字/真实数据/品牌素材）。
随后用 `npx tauri icon <png> -o src-tauri/icons` 生成各平台图标（icns/ico/png）。
"""
from __future__ import annotations

import math
import struct
import sys
import zlib
from pathlib import Path


def _chunk(tag: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)


def write_png(path: Path, w: int, h: int, pixels: bytearray) -> None:
    raw = bytearray()
    stride = w * 4
    for y in range(h):
        raw.append(0)
        raw.extend(pixels[y * stride:(y + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    data = b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + _chunk(b"IEND", b"")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def inside_round_rect(x: float, y: float, x0: float, y0: float, x1: float, y1: float, r: float) -> bool:
    if x < x0 or x > x1 or y < y0 or y > y1:
        return False
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def dist_segment(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    vx, vy = bx - ax, by - ay
    wx, wy = px - ax, py - ay
    t = max(0.0, min(1.0, (wx * vx + wy * vy) / (vx * vx + vy * vy)))
    dx, dy = px - (ax + t * vx), py - (ay + t * vy)
    return math.hypot(dx, dy)


def main() -> int:
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[2] / "src-tauri" / "icons" / "app-icon.png"
    S = 1024
    px = bytearray(S * S * 4)

    # 背景色（深蓝黑）
    bg = (11, 18, 32)
    border = (242, 193, 78)
    gold = (242, 193, 78)
    teal = (56, 189, 248)
    red = (232, 93, 93)
    green = (52, 199, 143)

    # 4 根蜡烛： (cx, body_top, body_bottom, wick_top, wick_bottom, color)
    candles = [
        (290, 600, 700, 560, 740, green),
        (440, 500, 620, 460, 690, red),
        (590, 420, 560, 380, 610, green),
        (740, 330, 470, 290, 520, gold),
    ]
    # 收益折线节点
    line = [(230, 640), (385, 585), (515, 500), (665, 430), (800, 300)]

    for y in range(S):
        for x in range(S):
            i = (y * S + x) * 4
            if not inside_round_rect(x + 0.5, y + 0.5, 40, 40, 984, 984, 200):
                continue
            # 轻微纵向渐变
            t = y / S
            r = int(bg[0] + 8 * (1 - t))
            g = int(bg[1] + 10 * (1 - t))
            b = int(bg[2] + 16 * (1 - t))
            # 内描边
            if not inside_round_rect(x + 0.5, y + 0.5, 64, 64, 960, 960, 180):
                r, g, b = border
            col = (r, g, b)
            # 蜡烛
            for (cx, bt, bb, wt, wb, c) in candles:
                if abs(x + 0.5 - cx) <= 5 and wt <= y + 0.5 <= wb:
                    col = c
                elif abs(x + 0.5 - cx) <= 30 and bt <= y + 0.5 <= bb:
                    col = c
            # 折线（粗线宽 9）
            for k in range(len(line) - 1):
                if dist_segment(x + 0.5, y + 0.5, *line[k], *line[k + 1]) <= 9:
                    col = teal
            # 折线节点圆点
            for (lx, ly) in line:
                if math.hypot(x + 0.5 - lx, y + 0.5 - ly) <= 18:
                    col = (226, 244, 255)
            px[i] = col[0]
            px[i + 1] = col[1]
            px[i + 2] = col[2]
            px[i + 3] = 255
    write_png(out, S, S, px)
    print(f"icon source -> {out} ({out.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
