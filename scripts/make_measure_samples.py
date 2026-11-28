#!/usr/bin/env python3
"""生成量测实测用的两张 RGBA PNG（含透明像素，纯标准库）。

用法: python3 -I scripts/make_measure_samples.py <输出目录>

输出 measureA.png / measureB.png（320x240，RGBA，8bit）。
对齐偏移 dx=4, dy=2（B 的 (0,0) 对齐 A 的 (4,2)）。
画面：
  - 全片天空底色，A=30，B=40（均带轻微噪声），大部分完全不透明；
  - 亮斑 S1：A 坐标 (120,100) 附近 12x12，A 均值约 200、B 均值约 150；
  - 亮斑 S2：A 坐标 (210,150) 附近 10x10，A 均值约 120、B 均值约 180；
  - 透明区：A 左/上各留 8px 全透明边；B 右/下各留 8px 全透明边；
    另在 S2 内 A 片放 2 个透明像素、B 片放 3 个透明像素，验证“只统计两边都不透明的对应像素”。
"""
import os
import random
import struct
import sys
import zlib

W, H = 320, 240
DX, DY = 4, 2


def write_rgba_png(path, pix, w, h):
    """pix: 长度 w*h 的 [r,g,b,a] 列表。"""
    raw = b"".join(
        b"\x00" + bytes(v for px in pix[y * w:(y + 1) * w] for v in px)
        for y in range(h)
    )

    def chunk(tag, data):
        c = tag + data
        return struct.pack(">I", len(data)) + c + struct.pack(">I", zlib.crc32(c) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)  # 8bit RGBA
    png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
           + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))
    with open(path, "wb") as f:
        f.write(png)


def in_box(x, y, cx, cy, r):
    return abs(x - cx) <= r and abs(y - cy) <= r


def render(seed, base, spots, transparent_edge, extra_transparent):
    rng = random.Random(seed)
    pix = [[0, 0, 0, 0] for _ in range(W * H)]
    for y in range(H):
        for x in range(W):
            i = y * W + x
            # 透明边
            if transparent_edge == "left-top" and (x < 8 or y < 8):
                pix[i] = [0, 0, 0, 0]
                continue
            if transparent_edge == "right-bottom" and (x >= W - 8 or y >= H - 8):
                pix[i] = [0, 0, 0, 0]
                continue
            g = max(0, min(255, int(base + rng.gauss(0, 1.5))))
            pix[i] = [g, g, g, 255]
    # 亮斑：方形均匀亮度 + 噪声
    for (cx, cy, r, level) in spots:
        for y in range(max(0, cy - r), min(H, cy + r + 1)):
            for x in range(max(0, cx - r), min(W, cx + r + 1)):
                if not in_box(x, y, cx, cy, r):
                    continue
                i = y * W + x
                if pix[i][3] == 0:
                    continue
                g = max(0, min(255, int(level + rng.gauss(0, 3))))
                pix[i] = [g, g, g, 255]
    # 额外透明像素（在亮斑内部）
    for (x, y) in extra_transparent:
        pix[y * W + x] = [0, 0, 0, 0]
    return pix


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else "tests/fixtures"
    os.makedirs(out, exist_ok=True)

    # 星表用 A 坐标声明；渲染 B 片时偏移到 B 原片坐标
    spots_a_decl = [(120, 100, 6, 200), (210, 150, 5, 120)]
    spots_b_decl = [(120, 100, 6, 150), (210, 150, 5, 180)]
    spots_b = [(cx - DX, cy - DY, r, lv) for (cx, cy, r, lv) in spots_b_decl]

    pix_a = render(
        seed=701, base=30, spots=spots_a_decl,
        transparent_edge="left-top",
        extra_transparent=[(210, 150), (211, 150)],
    )
    pix_b = render(
        seed=702, base=40, spots=spots_b,
        transparent_edge="right-bottom",
        extra_transparent=[(210 - DX, 150 - DY), (212 - DX, 150 - DY), (213 - DX, 151 - DY)],
    )

    pa = os.path.join(out, "measureA.png")
    pb = os.path.join(out, "measureB.png")
    write_rgba_png(pa, pix_a, W, H)
    write_rgba_png(pb, pix_b, W, H)
    print(f"已生成 {pa} 与 {pb}（{W}x{H} RGBA，对齐 dx={DX}, dy={DY}）")
    print("亮斑（A 坐标）：S1 (120,100) 12x12；S2 (210,150) 10x10（含透明像素）")


if __name__ == "__main__":
    main()
