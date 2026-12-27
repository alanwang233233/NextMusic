#!/usr/bin/env python3
"""NextMusic 品牌图标全平台生成脚本（仅开发期工具，产物已提交）。

从 assets/icon-source.png（用户提供的原始 Logo，红底白玻璃质感音符 N）生成：
- Web/PWA：favicon.ico、apple-touch-icon、icons/*、manifest 用图
- Electron：assets/icon.png（1024，圆角透明画布，electron-builder 转 icns/ico）
- Android：mipmap 各密度 ic_launcher / ic_launcher_round / ic_launcher_foreground、splash 各密度

依赖：Python 3 + Pillow + numpy（不进入运行时依赖，CI 无需执行；产物直接提交）。
用法：`node scripts/generate-icon.mjs`（等价于 `python3 scripts/generate-icons.py`）。
"""
from __future__ import annotations

import io
import struct
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "assets" / "icon-source.png"

# 品牌色：与 Tailwind 主题 primary-600 一致；启动屏底色 zinc-950
BRAND_RED = (0xDC, 0x26, 0x26)
SPLASH_BG = (0x09, 0x09, 0x0B)


def extract_foreground() -> Image.Image:
    """从源图提取透明前景 N：G/B 最小通道做软 alpha（纯红底接近 0，玻璃 N 较高），
    并按线性混合模型去除红色背景污染，保留玻璃高光与半透明边缘。"""
    src = np.array(Image.open(SOURCE).convert("RGB")).astype(np.float32)
    min_channel = np.minimum(src[:, :, 1], src[:, :, 2])
    # 背景 min(G,B) 最大约 40；N 内部最暗约 170+；中间为抗锯齿/玻璃边缘
    t0, t1 = 45.0, 165.0
    alpha = np.clip((min_channel - t0) / (t1 - t0), 0.0, 1.0)
    # 背景中值（纯红区域）用于去污染
    bg_mask = min_channel < 20
    bg = np.median(src[bg_mask], axis=0)  # ~[212, 5, 12]
    a = alpha[:, :, None]
    safe_a = np.maximum(a, 1e-3)
    fg = np.clip((src - (1.0 - a) * bg) / safe_a, 0.0, 255.0)
    # 低 alpha 像素统一为白色，避免缩放时出现红黑杂边
    fg = np.where(a < 0.02, 255.0, fg)
    # 低透明度处限制饱和度（去红晕）
    rgba = np.zeros((*src.shape[:2], 4), dtype=np.uint8)
    rgba[:, :, :3] = np.clip(fg, 0, 255).astype(np.uint8)
    rgba[:, :, 3] = np.clip(alpha * 255.0, 0, 255).astype(np.uint8)
    img = Image.fromarray(rgba, "RGBA")
    bbox = img.getchannel("A").point(lambda v: 255 if v > 8 else 0).getbbox()
    if bbox is None:
        raise RuntimeError("未能从源图提取到前景")
    # 轻微内缩 1px 去除极淡的红色晕边
    x0, y0, x1, y1 = bbox
    pad = 1
    return img.crop((max(0, x0 - pad), max(0, y0 - pad), min(img.width, x1 + pad), min(img.height, y1 + pad)))


FG_N: Image.Image | None = None
SRC_SIZE = 0


def resize_n(target_h: int) -> Image.Image:
    assert FG_N is not None
    w = max(1, round(FG_N.width * target_h / FG_N.height))
    return FG_N.resize((w, target_h), Image.Resampling.LANCZOS)


def shape_mask(size: int, shape: str, margin: float = 0.0, radius_ratio: float = 0.22) -> Image.Image:
    """抗锯齿形状蒙版（4x 超采样，L 通道）。shape: rounded | circle | square"""
    if shape == "square":
        return Image.new("L", (size, size), 255)
    ss = 4 if size <= 1024 else 2
    s = size * ss
    m = round(size * margin) * ss
    big = Image.new("L", (s, s), 0)
    draw = ImageDraw.Draw(big)
    box = (m, m, s - 1 - m, s - 1 - m)
    if shape == "circle":
        draw.ellipse(box, fill=255)
    else:
        radius = round((s - 2 * m) * radius_ratio)
        draw.rounded_rectangle(box, radius=radius, fill=255)
    return big.resize((size, size), Image.Resampling.LANCZOS)


def icon_on_red(size: int, *, shape: str = "rounded", margin: float = 0.0,
                radius_ratio: float = 0.22, n_ratio: float = 0.60) -> Image.Image:
    """品牌红底（形状蒙版决定透明角）+ 居中 N。"""
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    red = Image.new("RGBA", (size, size), BRAND_RED + (255,))
    canvas.paste(red, (0, 0), shape_mask(size, shape, margin, radius_ratio))
    n = resize_n(round(size * n_ratio))
    x = round(size / 2 - n.width / 2)
    y = round(size / 2 - n.height / 2)
    canvas.alpha_composite(n, (x, y))
    return canvas


def save_png(img: Image.Image, rel: str, *, opaque: bool = False) -> None:
    path = ROOT / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    out = img.convert("RGB") if opaque else img
    out.save(path, "PNG", optimize=True)


def make_ico(sizes: list[int], rel: str, *, radius_ratio: float = 0.22, n_ratio: float = 0.66) -> None:
    """手工封装多尺寸 ICO（内嵌 PNG 帧，逐尺寸独立渲染保持小尺寸清晰）。"""
    frames: list[tuple[int, bytes]] = []
    for sz in sizes:
        png_icon = icon_on_red(sz, radius_ratio=radius_ratio, n_ratio=n_ratio)
        buf = io.BytesIO()
        png_icon.save(buf, "PNG")
        frames.append((sz, buf.getvalue()))
    header = struct.pack("<HHH", 0, 1, len(frames))
    offset = 6 + 16 * len(frames)
    entries = b""
    for sz, data in frames:
        w = 0 if sz >= 256 else sz
        h = 0 if sz >= 256 else sz
        entries += struct.pack("<BBBBHHII", w, h, 0, 0, 1, 32, len(data), offset)
        offset += len(data)
    path = ROOT / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(header + entries + b"".join(d for _, d in frames))


def build_web() -> None:
    # UI 品牌位（圆角透明）
    save_png(icon_on_red(128, radius_ratio=0.22, n_ratio=0.62), "public/icons/logo-128.png")
    # PWA any：满方不透明（系统自行裁圆角）
    save_png(icon_on_red(192, shape="square", n_ratio=0.60), "public/icons/icon-192.png", opaque=True)
    save_png(icon_on_red(512, shape="square", n_ratio=0.60), "public/icons/icon-512.png", opaque=True)
    # maskable：N 收紧到安全区（80% 直径圆内）
    save_png(icon_on_red(192, shape="square", n_ratio=0.50), "public/icons/maskable-192.png", opaque=True)
    save_png(icon_on_red(512, shape="square", n_ratio=0.50), "public/icons/maskable-512.png", opaque=True)
    # iOS 主屏图标：满方不透明
    save_png(icon_on_red(180, shape="square", n_ratio=0.60), "public/apple-touch-icon.png", opaque=True)
    # 浏览器标签页 favicon（多尺寸 ICO，圆角透明）
    make_ico([16, 24, 32, 48, 64], "public/favicon.ico")


def build_electron() -> None:
    # macOS 风格圆角图标：透明画布上 0.86 圆角矩形，四平台通用
    save_png(icon_on_red(1024, shape="rounded", margin=0.07, radius_ratio=0.2237, n_ratio=0.56), "assets/icon.png")


def build_android() -> None:
    res = ROOT / "android/app/src/main/res"
    densities = {
        "mdpi": (48, 108),
        "hdpi": (72, 162),
        "xhdpi": (96, 216),
        "xxhdpi": (144, 324),
        "xxxhdpi": (192, 432),
    }
    for name, (legacy, fg) in densities.items():
        base = res / f"mipmap-{name}"
        base.mkdir(parents=True, exist_ok=True)
        icon_on_red(legacy, radius_ratio=0.22, n_ratio=0.60).save(base / "ic_launcher.png", "PNG", optimize=True)
        icon_on_red(legacy, shape="circle", n_ratio=0.56).save(base / "ic_launcher_round.png", "PNG", optimize=True)
        # 自适应前景：透明底，N 全部像素落在 66/108dp 安全圆内（0.44 预留约 5% 余量，防重采样差异）
        canvas = Image.new("RGBA", (fg, fg), (0, 0, 0, 0))
        n = resize_n(round(fg * 0.44))
        canvas.alpha_composite(n, (round(fg / 2 - n.width / 2), round(fg / 2 - n.height / 2)))
        arr = np.array(canvas)
        ys, xs = np.where(arr[:, :, 3] > 32)
        radius = (33 / 108) * fg
        worst = np.max(np.hypot(xs + 0.5 - fg / 2, ys + 0.5 - fg / 2)) if len(xs) else 0
        if worst > radius:
            raise RuntimeError(f"{name} 前景超出安全圆：{worst:.2f} > {radius:.2f}")
        canvas.save(base / "ic_launcher_foreground.png", "PNG", optimize=True)

    # 启动屏：深色底 + 居中 Logo（尺寸沿用 Capacitor 模板）
    splashes = {
        "drawable/splash.png": (480, 320),
        "drawable-land-mdpi/splash.png": (480, 320),
        "drawable-land-hdpi/splash.png": (800, 480),
        "drawable-land-xhdpi/splash.png": (1280, 720),
        "drawable-land-xxhdpi/splash.png": (1600, 960),
        "drawable-land-xxxhdpi/splash.png": (1920, 1280),
        "drawable-port-mdpi/splash.png": (320, 480),
        "drawable-port-hdpi/splash.png": (480, 800),
        "drawable-port-xhdpi/splash.png": (720, 1280),
        "drawable-port-xxhdpi/splash.png": (960, 1600),
        "drawable-port-xxxhdpi/splash.png": (1280, 1920),
    }
    for rel, (w, h) in splashes.items():
        canvas = Image.new("RGB", (w, h), SPLASH_BG)
        logo_size = round(min(w, h) * 0.26)
        logo = icon_on_red(logo_size, radius_ratio=0.2237, n_ratio=0.62)
        canvas.paste(logo, (round((w - logo_size) / 2), round((h - logo_size) / 2)), logo)
        path = res / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        canvas.save(path, "PNG", optimize=True)


def main() -> None:
    global FG_N, SRC_SIZE
    if not SOURCE.exists():
        raise SystemExit(f"缺少源图：{SOURCE}")
    SRC_SIZE = Image.open(SOURCE).size[0]
    FG_N = extract_foreground()
    build_web()
    build_electron()
    build_android()
    print(f"[nextmusic] 图标资源已生成（源图 {SRC_SIZE}x{SRC_SIZE}，前景 {FG_N.width}x{FG_N.height}，品牌红 #dc2626）")


if __name__ == "__main__":
    main()
