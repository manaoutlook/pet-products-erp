#!/usr/bin/env python3
"""
Smart ERP — icon and logo raster pipeline.

The supplied artwork (docs/brand/source/SmartERP-Logo.png, 2000x2000) is the master. This
script cuts it into the files the app actually loads:

    smarterp-logo.png     the stacked lockup, white background, 1200px wide
    smarterp-mark.png     the hexagon mark alone, transparent, 1024x1024
    icon-512.png          the mark on white, for PWA / manifest use
    apple-touch-icon.png  the mark on white, 180px, iOS home screen
    favicon-32.png        the mark on white, 32px
    favicon-16.png        the mark on white, 16px
    favicon.ico           16 + 32 + 48 in one file, for old browsers and feed readers

Run:  python3 docs/brand/src/render_icons.py

Why PNGs and not SVGs: the artwork we were given is raster. The previous brand folder held
a generated SVG mark, but that drawing is a *different* logo, so it was removed rather than
left next to the real one. Everything here is derived from the master, so the sizes cannot
drift apart — the only manual step is replacing the master.

The mark is cut from the lockup automatically (the wordmark is found as the ink below the
last full-width white band), so re-exporting the art with a different wordmark spacing does
not break this script.
"""

import os

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
BRAND = os.path.dirname(HERE)                    # docs/brand
CLIENT = os.path.join(os.path.dirname(os.path.dirname(BRAND)), "client", "public", "brand")

SOURCE = os.path.join(BRAND, "source", "SmartERP-Logo.png")

WHITE = (255, 255, 255)
# A pixel is "background" above this, "ink" below INK_ON. Between them the alpha ramp
# reproduces the anti-aliasing the artwork was exported with, instead of a jagged edge.
BG_ON = 250
INK_ON = 200


def luminance_mask(im):
    """Alpha channel: 0 where the art is white paper, 255 where it is ink."""
    return im.convert("L").point(
        lambda v: 0 if v >= BG_ON else (255 if v <= INK_ON else int((BG_ON - v) * 255 / (BG_ON - INK_ON)))
    )


def trim(im):
    """Crop to the art, ignoring the white margin the export was delivered with."""
    return im.crop(luminance_mask(im).getbbox())



def split_lockup(im):
    """
    -> (mark, wordmark) as separate images.

    The lockup is stacked, so the wordmark is everything below the widest run of blank rows
    that is not a margin. Finding it by measurement (not by a hard-coded y) is what lets the
    same script run on a re-export with different leading.
    """
    mask = luminance_mask(im)
    w, h = im.size
    blank = [y for y in range(h) if mask.crop((0, y, w, y + 1)).getbbox() is None]
    runs, start, prev = [], blank[0], blank[0]
    for y in blank[1:]:
        if y == prev + 1:
            prev = y
        else:
            runs.append((start, prev))
            start = prev = y
    runs.append((start, prev))
    breaks = [r for r in runs if r[0] > 0 and r[1] < h - 1]
    if not breaks:
        raise SystemExit("could not find the gap between mark and wordmark")
    gap = max(breaks, key=lambda r: r[1] - r[0])
    return trim(im.crop((0, 0, w, gap[0]))), trim(im.crop((0, gap[1] + 1, w, h)))


def place(canvas_px, art, inset=0.06, bg=WHITE):
    """
    Centre `art` on a square canvas of `canvas_px`, inset by a fraction of the edge.

    The mark is taller than it is wide, so it is fitted on its longer side and then centred -
    fitting by width alone is how a logo ends up sitting low on a home screen.
    """
    canvas = Image.new("RGB", (canvas_px, canvas_px), bg)
    box = canvas_px * (1 - 2 * inset)
    scale = min(box / art.width, box / art.height)
    w, h = max(1, round(art.width * scale)), max(1, round(art.height * scale))
    resized = art.resize((w, h), Image.LANCZOS)
    canvas.paste(resized, ((canvas_px - w) // 2, (canvas_px - h) // 2),
                 resized if resized.mode == "RGBA" else None)
    return canvas


def mark_rgba(mark):
    """The mark with its paper removed, so it can sit on any surface."""
    out = mark.convert("RGBA")
    out.putalpha(luminance_mask(mark))
    return out


def square_rgba(art, px, inset=0.02):
    """Transparent square canvas holding the mark at `px` on its longer side."""
    box = px * (1 - 2 * inset)
    scale = min(box / art.width, box / art.height)
    w, h = max(1, round(art.width * scale)), max(1, round(art.height * scale))
    resized = art.resize((w, h), Image.LANCZOS)
    canvas = Image.new("RGBA", (px, px), (0, 0, 0, 0))
    canvas.paste(resized, ((px - w) // 2, (px - h) // 2), resized)
    return canvas


def main():
    if not os.path.exists(SOURCE):
        raise SystemExit(f"missing master artwork: {SOURCE}")

    src = Image.open(SOURCE).convert("RGB")
    lockup = trim(src)
    mark, _words = split_lockup(lockup)
    transparent = mark_rgba(mark)

    os.makedirs(CLIENT, exist_ok=True)
    written = []

    def emit(name, image, to_client=True):
        """Write to docs/brand, and to client/public/brand only when the app loads it."""
        image.save(os.path.join(BRAND, name), optimize=True)
        if to_client:
            image.save(os.path.join(CLIENT, name), optimize=True)
        written.append((name, image.size))

    # The lockup keeps its white paper: it is used on documents, where white is the page.
    # It is NOT copied into client/public - the app never loads it, and 800KB of unused
    # artwork in the bundle is 800KB the first paint waits for.
    width = 1200
    emit("smarterp-logo.png",
         lockup.resize((width, round(lockup.height * width / lockup.width)), Image.LANCZOS),
         to_client=False)
    # The mark alone is transparent: it sits on the sidebar's white plate and on paper.
    # 512 is the largest size any surface here needs (a 40-64px avatar at 4x), and it is a
    # fraction of the 1024 master's weight.
    emit("smarterp-mark.png", square_rgba(transparent, 512))

    emit("icon-512.png", place(512, transparent, inset=0.06))
    emit("apple-touch-icon.png", place(180, transparent, inset=0.08))
    emit("favicon-32.png", place(32, transparent, inset=0.03))
    emit("favicon-16.png", place(16, transparent, inset=0.02))

    # .ico: three sizes in one file. 48 is what Windows and some feed readers pick.
    ico_sizes = [(16, 16), (32, 32), (48, 48)]
    ico = place(48, transparent, inset=0.03).convert("RGBA")
    ico.save(os.path.join(BRAND, "favicon.ico"), format="ICO", sizes=ico_sizes)
    ico.save(os.path.join(CLIENT, "favicon.ico"), format="ICO", sizes=ico_sizes)
    written.append(("favicon.ico", (48, 48)))

    for name, size in written:
        print(f"wrote {name:24s} {size[0]}x{size[1]}")
    print(f"copied into {CLIENT}")


if __name__ == "__main__":
    main()
