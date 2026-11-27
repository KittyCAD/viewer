import * as THREE from 'three'
import { collectTextNotes } from './annotation-recovery'
import type { EvaluatedTextNote } from './annotation-recovery'
import { engineFontScale } from './annotation-layout'
import type { Point } from './annotation-layout'

interface NativeAnnotation {
  offset: Point
  leaderScale: number
}
export interface AnnotationParameters {
  byFeature: ReadonlyMap<string, readonly NativeAnnotation[]>
  textNotes?: readonly EvaluatedTextNote[]
  edgeOwners: ReadonlyMap<string, string>
}

/** Compare the rendered scene with executed, visible annotation artifacts.
 * Older engines can silently omit entire MBD variants while exporting solids.
 */
export function annotationCoverageWarning(operations: unknown, graph: unknown, rendered: number): string | undefined {
  const visible = visibleAnnotationIds(operations, graph)
  return visible.size > rendered
    ? `Warning: ${visible.size - rendered} GD&T annotations missing from the rendered scene (${visible.size} expected, ${rendered} rendered).`
    : undefined
}

function visibleAnnotationIds(operations: unknown, graph: unknown) {
  const visible = new Set(Object.entries(record(graph) ?? {})
    .filter(([, artifact]) => record(artifact)?.type === 'gdtAnnotation').map(([id]) => id))
  const hide = (value: unknown) => {
    const item = record(value)
    if (item?.type === 'Array') {
      for (const child of array(item.value)) hide(child)
    } else if (item?.type === 'GdtAnnotation' && typeof item.artifact_id === 'string') {
      visible.delete(item.artifact_id)
    }
  }
  for (const calls of Object.values(record(operations) ?? {})) {
    for (const raw of array(calls)) {
      const call = record(raw)
      if (call?.type === 'StdLibCall' && call.name === 'hide') {
        hide(record(call.unlabeledArg)?.value)
      }
    }
  }
  return visible
}

/** Evaluated arguments recover offsets which bridge/src/export.rs currently drops.
 * Join these to glTF feature UUIDs, never to export order or source-code text.
 */
export function collectAnnotationParameters(operations: unknown, graph: unknown): AnnotationParameters {
  const parameters = new Map<string, NativeAnnotation[]>()
  const artifacts = record(graph) ?? {}
  const edgeOwners = new Map<string, string>()
  for (const [id, raw] of Object.entries(artifacts)) {
    const artifact = record(raw)
    const owner = artifact?.type === 'segment' ? artifact.pathId
      : artifact?.type === 'sweepEdge' && typeof artifact.sweepId === 'string' ? record(artifacts[artifact.sweepId])?.pathId : undefined
    if (typeof owner === 'string') edgeOwners.set(id, owner)
  }
  const faceId = (value: unknown) => {
    const id = record(value)?.artifact_id
    return typeof id === 'string' ? record(artifacts[id])?.surfaceId ?? id : undefined
  }
  const kinds: Record<string, string> = { profileSurface: 'surfaceProfile', profileLine: 'lineProfile' }
  for (const calls of Object.values(record(operations) ?? {})) {
    for (const raw of array(calls)) {
      const call = record(raw)
      if (call?.type !== 'StdLibCall' || typeof call.name !== 'string' || !call.name.startsWith('gdt::')) continue
      const name = call.name.slice(5)
      if (['annotation', 'distance'].includes(name)) continue
      const args = record(call.labeledArgs)
      const positions = array(record(record(args?.framePosition)?.value)?.value)
      const x = positions.length ? length(positions[0]) : 0.1
      const y = positions.length ? length(positions[1]) : 0.1
      if (x === undefined || y === undefined) continue
      const leader = record(record(args?.leaderScale)?.value)?.value
      const kind = name === 'datum' ? `datum:${record(record(args?.name)?.value)?.value}`
        : name === 'profile' ? args?.edges ? 'lineProfile' : 'surfaceProfile' : kinds[name] ?? name
      if (name === 'note') {
        const text = record(record(args?.note)?.value)?.value
        if (typeof text === 'string') parameters.set(`note:${text}`, [{ offset: [x, y], leaderScale: 1 }])
        continue
      }
      const targets = new Set<string>()
      const faces = record(record(args?.faces)?.value)
      for (const value of faces?.type === 'Array' ? array(faces.value) : [record(args?.face)?.value]) {
        const id = faceId(value)
        if (typeof id === 'string') targets.add(id)
      }
      for (const edge of array(record(record(args?.edges)?.value)?.value)) {
        const id = record(edge)?.artifact_id
        if (typeof id === 'string') targets.add(`edge:${id}`)
        const sideFaces = array(record(record(record(edge)?.value)?.sideFaces)?.value).map(faceId)
        if (sideFaces.length !== 2 || sideFaces.some(id => typeof id !== 'string')) continue
        for (const [edgeId, raw] of Object.entries(artifacts)) {
          const surfaces = array(record(raw)?.commonSurfaceIds)
          if (sideFaces.every(id => surfaces.includes(id))) targets.add(`edge:${edgeId}`)
        }
      }
      for (const target of targets) {
        const key = `${target}/${kind}`
        const entries = parameters.get(key) ?? []
        entries.push({ offset: [x, y], leaderScale: typeof leader === 'number' ? leader : 1 })
        parameters.set(key, entries)
      }
    }
  }
  return { byFeature: parameters, edgeOwners, textNotes: collectTextNotes(operations, graph, visibleAnnotationIds(operations, graph)) }
}

/** Normalize the engine's world-X/Y frame fields into a feature-local plane.
 * endpoints.cpp sets the plane's Z origin to leaderPos.z, preserving the missing
 * feature Z. Dimensions already use proper plane coordinates and stay as exported.
 */
export function prepareEngineAnnotation(jsonValue: unknown, nodeValue: unknown,
  overlay: Record<string, unknown>, parameters: AnnotationParameters) {
  const json = record(jsonValue), node = record(nodeValue)
  if (!json || record(json.asset)?.generator !== 'Zoo Geometry Engine' || !Array.isArray(node?.matrix)) return undefined
  const matrix = new THREE.Matrix4().fromArray(node.matrix)
  const block = record(array(overlay.textBlocks)[0])
  if (block && !block.pointer && parameters.byFeature.has(`note:${block.content}`)) {
    const corrected = structuredClone(overlay)
    corrected.textBlocks = [{ ...block, placement: { ...record(block.placement), attachment: 'west', vertical: 'top' } }]
    return { overlay: corrected, matrix }
  }
  const frame = record(array(overlay.frames)[0])
  const datumEntry = Object.entries(record(overlay.datums) ?? {})[0]
  const datum = record(datumEntry?.[1])
  const item = frame ?? datum
  if (!item) return undefined
  const pointer = record(item.pointer)
  const featureId = featureUuid(json, overlay.solid, pointer, parameters.edgeOwners)
  const kind = frame ? record(array(frame.tolerances)[0])?.characteristic : `datum:${datumEntry[0]}`
  const candidates = parameters.byFeature.get(`${featureId}/${kind}`)
  // The exporter has no annotation UUID. Do not guess between repeated calls on
  // the same feature with the same characteristic but different placement.
  if (!candidates || candidates.length !== 1) return undefined
  const native = candidates[0]
  const endpoint = pair(pointer?.endpoint)
  if (!endpoint) return undefined
  const height = record(record(overlay.extras)?.KITTYCAD)?.lineHeight
  if (typeof height !== 'number') return undefined
  const scale = engineFontScale(height)
  const direction = native.offset[0] < 0 ? -1 : 1
  const xaxis = new THREE.Vector3().setFromMatrixColumn(matrix, 0)
  const yaxis = new THREE.Vector3().setFromMatrixColumn(matrix, 1)
  const feature = new THREE.Vector3(endpoint[0], endpoint[1], matrix.elements[14])
  const [dx, dy] = native.offset
  // Simple datums omit the leader path, so the current export loses feature X/Y.
  if (datum && Math.abs(dx) < 1e-9) return undefined
  const landing: Point = [dx + direction * 15 * scale, dy]
  if (datum) {
    // Datum endpoints describe the landing, whereas frame endpoints describe the feature.
    feature.x -= xaxis.x * landing[0] + yaxis.x * dy
    feature.y -= xaxis.y * landing[0] + yaxis.y * dy
  }
  matrix.setPosition(feature)
  const corrected = structuredClone(overlay)
  const metadata = { ...record(record(corrected.extras)?.KITTYCAD), leaderScale: native.leaderScale }
  corrected.extras = { ...record(corrected.extras), KITTYCAD: metadata }
  if (frame) {
    corrected.frames = [{ ...frame,
      placement: { anchor: landing, attachment: direction < 0 ? 'east' : 'west' },
      pointer: { ...pointer, endpoint: [0, 0], extensionLine: undefined },
    }]
  } else {
    // setFeatureControl: leader landing, downward datum triangle, then a stem and boxed ID.
    const centerX = landing[0] + direction * 2 * scale
    const textScale = 0.15 * scale
    const trianglePadding = textScale * 0.83 * 36
    const triangleHeight = 2 * height - trianglePadding
    const labelY = dy + 2 * trianglePadding - 2 * height - 10 * scale
    corrected.datums = { [datumEntry[0]]: { ...datum,
      placement: { anchor: [centerX, labelY], attachment: 'north' },
      pointer: { ...pointer, endpoint: [centerX, dy + trianglePadding - triangleHeight],
        extensionLine: [[0, 0], [dx, dy], landing] },
      extras: { nativeDatum: true },
    } }
  }
  return { overlay: corrected, matrix }
}

export function featureUuid(json: Record<string, unknown>, solidIndex: unknown,
  pointer: Record<string, unknown> | undefined, edgeOwners: ReadonlyMap<string, string>) {
  if (typeof pointer?.index !== 'number' || !Number.isInteger(pointer.index) || pointer.index < 0 || typeof solidIndex !== 'number') return undefined
  const brep = record(record(json.extensions)?.KITTYCAD_boundary_representation)
  const solid = record(array(brep?.solids)[solidIndex])
  const faces = array(solid?.shells).flatMap(reference => {
    const index = array(reference)[0]
    return typeof index === 'number' ? array(record(array(brep?.shells)[index])?.faces) : []
  })
  if (pointer.aspect === 'face') {
    const index = array(faces[pointer.index])[0]
    const face = typeof index === 'number' ? record(array(brep?.faces)[index]) : undefined
    return record(record(face?.extras)?.KITTYCAD)?.uuid
  }
  if (pointer.aspect !== 'edge') return undefined
  const owner = record(record(solid?.extras)?.KITTYCAD)?.uuid
  if (typeof owner !== 'string') return undefined
  const edges = array(brep?.edges)
  const uuid = (edge: unknown) => record(record(record(edge)?.extras)?.KITTYCAD)?.uuid
  // make_brep exports edges in engine index order, grouped by solid. Include
  // seam edges absent from face loops; compressing loop references changes indices.
  // An incomplete ownership map would compress the solid-local edge indices.
  // Keep the exported placement when any edge's owner cannot be established.
  if (edges.some(edge => {
    const id = uuid(edge)
    return typeof id !== 'string' || !edgeOwners.has(id)
  })) return undefined
  const owned = edges.filter(edge => {
    const id = uuid(edge)
    return typeof id === 'string' && edgeOwners.get(id) === owner
  })
  const id = uuid(owned[pointer.index])
  return typeof id === 'string' ? `edge:${id}` : undefined
}

const meters: Record<string, number> = { mm: 0.001, cm: 0.01, m: 1, in: 0.0254, ft: 0.3048, yd: 0.9144, um: 1e-6 }
function length(value: unknown): number | undefined {
  const v = record(value), type = record(record(v?.ty)?.value)
  const unit = type?.type === 'Length' && typeof type.value === 'string' ? meters[type.value] : undefined
  return typeof v?.value === 'number' && unit !== undefined ? v.value * unit : undefined
}
function pair(value: unknown): Point | undefined {
  return Array.isArray(value) && value.length === 2 && value.every(x => typeof x === 'number' && Number.isFinite(x)) ? [value[0], value[1]] : undefined
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
function array(value: unknown): unknown[] { return Array.isArray(value) ? value : [] }
