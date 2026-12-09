"""Generate the dashboard's CJK WOFF2 from an upstream Noto Sans SC TTF."""

from pathlib import Path
import re
import sys

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont


root = Path(__file__).resolve().parent.parent
source, destination = map(Path, sys.argv[1:])
ui_files = [*root.glob("*.html"), *root.glob("*.js"), root / "monitor.mjs"]
chinese = re.compile(r"[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff01-\uff60\U00020000-\U000323af]")
characters = {ord(c) for file in ui_files for c in chinese.findall(file.read_text(encoding="utf-8"))}

with TTFont(source, recalcTimestamp=False) as font:
    missing = characters.difference(font.getBestCmap())
    if missing:
        raise ValueError("Missing interface characters: " + " ".join(f"U+{c:04X}" for c in sorted(missing)))

    options = subset.Options()
    options.name_IDs = ["*"]
    glyphs = subset.Subsetter(options=options)
    glyphs.populate(unicodes=characters)
    glyphs.subset(font)
    instantiateVariableFont(font, {"wght": (400, 700)}, inplace=True, updateFontNames=True)

    for record in font["name"].names:
        if record.nameID in {1, 3, 4, 6, 16, 18, 21, 25} or record.nameID >= 256:
            name = record.toUnicode()
            record.string = name.replace("Noto Sans SC", "Topaz CJK").replace("NotoSansSC", "TopazCJK")
    font.flavor = "woff2"
    font.save(destination)

print(f"{len(characters)} interface characters, {destination.stat().st_size:,} bytes")
