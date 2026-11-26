#!/usr/bin/env python3
"""Subset the Material Symbols Outlined variable font to the icons in src/icons.ts.

The full font is ~4 MB. Ligature closure would keep every icon spelled with
a-z, so first drop every GSUB ligature whose output is not one of our icons,
then subset. Requires: pip install fonttools brotli. Output is committed.
"""
import pathlib, re
from fontTools.ttLib import TTFont
from fontTools import subset

root = pathlib.Path(__file__).resolve().parent.parent
body = (root / "src/icons.ts").read_text().split("ICONS = [", 1)[1].split("]", 1)[0]
names = re.findall(r'"([a-z0-9_]+)"', body)
src = root.parent.parent / "node_modules/material-symbols/material-symbols-outlined.woff2"
out = root / "src/assets/material-symbols-subset.woff2"

font = TTFont(str(src))
cmap = font.getBestCmap()
glyph_of = {chr(c): g for c, g in cmap.items()}
wanted = set()
for n in names:
    wanted.add(tuple(glyph_of[ch] for ch in n))

kept = set()
for lookup in font["GSUB"].table.LookupList.Lookup:
    for st in lookup.SubTable:
        if st.LookupType == 7:
            st = st.ExtSubTable
        if getattr(st, "LookupType", None) != 4:
            continue
        for first, ligs in list(st.ligatures.items()):
            keep = [l for l in ligs if (first, *l.Component) in wanted]
            for l in keep:
                kept.add(l.LigGlyph)
            if keep:
                st.ligatures[first] = keep
            else:
                del st.ligatures[first]

opts = subset.Options()
opts.flavor = "woff2"
opts.layout_features = ["liga", "rlig", "calt", "ccmp"]
opts.hinting = False
opts.notdef_outline = True
sub = subset.Subsetter(opts)
sub.populate(text="abcdefghijklmnopqrstuvwxyz0123456789_ ", glyphs=sorted(kept))
sub.subset(font)
font.flavor = "woff2"
font.save(str(out))
print(f"{len(names)} icons, {len(kept)} ligature glyphs kept -> {out.relative_to(root)} ({out.stat().st_size} bytes)")
if len(kept) < len(names):
    raise SystemExit(f"missing ligatures for some icons (kept {len(kept)} of {len(names)})")
