"""Convert engine/resources/fonts/Y1452018-1Gjd0.ttf to Three.js outline data.

Requires fontTools. The font's copyright record declares it public domain for
personal and commercial use; retain that record in the generated data.
"""
import argparse
import json
from pathlib import Path
from fontTools.pens.basePen import BasePen
from fontTools.ttLib import TTFont


class OutlinePen(BasePen):
    def __init__(self, glyph_set):
        super().__init__(glyph_set)
        self.commands = []

    def emit(self, command, *points):
        self.commands.append(command)
        self.commands.extend(str(round(v, 3)) for point in points for v in point)

    def _moveTo(self, point):
        self.start = point
        self.emit('m', point)

    def _lineTo(self, point):
        self.emit('l', point)

    def _curveToOne(self, control1, control2, end):
        self.emit('b', end, control1, control2)

    def _qCurveToOne(self, control, end):
        self.emit('q', end, control)

    def _closePath(self):
        self.emit('l', self.start)


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('source', type=Path)
parser.add_argument('output', type=Path)
args = parser.parse_args()
font = TTFont(args.source)
glyph_set = font.getGlyphSet()
glyphs = {}
for codepoint, name in font.getBestCmap().items():
    pen = OutlinePen(glyph_set)
    glyph_set[name].draw(pen)
    glyph = font['glyf'][name]
    glyphs[chr(codepoint)] = dict(
        ha=font['hmtx'][name][0], x_min=getattr(glyph, 'xMin', 0),
        x_max=getattr(glyph, 'xMax', 0), o=' '.join(pen.commands),
    )
head, metrics, post = font['head'], font['hhea'], font['post']
cap = font['glyf'][font.getBestCmap()[ord('M')]]
result = dict(
    capHeight=cap.yMax - cap.yMin,
    glyphs=glyphs, familyName=font['name'].getDebugName(1),
    ascender=metrics.ascent, descender=metrics.descent,
    underlinePosition=post.underlinePosition, underlineThickness=post.underlineThickness,
    boundingBox=dict(yMin=head.yMin, xMin=head.xMin, yMax=head.yMax, xMax=head.xMax),
    resolution=head.unitsPerEm,
    original_font_information=dict(copyright=font['name'].getDebugName(0),
        source='KittyCAD/engine/resources/fonts/Y1452018-1Gjd0.ttf'),
)
args.output.write_text(json.dumps(result, ensure_ascii=True, separators=(',', ':')) + '\n')
