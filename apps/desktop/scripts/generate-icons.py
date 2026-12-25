#!/usr/bin/env python3
"""Generates the original Ophinion desktop icon assets."""

import struct
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

ASSETS = Path(__file__).resolve().parent.parent / "assets"
SIZES = [16, 24, 32, 48, 64, 128, 256, 512, 1024]


def render(size: int) -> Image.Image:
    scale = size / 1024
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)

    inset = round(64 * scale)
    radius = round(220 * scale)
    draw.rounded_rectangle(
        (inset, inset, size - inset, size - inset),
        radius=radius,
        fill=(17, 43, 38, 255),
    )

    # A quiet inner rim gives the tile depth without relying on a gradient.
    rim_inset = inset + max(1, round(26 * scale))
    draw.rounded_rectangle(
        (rim_inset, rim_inset, size - rim_inset, size - rim_inset),
        radius=max(1, radius - round(26 * scale)),
        outline=(44, 90, 78, 255),
        width=max(1, round(10 * scale)),
    )

    center = size / 2
    outer = 290 * scale
    inner = 172 * scale
    ring_color = (244, 235, 217, 255)
    draw.ellipse(
        (center - outer, center - outer, center + outer, center + outer),
        fill=ring_color,
    )
    draw.ellipse(
        (center - inner, center - inner, center + inner, center + inner),
        fill=(17, 43, 38, 255),
    )

    # The amber marker is the learning-loop accent from the product palette.
    dot_radius = 46 * scale
    dot_x = center + outer * 0.72
    dot_y = center + outer * 0.72
    draw.ellipse(
        (dot_x - dot_radius, dot_y - dot_radius, dot_x + dot_radius, dot_y + dot_radius),
        fill=(226, 194, 138, 255),
    )

    return canvas.filter(ImageFilter.SMOOTH) if size >= 32 else canvas


def write_icns(images: dict[int, Image.Image], target: Path) -> None:
    entries = [
        (b"icp4", 16),
        (b"icp5", 32),
        (b"icp6", 64),
        (b"ic07", 128),
        (b"ic08", 256),
        (b"ic09", 512),
        (b"ic10", 1024),
    ]
    chunks = bytearray()
    for kind, size in entries:
        from io import BytesIO

        buffer = BytesIO()
        images[size].save(buffer, format="PNG")
        payload = buffer.getvalue()
        chunks += kind + struct.pack(">I", len(payload) + 8) + payload
    contents = b"icns" + struct.pack(">I", len(chunks) + 8) + bytes(chunks)
    target.write_bytes(contents)


def main() -> None:
    ASSETS.mkdir(parents=True, exist_ok=True)
    images = {size: render(size) for size in SIZES}
    images[1024].save(ASSETS / "icon.png")
    images[512].save(ASSETS / "icon-512.png")
    images[256].save(
        ASSETS / "icon.ico",
        format="ICO",
        sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )
    write_icns(images, ASSETS / "icon.icns")


if __name__ == "__main__":
    main()
