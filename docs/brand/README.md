# Smart ERP — brand assets

The logo for the pet-products ERP. The **master artwork is
[`source/SmartERP-Logo.png`](source/SmartERP-Logo.png)**, a 2000 × 2000 PNG supplied by the
customer. Everything else here — the mark, the lockup and every favicon size — is cut from
that one file by [`src/render_icons.py`](src/render_icons.py). Do not hand-edit or resize the
outputs; replace the master and re-run the script, so the sidebar logo and the tab icon
cannot drift apart.

```bash
python3 docs/brand/src/render_icons.py       # needs Pillow
open docs/brand/preview.html                 # the visual sheet
```

## What's in the box

| File | Use it for |
| --- | --- |
| `smarterp-logo.png` | **Default lockup** — mark above "Smart ERP" on white, 1200 px wide. Documents, letterhead, email signature, the brand sheet. |
| `smarterp-mark.png` | The mark alone, transparent, 512 px. Sidebar header, app icon, avatar. |
| `icon-512.png` | The mark on white, 512 px. PWA / manifest icon, store listing. |
| `apple-touch-icon.png` | The mark on white, 180 px. iOS home screen. |
| `favicon-32.png` · `favicon-16.png` · `favicon.ico` | Browser tabs. The `.ico` carries 16 + 32 + 48. |
| `source/SmartERP-Logo.png` | The master. Replace this to change the logo everywhere. |
| `preview.html` | The sheet. Open it in a browser to see everything at real size. |

Files the app actually loads are copied into `client/public/brand/` by the same script.
`smarterp-logo.png` stays here only: the app never loads it, and pushing 760 KB of unused
artwork into `public/` is 760 KB the first paint waits for.

## Palette

Sampled from the artwork, not invented.

| Token | Hex | Contrast on white | Job |
| --- | --- | --- | --- |
| Navy | `#0C2949` | 14.7 : 1 | The broken frame, the "S" bars, "Smart" |
| Teal | `#0C919F` | 3.8 : 1 | The right-hand frame run, two bars, "ERP" |
| Green | `#79AD37` | 2.7 : 1 | The top segment and one bar |
| Paper | `#FFFFFF` | — | Background |

Navy and teal clear the WCAG **3:1** graphics threshold; green does not (2.7 : 1). It is
legible in this design because it never appears alone — it is always touching navy — but do
not use green as the only colour of a small symbol, and do not put it on a mid-tone.

The three values also separate cleanly in greyscale, which is what keeps the mark readable on
a fax, a thermal label and a photocopied PO.

## Known gaps

These are real constraints of the artwork, not TODOs someone forgot.

1. **No vector master.** The source is raster. It is sharp at every size the app uses, and
   the Lanczos downscale is honest, but a print shop, an embroiderer and a sign maker all
   want SVG/EPS. The 2000 px master is large enough to trace cleanly — flat colours, no
   gradients — and that trace is the next job.
2. **No one-colour or reversed cut.** The logo is three colours with no mono version, so
   there is nothing to put on solid ink, on a dark email header or over a photograph. The
   white plate in the sidebar is the workaround inside the app; print and email still need a
   traced mono cut.
3. **16 px is mush.** The mark is four bars inside a broken hexagon; at 16 px the bars are
   about a pixel each. It reads as "a navy and green blob" and nothing more. If the tab icon
   matters, it needs a hand-drawn 16 px reduction that drops the bars.

None of these matter inside the app. All three matter the first time someone asks for the
logo for a banner or a t-shirt.

## Clear space, minimum sizes

- **Clear space:** keep a margin of at least the height of the "S" on all sides. Nothing —
  no rule, no border, no neighbouring logo — enters that band.
- **Minimum size, lockup:** 120 px wide on screen, 30 mm in print.
- **Minimum size, mark:** 24 px. Below that use `favicon-32.png` / `favicon-16.png`, and
  accept that it is a silhouette at 16 px.
- Never place the mark on a busy photo. There is no reversed cut yet, so put a white or navy
  field behind it instead.

## Do not

- Do not stretch, outline, add a shadow, a glow or a gradient. The mark is flat on purpose.
- Do not recolour individual bars — the three colours are one story, not three accents.
- Do not re-space or re-set the wordmark: it is part of the raster master. If the logo needs
  to change, get a new master.
- Do not put the colour mark straight on a dark background. Put it on white (the sidebar
  plate) or on navy.

## Naming

`Smart ERP`, two words, caps on `ERP` — this matches `BRAND_NAME` in
`client/src/config/branding.ts`, which the receipt, PDF and print window already read from.
The domain `www.smarterp.com` stays one word; that is a domain, not the wordmark.

## Where the app uses it

`docs/brand/` holds the master and the full-size assets. The app loads its own copies from
`client/public/brand/`, which Vite serves from the site root (`vite.config.ts` sets
`root: client/`, so `client/public/brand/x.png` is served at `/brand/x.png`).

Currently wired up:

- `client/index.html` — `<link rel="icon">` for the 32 and 16 PNGs, `favicon.ico` as the
  fallback, `apple-touch-icon`, and `theme-color: #0B2A47` so mobile browser chrome matches
  the ink.
- `client/src/components/Layout/Sidebar.tsx` — the mark in the sidebar header, always the
  full-colour PNG. Its navy frame is dark enough to vanish on the near-black dark sidebar, so
  the logo sits on a white `rounded-md` plate: a brand badge on dark, invisible on light. The
  mark is transparent, so the plate is what stops the navy disappearing.
- `client/src/config/branding.ts` — `BRAND_LOGO_MARK`, and the header reads `BRAND_NAME`
  instead of a hard-coded string.

**What was removed.** The previous brand folder held a hand-generated SVG system
(`generate_brand.py` → 12 SVGs: mark, lockups, paw variant, mono and reversed cuts, redrawn
favicons). That set drew a *different* logo, so it was deleted rather than left beside the
real one — two logos in a brand folder is how the wrong one ends up on a document. It is
still in git history at commit `14c5cb3b` if the code is ever wanted back.

To change the logo: replace the master and re-run the script.

```bash
cp "new-logo.png" docs/brand/source/SmartERP-Logo.png
python3 docs/brand/src/render_icons.py
```

The script finds the wordmark itself (the widest blank band in the lower half of the lockup),
so a re-export with different leading does not break it. Never edit the copies in
`client/public/brand/` — they are build output and the next run overwrites them.

## Licence

The logo is the customer's own artwork. No third-party fonts or assets are bundled here any
more: the previous build shipped Montserrat Bold under the SIL Open Font License to outline
the wordmark, and that font went with the SVG system.
