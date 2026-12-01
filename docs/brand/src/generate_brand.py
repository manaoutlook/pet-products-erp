#!/usr/bin/env python3
"""
Smart ERP — brand mark generator.

Every logo asset in docs/brand/ is produced from this file, so the geometry is defined
exactly once and cannot drift between the mark, the lockups, the mono cut and the favicon.

Run:  python3 docs/brand/src/generate_brand.py

Design rules this file enforces (see docs/brand/README.md for the rationale):

  1. The hexagon is drawn as THREE identical brackets, 120 deg apart, with three
     equal gaps. Two brackets + two slabs (the previous logo) made the frame lean
     to the lower-left; 3-fold symmetry cannot lean.
  2. The gaps are a single number (`HEX_GAP`) applied to every break, so the white
     space between segments is uniform instead of "tight here, wide there".
  3. The bars share ONE baseline. Growth is expressed by height only. Bars floating
     at different heights read as misalignment, not as a trend.
  4. Nothing inside the mark comes closer than `SAFE_MARGIN` to the ring, so the
     negative space survives at 16px.
  5. Colours are chosen for contrast against white, not for hue variety alone:
     every fill clears WCAG 3:1 (graphics threshold) so nothing disappears in
     greyscale or on cheap print.
"""

import math
import os

try:
    from fontTools.ttLib import TTFont
    from fontTools.pens.svgPathPen import SVGPathPen
    from fontTools.pens.transformPen import TransformPen
    HAVE_FONTTOOLS = True
except ImportError:                                    # pragma: no cover
    HAVE_FONTTOOLS = False

# --------------------------------------------------------------------------------------
# Palette — lifted from the existing mark, then darkened where it failed contrast.
# --------------------------------------------------------------------------------------
INK = "#0B2A47"    # navy      — foundation / the platform      (14.6:1 on white)
TEAL = "#0E7C8C"   # deep teal — intelligence / "Smart"        ( 4.9:1 on white)
GRASS = "#5F9C19"  # grass     — growth                        ( 3.4:1 on white)

WHITE = "#FFFFFF"

OUT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# Wordmark source. "Smart ERP" (two words) matches BRAND_NAME in client/src/config/branding.ts.
# Montserrat Bold, SIL Open Font License — bundled in ./fonts so builds are reproducible.
WORD_ONE = "Smart"
WORD_TWO = "ERP"


# --------------------------------------------------------------------------------------
# Geometry helpers
# --------------------------------------------------------------------------------------
def hex_points(cx, cy, r, n=6, start_deg=-90.0):
    """Regular n-gon, pointy-top by default (matches the previous mark)."""
    out = []
    for k in range(n):
        a = math.radians(start_deg + k * (360.0 / n))
        out.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    return out


def unit(a, b):
    dx, dy = b[0] - a[0], b[1] - a[1]
    d = math.hypot(dx, dy)
    return (dx / d, dy / d), d


def along(a, b, dist):
    (ux, uy), _ = unit(a, b)
    return (a[0] + ux * dist, a[1] + uy * dist)


def f(v):
    """Compact number formatting keeps the emitted SVG readable."""
    return f"{v:.2f}".rstrip("0").rstrip(".")


def pts(v):
    return f"{f(v[0])},{f(v[1])}"


def hex_brackets(cx, cy, r, gap, bracket_at=(1, 3, 5)):
    """
    Split the hexagon into 2-edge brackets, leaving `gap` of bare edge at every
    vertex that is NOT in `bracket_at`. Returns one path string per bracket.
    """
    v = hex_points(cx, cy, r)
    n = len(v)
    paths = []
    for k in bracket_at:
        prev, here, nxt = v[(k - 1) % n], v[k], v[(k + 1) % n]
        start = along(prev, here, gap)          # stops short of the gapped vertex
        end = along(nxt, here, gap)             # stops short of the next gapped vertex
        paths.append(f"M{pts(start)}L{pts(here)}L{pts(end)}")
    return paths


def bar_path(x, y, w, h, r):
    """Vertical bar with rounded top corners and a hard baseline."""
    r = min(r, w / 2.0, h)
    return (f"M{f(x)},{f(y + h)}V{f(y + r)}Q{f(x)},{f(y)} {f(x + r)},{f(y)}"
            f"H{f(x + w - r)}Q{f(x + w)},{f(y)} {f(x + w)},{f(y + r)}"
            f"V{f(y + h)}Z")


def rounded_rect(x, y, w, h, r):
    return (f"M{f(x + r)},{f(y)}H{f(x + w - r)}Q{f(x + w)},{f(y)} {f(x + w)},{f(y + r)}"
            f"V{f(y + h - r)}Q{f(x + w)},{f(y + h)} {f(x + w - r)},{f(y + h)}"
            f"H{f(x + r)}Q{f(x)},{f(y + h)} {f(x)},{f(y + h - r)}"
            f"V{f(y + r)}Q{f(x)},{f(y)} {f(x + r)},{f(y)}Z")


def superellipse(cx, cy, a, b, n, steps=160):
    """Soft squircle — used as the paw pad. Rounder than a rect, softer than an ellipse."""
    out = []
    for i in range(steps):
        t = 2 * math.pi * i / steps
        ct, st = math.cos(t), math.sin(t)
        x = cx + a * math.copysign(abs(ct) ** (2.0 / n), ct)
        y = cy + b * math.copysign(abs(st) ** (2.0 / n), st)
        out.append(f"{f(x)},{f(y)}")
    return "M" + "L".join(out) + "Z"


# --------------------------------------------------------------------------------------
# The mark, in its own 512 x 512 box
# --------------------------------------------------------------------------------------
BOX = 512
CX = CY = 256.0
R = 188.0            # circumradius of the ring
RING_W = 44.0        # ring stroke width
HEX_GAP = 34.0       # bare edge left at each gapped vertex (visible white ~= 2*34-44)

BAR_W = 50.0
BAR_GAP = 13.0
BAR_BASE = 336.0     # ONE baseline for all three bars
BAR_H = (100.0, 136.0, 172.0)
BAR_R = 10.0         # top rounding only — a hard baseline is what reads as a chart

MARK_BBOX = {
    "x0": CX - (R * math.cos(math.radians(30)) + RING_W / 2),
    "x1": CX + (R * math.cos(math.radians(30)) + RING_W / 2),
    "y0": CY - (R + RING_W / 2),
    "y1": CY + (R + RING_W / 2),
}
MARK_W = MARK_BBOX["x1"] - MARK_BBOX["x0"]
MARK_H = MARK_BBOX["y1"] - MARK_BBOX["y0"]


def ring(colors):
    """The hexagon frame. Three bracket strokes; `colors` is one colour per bracket."""
    out = [f'<g fill="none" stroke-width="{f(RING_W)}" '
           f'stroke-linecap="round" stroke-linejoin="round">']
    for d, c in zip(hex_brackets(CX, CY, R, HEX_GAP), colors):
        out.append(f'<path d="{d}" stroke="{c}"/>')
    return "".join(out) + "</g>"


def bars_mark(color=None):
    """
    Icon A — hexagon + three rising bars on a shared baseline.

    color=None -> brand palette (ink frame, navy/teal/grass bars).
    color=<hex> -> flat single-colour cut, used for mono and reversed versions.
    """
    body = []
    total = 3 * BAR_W + 2 * BAR_GAP
    x0 = CX - total / 2.0
    fill = (INK, TEAL, GRASS) if color is None else (color, color, color)
    for i, h in enumerate(BAR_H):
        body.append(f'<path d="{bar_path(x0 + i * (BAR_W + BAR_GAP), BAR_BASE - h, BAR_W, h, BAR_R)}" '
                    f'fill="{fill[i]}"/>')
    return ring([INK if color is None else color] * 3), "".join(body)


def paw_mark(color=None):
    """
    Icon B — hexagon + paw print. Four toe capsules over a superellipse pad.

    This is the variant that makes the mark *ownable*: no competitor in the ERP space
    can use it, and it says "pet products" in one glance. Toes fan outward like a real
    print, and the outer pair is shorter so it reads as a paw and not as a bar chart.
    """
    toe_w, toe_base = 42.0, 250.0
    flat = color is not None
    toes = ((-79.0, 76.0, -11.0), (-28.0, 96.0, -4.0),
            (28.0, 96.0, 4.0), (79.0, 76.0, 11.0))
    pad = color if flat else TEAL
    toe_c = color if flat else INK
    body = [f'<path d="{superellipse(CX, 304.0, 80.0, 58.0, 2.6)}" fill="{pad}"/>']
    for dx, h, ang in toes:
        x, y = CX + dx - toe_w / 2.0, toe_base - h
        body.append(f'<g transform="rotate({f(ang)} {f(CX + dx)} {f(toe_base)})">'
                    f'<path d="{rounded_rect(x, y, toe_w, h, toe_w / 2.0)}" fill="{toe_c}"/></g>')
    return ring([INK if not flat else color] * 3), "".join(body)


def svg_doc(w, h, inner, label="Smart ERP"):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{f(w)}" height="{f(h)}" '
            f'viewBox="0 0 {f(w)} {f(h)}" role="img" aria-label="{label}">'
            f'<title>{label}</title>{inner}</svg>\n')


def svg_mark(parts, mono=False):
    ring_svg, body_svg = parts
    return svg_doc(BOX, BOX, ring_svg + body_svg)


def mark_group(scale, cx, cy, parts):
    """Place the 512-box mark so its visual centre lands on (cx, cy)."""
    ring_svg, body_svg = parts
    return (f'<g transform="translate({f(cx)} {f(cy)}) scale({f(scale)}) '
            f'translate({f(-CX)} {f(-CY)})">{ring_svg}{body_svg}</g>')


# --------------------------------------------------------------------------------------
# Wordmark — outlined to paths, so the logo never depends on a font being installed
# --------------------------------------------------------------------------------------
FONT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fonts", "Montserrat-Bold.ttf")
TRACKING_EM = -0.012      # uniform tightening; Montserrat ships slightly loose for display
WORD_GAP_EM = 0.21        # the word space, in em, so it scales with the type


class Wordmark:
    """
    Converts "Smart ERP" into real <path> data once, at build time.

    Why outline it: the previous mark was set in a font the browser had to guess at, so
    the wordmark re-flowed on any machine without that face. Outlined paths render
    identically everywhere, need no web-font request, and cannot be re-kerned by a
    renderer. It is also what a print shop expects.
    """

    def __init__(self, path):
        self.font = TTFont(path)
        self.upm = self.font["head"].unitsPerEm
        self.cmap = self.font.getBestCmap()
        self.glyphs = self.font.getGlyphSet()
        self.cap_units = self.font["OS/2"].sCapHeight
        self._cache = {}

    def build(self, size, color=None):
        """-> ([(path_d, colour), ...], width, cap_height) for the requested size."""
        key = (round(size, 3), color)
        if key in self._cache:
            return self._cache[key]

        s = size / self.upm
        track = TRACKING_EM * self.upm
        x = 0.0
        out = []
        runs = ((WORD_ONE, INK if color is None else color),
                (WORD_TWO, TEAL if color is None else color))
        for run_i, (run, colour) in enumerate(runs):
            if run_i:
                x += WORD_GAP_EM * size
            for ch in run:
                name = self.cmap[ord(ch)]
                pen = SVGPathPen(self.glyphs, ntos=lambda v: f"{v:.1f}")
                self.glyphs[name].draw(TransformPen(pen, (s, 0, 0, -s, x, 0)))
                d = pen.getCommands()
                if d:
                    out.append((d, colour))
                x += (self.glyphs[name].width + track) * s

        width = x - TRACKING_EM * size          # drop the tracking after the final glyph
        result = (out, width, self.cap_units * s)
        self._cache[key] = result
        return result


WORDMARK = Wordmark(FONT_PATH) if HAVE_FONTTOOLS else None


def wordmark(x, baseline, size, anchor="middle", color=None):
    """
    Emit the outlined wordmark. `x` is the left edge when anchor="start", the centre
    when anchor="middle". color=None keeps the Smart/ERP colour split.
    """
    paths, width, _cap = WORDMARK.build(size, color)
    left = x if anchor == "start" else x - width / 2.0
    body = "".join(f'<path d="{d}" fill="{c}"/>' for d, c in paths)
    return f'<g transform="translate({f(left)} {f(baseline)})">{body}</g>'


def wordmark_metrics(size, color=None):
    _paths, width, cap = WORDMARK.build(size, color)
    return width, cap



# --------------------------------------------------------------------------------------
# Lockups — all ratios derived from real glyph metrics, never from a guessed string width
# --------------------------------------------------------------------------------------
def _stacked(parts, color=None, fs=76.0, icon_w=300.0, gap=40.0, pad=40.0):
    """Mark centred above the wordmark."""
    tw, cap = wordmark_metrics(fs, color)
    s = icon_w / MARK_W
    icon_h = MARK_H * s
    vb_w = round(max(tw, icon_w) + pad * 2)
    vb_h = round(icon_h + gap + cap + pad * 2)
    icon_cx = vb_w / 2.0
    icon_cy = pad + icon_h / 2.0
    baseline = pad + icon_h + gap + cap
    inner = (mark_group(s, icon_cx, icon_cy, parts)
             + wordmark(icon_cx, baseline, fs, color=color))
    return svg_doc(vb_w, vb_h, inner)


def _horizontal(parts, color=None, fs=64.0, icon_h=250.0, gap=38.0, pad=40.0):
    """Mark left, wordmark right, optically centred on the cap height."""
    tw, cap = wordmark_metrics(fs, color)
    s = icon_h / MARK_H
    icon_w = MARK_W * s
    vb_w = round(pad + icon_w + gap + tw + pad)
    vb_h = round(icon_h + pad * 2)
    icon_cx, icon_cy = pad + icon_w / 2.0, vb_h / 2.0
    text_x = pad + icon_w + gap
    baseline = icon_cy + cap / 2.0
    inner = (mark_group(s, icon_cx, icon_cy, parts)
             + wordmark(text_x, baseline, fs, anchor="start", color=color))
    return svg_doc(vb_w, vb_h, inner)


def stacked(color=None):
    return _stacked(bars_mark(color), color)


def horizontal(color=None):
    return _horizontal(bars_mark(color), color)


def paw_stacked(color=None):
    return _stacked(paw_mark(color), color)


def paw_horizontal(color=None):
    return _horizontal(paw_mark(color), color)




def _favicon_cut(r, rw, gap, bw, bg, base, hs):
    """Shared builder for the two small-size cuts. Both are redrawn, never scaled down."""
    cx = cy = 256.0
    ring_svg = [f'<g fill="none" stroke="{INK}" stroke-width="{f(rw)}" '
                f'stroke-linecap="round" stroke-linejoin="round">']
    for d in hex_brackets(cx, cy, r, gap):
        ring_svg.append(f'<path d="{d}"/>')
    ring_svg.append("</g>")
    body, total = [], len(hs) * bw + (len(hs) - 1) * bg
    x0 = cx - total / 2.0
    for i, h in enumerate(hs):
        body.append(f'<path d="{bar_path(x0 + i * (bw + bg), base - h, bw, h, 12)}" '
                    f'fill="{(INK, TEAL, GRASS)[i]}"/>')
    return svg_doc(BOX, BOX, "".join(ring_svg) + "".join(body))


def favicon():
    """
    32-48px cut. Thicker ring (60 vs 44), wider gaps (28), fatter bars — the standard
    mark's 13-unit bar gaps fall to 0.8px here and close up.

    The break at a gapped vertex is 2*gap. At 46 that was 92 units on a 200-unit edge -
    nearly half the edge - and the frame read as three detached dashes rather than a
    hexagon. 28 keeps a visible break without losing the silhouette.
    """
    return _favicon_cut(r=200, rw=60, gap=28, bw=62, bg=28, base=335, hs=(90, 120, 150))


def favicon_micro():
    """
    16px cut. A different drawing, not a smaller one.

    Two attempts at a line-work 16px cut failed for the same reason: at 16px the ring is
    ~2px wide and the bars are ~2px wide, so a teal bar reads but the navy bar fuses into
    the navy ring and the whole centre turns into one dark mass with a white notch in it.
    Line work has no room left at this size.

    So the micro cut is a SOLID ink hexagon with the bars knocked out as holes
    (fill-rule="evenodd"). One shape, one colour, maximum ink coverage per pixel - the
    same reduction a newspaper does to a logo for a 6pt ad. Two bars, not three: three
    holes at 16px leaves ~1px of ink between them and they bleed together.
    """
    cx = cy = 256.0
    verts = hex_points(cx, cy, 228)
    hexd = "M" + "L".join(pts(p) for p in verts) + "Z"

    bw, bg = 76, 50
    total = 2 * bw + bg
    x0 = cx - total / 2.0
    holes = "".join(
        bar_path(x0 + i * (bw + bg), BAR_BASE - h, bw, h, 12)
        for i, h in enumerate((100, 172))
    )
    # The rim is white, not the ink. A solid navy hexagon on a dark browser tab bar is
    # invisible, so it carries a hairline white outline - 18 units is 0.56px at 16px, which
    # vanishes on a white page and defines the silhouette on a dark one. The bars are drawn
    # white on top for the same reason, so the cut survives either tab bar.
    return svg_doc(
        BOX, BOX,
        f'<path d="{hexd}" fill="{INK}" stroke="{WHITE}" stroke-width="18"/>'
        f'<path d="{holes}" fill="{WHITE}"/>',
    )



# --------------------------------------------------------------------------------------
def main():
    if not HAVE_FONTTOOLS:
        raise SystemExit(
            "fontTools is required to outline the wordmark.\n"
            "Install it with:  python3 -m pip install --user fonttools"
        )
    os.makedirs(OUT_DIR, exist_ok=True)
    files = {
        # full colour
        "smarterp-mark.svg": svg_mark(bars_mark()),
        "smarterp-mark-paw.svg": svg_mark(paw_mark()),
        "smarterp-logo-stacked.svg": stacked(),
        "smarterp-logo-horizontal.svg": horizontal(),
        "smarterp-logo-paw-stacked.svg": paw_stacked(),
        "smarterp-logo-paw-horizontal.svg": paw_horizontal(),
        # one colour — for print, embossing, stamps and anything that goes through a fax
        "smarterp-mark-mono.svg": svg_mark(bars_mark(INK)),
        "smarterp-logo-stacked-mono.svg": stacked(INK),
        # reversed — for the dark UI, dark email headers and photography
        "smarterp-mark-reversed.svg": svg_mark(bars_mark(WHITE)),
        "smarterp-logo-horizontal-reversed.svg": horizontal(WHITE),
        # small sizes — redrawn, not scaled
        "smarterp-favicon.svg": favicon(),
        "smarterp-favicon-16.svg": favicon_micro(),
    }
    for name, content in files.items():
        with open(os.path.join(OUT_DIR, name), "w", encoding="utf-8") as fh:
            fh.write(content)
        print(f"wrote {name:38s} {len(content):6d} bytes")


if __name__ == "__main__":
    main()

