import * as THREE from 'three'
import { FontLoader } from 'three/examples/jsm/loaders/FontLoader.js'
import fontData from './assets/mbd-font.json'

// Source: engine/scene/model/annotation.cpp, utils/mbdutils.{h,cpp}.
// Metadata coordinates and lengths are meters; the engine's default drawing unit is mm.
export type Point = [number, number]
export interface AnnotationLabel {
  text: string
  position: Point
  height: number
  horizontal: 'left' | 'center' | 'right'
  vertical: 'top' | 'center' | 'bottom'
}
export interface AnnotationArrow { tip: Point; tail: Point; scale: number; datum?: boolean }
export interface AnnotationLayout {
  segments: [Point, Point][]
  arrows: AnnotationArrow[]
  dots: { position: Point; size: number }[]
  labels: AnnotationLabel[]
}

const font = new FontLoader().parse(fontData)
// Preserve the engine's actual glyph outlines and advances, including its
// zero-advance backward-underlining glyphs for feature-control-frame boxes.
const capHeight = fontData.capHeight
const glyph = (code: number) => String.fromCharCode(code)
const s = {
  boxStart: glyph(123), bar: glyph(124), boxEnd: glyph(125),
  letterUnderline: glyph(95), numericUnderline: glyph(96), punctuationUnderline: glyph(92),
  modifierUnderline: glyph(126), quarterSpace: glyph(237), eighthSpace: glyph(238), plusMinus: glyph(177),
}
const characteristics: Record<string, number> = {
  angularity: 178, cylindricity: 179, circularity: 180, concentricity: 181,
  straightness: 182, parallelism: 183, flatness: 184, lineProfile: 185,
  surfaceProfile: 186, symmetry: 187, perpendicularity: 188, runout: 189,
  totalRunout: 190, position: 191,
}
const measurements: Record<string, number> = {
  diameter: 216, radius: 217, sphericalRadius: 218, sphericalDiameter: 219,
}
const modifiers: Record<string, number> = {
  FreeState: 197, Independency: 200, LeastMaterialCondition: 203,
  MaximumMaterialCondition: 204, ProjectedToleranceZone: 206, TangentPlane: 210,
  UnequallyDisplacedProfile: 211,
}

export function annotationTextGeometry(text: string, height: number): THREE.ShapeGeometry {
  const safeText = Array.from(text, char => font.data.glyphs[char] || char === '\n' ? char : '?').join('')
  const geometry = new THREE.ShapeGeometry(font.generateShapes(safeText, height * fontData.resolution / capHeight), 6)
  geometry.computeBoundingBox()
  return geometry
}

function textWidth(text: string, height: number): number {
  const geometry = annotationTextGeometry(text, height)
  const width = geometry.boundingBox?.getSize(new THREE.Vector3()).x ?? 0
  geometry.dispose()
  return width
}

// Utils::MBD::formatTolerance: fixed precision, optional leading zero and box bars.
function formatTolerance(value: number, precision: number, bars = false): string {
  let text = (value * 1000).toFixed(precision)
  if (value !== 0 && Math.abs(value * 1000) < 1 && precision > 0) text = text.replace(/^(-?)0\./, '$1.')
  if (bars) text = Array.from(text, char => char + (/\d/.test(char) ? s.numericUnderline : s.punctuationUnderline)).join('')
  return text
}

function valueText(value: unknown, precision: number): string {
  const data = requiredRecord(value, 'value')
  const number = (v: unknown) => (finite(v, 'dimension') * 1000).toFixed(3)
  if (data.nominal) return number(requiredRecord(data.nominal, 'nominal value').value)
  if (data.symmetric) {
    const v = requiredRecord(data.symmetric, 'symmetric value')
    return number(v.baseline) + s.quarterSpace + s.plusMinus + s.quarterSpace + formatTolerance(finite(v.maxDeviation, 'deviation'), precision)
  }
  if (data.explicit) {
    const v = requiredRecord(data.explicit, 'explicit value')
    return number(v.min) + '-' + number(v.max)
  }
  if (data.bilateral) {
    const v = requiredRecord(data.bilateral, 'bilateral value')
    return number(v.baseline) + ' -' + formatTolerance(finite(v.min, 'lower deviation'), precision) + ' +' + formatTolerance(finite(v.max, 'upper deviation'), precision)
  }
  throw new Error('Unsupported GD&T value')
}

function symbol(value: unknown, symbols: Record<string, number>): string {
  if (value == null) return ''
  if (typeof value !== 'string' || symbols[value] === undefined) throw new Error(`Unsupported GD&T symbol: ${String(value)}`)
  return glyph(symbols[value])
}

export function layoutOverlay(value: unknown): AnnotationLayout {
  const overlay = requiredRecord(value, 'overlay')
  if (array(overlay.targets).length) throw new Error('GD&T datum target rendering is not supported')
  const metadata = record(record(overlay.extras)?.KITTYCAD)
  const height = metadata?.lineHeight === undefined ? 0.005 : finite(metadata.lineHeight, 'line height')
  if (height <= 0) throw new Error('GD&T line height must be positive')
  const precision = Math.max(0, Math.min(9, Math.trunc(typeof metadata?.precision === 'number' ? metadata.precision - 3 : 3)))
  const layout: AnnotationLayout = { segments: [], arrows: [], dots: [], labels: [] }
  const leaderScale = typeof metadata?.leaderScale === 'number' ? metadata.leaderScale : undefined
  for (const frame of records(overlay.frames)) layoutFrame(layout, frame, height, precision, leaderScale)
  for (const [id, datum] of Object.entries(record(overlay.datums) ?? {})) layoutDatum(layout, id, requiredRecord(datum, 'datum'), height, leaderScale)
  for (const dimension of records(overlay.dimensions)) layoutDimension(layout, dimension, height, precision)
  for (const block of records(overlay.textBlocks)) {
    const placement = requiredRecord(block.placement, 'text placement')
    if (typeof block.content !== 'string') throw new Error('GD&T note has no text')
    const anchor = point(placement.anchor)
    const left = placement.attachment !== 'east'
    label(layout, block.content, anchor, height, placement.attachment === 'center' ? 'center' : left ? 'left' : 'right', placement.vertical === 'top' ? 'top' : 'center')
    const pointer = record(block.pointer)
    const endpoint = pointer?.endpoint
    const path = array(pointer?.extensionLine).map(point)
    if (endpoint && path.length > 1) {
      const tip = point(endpoint)
      if (metadata?.leaderType === 'dot') {
        layout.dots.push({ position: tip, size: finite(metadata.leaderPointSize, 'leader point size') })
      } else if (metadata?.leaderType !== 'none') {
        layout.arrows.push({ tip, tail: path[1], scale: metadata?.leaderArrowScale === undefined
          ? 5 * fontScale(height) : finite(metadata.leaderArrowScale, 'leader arrow scale') })
      }
    } else if (endpoint) leader(layout, point(endpoint), anchor, height, left, leaderScale)
    extension(layout, block.pointer)
  }
  return layout
}

function label(layout: AnnotationLayout, text: string, position: Point, height: number,
  horizontal: AnnotationLabel['horizontal'] = 'center', vertical: AnnotationLabel['vertical'] = 'center') {
  layout.labels.push({ text, position, height, horizontal, vertical })
}

// setFeatureControl's leader, horizontal landing and text padding. The export
// supplies the landing anchor; it already includes the engine's 15*fontScale offset.
function leader(layout: AnnotationLayout, tip: Point, anchor: Point, height: number, left: boolean, leaderScale?: number) {
  const direction = left ? 1 : -1
  const elbow: Point = [anchor[0] - direction * 15 * fontScale(height), anchor[1]]
  layout.segments.push([tip, elbow], [elbow, anchor])
  if (leaderScale === undefined) layout.arrows.push({ tip, tail: elbow, scale: 5 * fontScale(height) })
  else layout.dots.push({ position: tip, size: 15.625 * leaderScale })
}

function layoutFrame(layout: AnnotationLayout, frame: Record<string, unknown>, height: number, precision: number, leaderScale?: number) {
  const placement = requiredRecord(frame.placement, 'frame placement')
  const anchor = point(placement.anchor)
  const left = placement.attachment !== 'east'
  const lines = records(frame.tolerances).map(tolerance => {
    const value = requiredRecord(requiredRecord(tolerance.value, 'tolerance value').nominal, 'nominal tolerance').value
    let text = s.boxStart + symbol(tolerance.characteristic ?? frame.group, characteristics) + s.letterUnderline + s.bar
    const measurement = symbol(tolerance.measurement, measurements)
    if (measurement) text += measurement + s.letterUnderline
    text += formatTolerance(finite(value, 'tolerance'), precision, true)
    for (const modifier of array(tolerance.modifiers)) text += symbol(modifier, modifiers) + s.modifierUnderline
    for (const feature of records(tolerance.features)) {
      text += s.bar
      for (const reference of records(feature.references)) {
        if (typeof reference.id !== 'string') throw new Error('GD&T datum reference has no label')
        text += reference.id + s.letterUnderline
        for (const modifier of array(reference.modifiers)) text += symbol(modifier, modifiers) + s.modifierUnderline
      }
    }
    return text + s.boxEnd
  })
  const padding = 2 * fontScale(height)
  label(layout, lines.join('\n'), [anchor[0] + (left ? padding : -padding), anchor[1]], height, left ? 'left' : 'right')
  const endpoint = record(frame.pointer)?.endpoint
  if (endpoint) leader(layout, point(endpoint), anchor, height, left, leaderScale)
  extension(layout, frame.pointer)
}

function layoutDatum(layout: AnnotationLayout, id: string, datum: Record<string, unknown>, height: number, leaderScale?: number) {
  const placement = requiredRecord(datum.placement, 'datum placement')
  const anchor = point(placement.anchor)
  const text = s.boxStart + s.eighthSpace + id + s.letterUnderline + s.eighthSpace + s.boxEnd
  const attachment = placement.attachment
  label(layout, text, anchor, height,
    attachment === 'west' ? 'left' : attachment === 'east' ? 'right' : 'center',
    attachment === 'north' ? 'top' : attachment === 'south' ? 'bottom' : 'center')
  const endpoint = record(datum.pointer)?.endpoint
  if (endpoint) {
    const tip = point(endpoint)
    layout.segments.push([anchor, tip])
    const native = record(datum.extras)?.nativeDatum === true
    layout.arrows.push({ tip, tail: native ? [tip[0], tip[1] + height] : anchor, scale: height, datum: true })
    if (native && leaderScale !== undefined) layout.dots.push({ position: [0, 0], size: 15.625 * leaderScale })
  }
  extension(layout, datum.pointer)
}

// Port of Annotation::setDimensions. Endpoints and setback extension polylines
// come from glTF; text widths, text gaps, inside/outside arrows and placement are
// computed here, following the engine, rather than copied from its visual mesh.
function layoutDimension(layout: AnnotationLayout, dimension: Record<string, unknown>, height: number, precision: number) {
  const from = point(requiredRecord(dimension.from, 'dimension start').endpoint)
  const to = point(requiredRecord(dimension.to, 'dimension end').endpoint)
  const center = point(requiredRecord(dimension.placement, 'dimension placement').anchor)
  const axis = new THREE.Vector2(to[0] - from[0], to[1] - from[1])
  const length = axis.length()
  if (length < 1e-12) throw new Error('GD&T dimension endpoints coincide')
  axis.divideScalar(length)
  const text = symbol(dimension.measurement, measurements) + valueText(dimension.value, precision)
  const width = textWidth(text, height)
  const padding = 2 * fontScale(height)
  const linePadding = 10 * fontScale(height)
  const arrowScale = 5 * fontScale(height)
  const along = (p: Point) => p[0] * axis.x + p[1] * axis.y
  const move = (p: Point, distance: number): Point => [p[0] + axis.x * distance, p[1] + axis.y * distance]
  const leftEdge = along(center) - width / 2 - 2 * padding - linePadding
  const rightEdge = along(center) + width / 2 + 2 * padding + linePadding
  let position = center
  if (leftEdge < along(from) || rightEdge > along(to)) {
    let startOffset = 0
    let endOffset = 0
    const fullWidth = width / 2 + linePadding + 2 * arrowScale
    if (leftEdge < along(from)) {
      startOffset = leftEdge - along(from)
      position = move(from, -fullWidth + startOffset)
    } else {
      endOffset = rightEdge - along(to)
      position = move(to, fullWidth + endOffset)
    }
    const start = move(from, -4 * arrowScale + startOffset)
    const end = move(to, 4 * arrowScale + endOffset)
    layout.segments.push([start, from], [end, to])
    layout.arrows.push({ tip: from, tail: start, scale: arrowScale }, { tip: to, tail: end, scale: arrowScale })
  } else {
    // Engine labels remain horizontal in their annotation plane. Split the line
    // outside their full horizontal bounds, also for near-vertical dimensions.
    const projectedHalfWidth = Math.abs(axis.x) * width / 2 + Math.abs(axis.y) * height / 2 + padding
    const before = move(center, -projectedHalfWidth)
    const after = move(center, projectedHalfWidth)
    layout.segments.push([from, before], [after, to])
    layout.arrows.push({ tip: from, tail: before, scale: arrowScale }, { tip: to, tail: after, scale: arrowScale })
  }
  label(layout, text, position, height)
  extension(layout, dimension.from)
  extension(layout, dimension.to)
}

// KCL gdt.rs uses 36pt, doubled at 96 DPI, with 4px
// padding. Recover the scale in scene meters from the exported line height.
const fontPixels = Math.round((fontData.ascender - fontData.descender) / fontData.resolution * 72 * 96 / 72) + 4
export function engineFontScale(height: number) { return height / (0.5 * 0.03 * 5 * fontPixels) }
const fontScale = engineFontScale

function extension(layout: AnnotationLayout, value: unknown) {
  const points = array(record(value)?.extensionLine).map(point)
  for (let i = 1; i < points.length; i++) layout.segments.push([points[i - 1], points[i]])
}
function point(value: unknown): Point {
  if (!Array.isArray(value) || value.length !== 2) throw new Error('Missing GD&T plane point')
  return [finite(value[0], 'point'), finite(value[1], 'point')]
}
function finite(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`Invalid GD&T ${field}`)
  return value
}
function requiredRecord(value: unknown, field: string): Record<string, unknown> {
  const result = record(value)
  if (!result) throw new Error(`Missing GD&T ${field}`)
  return result
}
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
function array(value: unknown): unknown[] { return Array.isArray(value) ? value : [] }
function records(value: unknown): Record<string, unknown>[] { return array(value).map(item => requiredRecord(item, 'item')) }
