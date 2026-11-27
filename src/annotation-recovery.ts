import * as THREE from 'three'
import { sampleBrepCurve } from './brep-curves'
import type { Point } from './annotation-layout'

type Vector = [number, number, number]
export interface EvaluatedTextNote {
  id: string
  text: string
  feature: { aspect: 'face' | 'edge'; uuid: string }
  offset: Point
  height: number
  leaderScale: number
  xAxis: Vector
  yAxis: Vector
}

/** Read executed arguments, including imported code and computed strings/units.
 * Annotation artifacts are emitted in target order (faces, then edges). Source
 * ranges join artifacts to calls; text itself is never used as identity.
 */
export function collectTextNotes(operations: unknown, graph: unknown, visible: ReadonlySet<string>): EvaluatedTextNote[] {
  const artifacts = record(graph) ?? {}
  const annotations = new Map<string, string[]>()
  const planes = new Map<string, Record<string, unknown>[]>()
  for (const [id, raw] of Object.entries(artifacts)) {
    const artifact = record(raw)
    const key = rangeKey(record(artifact?.codeRef)?.range)
    if (!key) continue
    if (artifact?.type === 'gdtAnnotation') annotations.set(key, [...annotations.get(key) ?? [], id])
    const plane = record(artifact?.planeInfo)
    if (artifact?.type === 'plane' && plane) planes.set(key, [...planes.get(key) ?? [], plane])
  }
  const faceUuid = (value: unknown): string | undefined => {
    const id = record(value)?.artifact_id
    if (typeof id !== 'string') return undefined
    const surface = record(artifacts[id])?.surfaceId
    return typeof surface === 'string' ? surface : id
  }
  const notes: EvaluatedTextNote[] = []
  for (const calls of Object.values(record(operations) ?? {})) {
    for (const raw of array(calls)) {
      const call = record(raw)
      if (call?.type !== 'StdLibCall' || call.name !== 'gdt::annotation') continue
      const key = rangeKey(call.sourceRange)
      if (!key) continue
      const args = record(call.labeledArgs)
      const value = (name: string) => record(args?.[name])?.value
      const text = record(value('annotation'))?.value
      const targets: (EvaluatedTextNote['feature'] | undefined)[] = []
      for (const face of array(record(value('faces'))?.value)) {
        const uuid = faceUuid(face)
        targets.push(uuid ? { aspect: 'face', uuid } : undefined)
      }
      for (const edge of array(record(value('edges'))?.value)) {
        let uuid = record(edge)?.artifact_id
        const sides = array(record(record(record(edge)?.value)?.sideFaces)?.value).map(faceUuid)
        if (typeof uuid !== 'string' && sides.length === 2 && sides.every(Boolean)) {
          const matches = Object.entries(artifacts).filter(([, item]) => sides.every(id => array(record(item)?.commonSurfaceIds).includes(id)))
          if (matches.length === 1) uuid = matches[0][0]
        }
        targets.push(typeof uuid === 'string' ? { aspect: 'edge', uuid } : undefined)
      }
      const planeId = record(value('framePlane'))?.artifact_id
      const plane = planes.get(key)?.shift() ?? (typeof planeId === 'string' ? record(record(artifacts[planeId])?.planeInfo) : undefined)
      const xAxis = xyz(plane?.xAxis), yAxis = xyz(plane?.yAxis)
      const positions = array(record(value('framePosition'))?.value)
      const dx = positions.length ? length(positions[0]) : 0.1
      const dy = positions.length ? length(positions[1]) : 0.1
      const fontSize = value('fontSize') === undefined ? 0.01 : length(value('fontSize'))
      const scale = record(value('leaderScale'))?.value ?? 1
      for (const feature of targets) {
        const id = annotations.get(key)?.shift()
        if (!id || !visible.has(id) || !feature || typeof text !== 'string' || !xAxis || !yAxis || dx === undefined || dy === undefined ||
          fontSize === undefined || fontSize <= 0 || typeof scale !== 'number' || !Number.isFinite(scale)) continue
        notes.push({ id, text, feature, offset: [dx, dy], height: fontSize * 1.0125, leaderScale: scale, xAxis, yAxis })
      }
    }
  }
  return notes
}

/** Reconstruct omitted text using BREP coordinates and the evaluated frame.
 * Supports planar faces, complete cylindrical faces, and line/circle/NURBS
 * edges. Other surface domains are absent from the export: leave those missing
 * so coverage reporting remains visible.
 */
export function recoverTextNotes(jsonValue: unknown, notes: readonly EvaluatedTextNote[], solidMatrices: ReadonlyMap<number, THREE.Matrix4>) {
  const json = record(jsonValue)
  if (record(json?.asset)?.generator !== 'Zoo Geometry Engine') return []
  const brep = record(record(json?.extensions)?.KITTYCAD_boundary_representation)
  if (!brep) return []
  const edges = array(brep.edges).map(record)
  const faces = array(brep.faces).map(record)
  const curves = array(brep.curves3D).map(record)
  const uuid = (value: Record<string, unknown> | undefined) => record(record(value?.extras)?.KITTYCAD)?.uuid
  const owners = new Map<number, number>()
  array(brep.solids).forEach((solid, solidIndex) => {
    for (const shellRef of array(record(solid)?.shells)) {
      for (const faceRef of array(record(array(brep.shells)[index(shellRef) ?? -1])?.faces)) {
        const faceIndex = index(faceRef)
        if (faceIndex !== undefined) owners.set(faceIndex, solidIndex)
      }
    }
  })
  const faceEdges = (face: Record<string, unknown> | undefined) => array(face?.loops).flatMap(ref =>
    array(record(array(brep.loops)[index(ref) ?? -1])?.edges).flatMap(edgeRef => {
      const edgeIndex = index(edgeRef)
      return edgeIndex === undefined ? [] : [edgeIndex]
    }))
  const pointOnEdge = (edge: Record<string, unknown> | undefined) => {
    const curve = curves[index(edge?.curve) ?? -1]
    const t = pair(edge?.t)
    if (!curve || !t) return undefined
    if (curve.type === 'line') {
      const a = typeof edge?.start === 'number' ? vector(array(brep.vertices)[edge.start]) : undefined
      const b = typeof edge?.end === 'number' ? vector(array(brep.vertices)[edge.end]) : undefined
      return a && b ? a.add(b).multiplyScalar(0.5) : undefined
    }
    const mid = (t[0] + t[1]) / 2
    return sampleBrepCurve(curve, [mid, mid])[0]
  }
  const results: { id: string; feature: EvaluatedTextNote['feature']; overlay: Record<string, unknown>; matrix: THREE.Matrix4 }[] = []
  for (const note of notes) {
    let point: THREE.Vector3 | undefined
    let owner: number | undefined
    if (note.feature.aspect === 'edge') {
      const edgeIndex = edges.findIndex(edge => uuid(edge) === note.feature.uuid)
      if (edgeIndex < 0) continue
      point = pointOnEdge(edges[edgeIndex])
      const faceIndex = faces.findIndex(face => faceEdges(face).includes(edgeIndex))
      owner = owners.get(faceIndex)
    } else {
      const faceIndex = faces.findIndex(face => uuid(face) === note.feature.uuid)
      const face = faces[faceIndex]
      const surface = record(array(brep.surfaces)[index(face?.surface) ?? -1])
      if (surface?.type === 'cylinder') {
        const cylinder = record(surface.cylinder)
        const origin = vector(cylinder?.origin), xAxis = vector(cylinder?.xAxis)
        const radius = cylinder?.radius
        // A complete circular boundary establishes the full angular domain.
        // Partial cylindrical patches do not export their UV domain; leave
        // those missing rather than choose an arbitrary angle.
        const fullCircle = faceEdges(face).some(edgeIndex => {
          const edge = edges[edgeIndex], curve = curves[index(edge?.curve) ?? -1]
          const t = pair(edge?.t)
          return curve?.type === 'circle' && t && Math.abs(Math.abs(t[1] - t[0]) - 2 * Math.PI) < 1e-8
        })
        if (!origin || !xAxis || typeof radius !== 'number' || !fullCircle) continue
        point = origin.addScaledVector(xAxis, -radius)
      } else if (surface?.type === 'plane') {
        // Planes omit their domains in this extension. Recover the midpoint
        // of their trimmed UV bounds from the complete boundary curves.
        const plane = record(surface.plane)
        const origin = vector(plane?.origin), xAxis = vector(plane?.xAxis), yAxis = vector(plane?.yAxis)
        if (!origin || !xAxis || !yAxis) continue
        const bounds = new THREE.Box2()
        let complete = true
        for (const edgeIndex of faceEdges(face)) {
          const edge = edges[edgeIndex], curve = curves[index(edge?.curve) ?? -1]
          if (!curve) { complete = false; break }
          const endpoints = [edge?.start, edge?.end].flatMap(id => {
            const p = typeof id === 'number' ? vector(array(brep.vertices)[id]) : undefined
            return p ? [p] : []
          })
          const points = curve.type === 'line' ? endpoints : sampleBrepCurve(curve, edge?.t)
          if (!points.length) { complete = false; break }
          for (const p of points) {
            const offset = p.sub(origin)
            bounds.expandByPoint(new THREE.Vector2(offset.dot(xAxis), offset.dot(yAxis)))
          }
        }
        if (!complete || bounds.isEmpty()) continue
        const center = bounds.getCenter(new THREE.Vector2())
        point = origin.addScaledVector(xAxis, center.x).addScaledVector(yAxis, center.y)
      } else continue
      owner = owners.get(faceIndex)
    }
    if (!point || owner === undefined || !solidMatrices.has(owner)) continue
    point.applyMatrix4(solidMatrices.get(owner)!)
    // BREP coordinates already use glTF axes; evaluated frame axes use KCL axes.
    point.applyAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2)
    const xAxis = new THREE.Vector3(...note.xAxis), yAxis = new THREE.Vector3(...note.yAxis)
    const matrix = new THREE.Matrix4().makeBasis(xAxis, yAxis, xAxis.clone().cross(yAxis)).setPosition(point)
    const scale = note.height / 8.1
    const direction = note.offset[0] < 0 ? -1 : 1
    const [dx, dy] = note.offset
    const landing: Point = [dx + direction * 15 * scale, dy]
    results.push({ id: note.id, feature: note.feature, matrix, overlay: {
      textBlocks: [{ content: note.text, placement: { anchor: [landing[0] + direction * 2 * scale, dy], attachment: direction < 0 ? 'east' : 'west' },
        pointer: { endpoint: [0, 0], extensionLine: [[0, 0], [dx, dy], landing] } }],
      extras: { KITTYCAD: { lineHeight: note.height, leaderType: 'dot', leaderPointSize: 15.625 * note.leaderScale } },
    } })
  }
  return results
}

const meters: Record<string, number> = { mm: 0.001, cm: 0.01, m: 1, in: 0.0254, ft: 0.3048, yd: 0.9144, um: 1e-6 }
function length(value: unknown): number | undefined {
  const v = record(value), ty = record(record(v?.ty)?.value)
  const scale = ty?.type === 'Length' && typeof ty.value === 'string' ? meters[ty.value] : undefined
  return typeof v?.value === 'number' && scale !== undefined && Number.isFinite(v.value) ? v.value * scale : undefined
}
function xyz(value: unknown): Vector | undefined {
  const v = record(value)
  return v && [v.x, v.y, v.z].every(x => typeof x === 'number' && Number.isFinite(x)) ? [v.x as number, v.y as number, v.z as number] : undefined
}
function vector(value: unknown): THREE.Vector3 | undefined {
  return Array.isArray(value) && value.length === 3 && value.every(x => typeof x === 'number' && Number.isFinite(x)) ? new THREE.Vector3(...value as Vector) : undefined
}
function index(value: unknown): number | undefined { return Array.isArray(value) && Number.isInteger(value[0]) && value[0] >= 0 ? value[0] : undefined }
function rangeKey(value: unknown): string | undefined { return Array.isArray(value) && value.length === 3 && value.every(Number.isInteger) ? value.join('/') : undefined }
function pair(value: unknown): Point | undefined { return Array.isArray(value) && value.length === 2 && value.every(x => typeof x === 'number' && Number.isFinite(x)) ? [value[0], value[1]] : undefined }
function record(value: unknown): Record<string, unknown> | undefined { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined }
function array(value: unknown): unknown[] { return Array.isArray(value) ? value : [] }
