import * as THREE from 'three'
import { calcBSplinePoint } from 'three/examples/jsm/curves/NURBSUtils.js'

export function sampleBrepCurve(curve: Record<string, unknown>, intervalValue: unknown): THREE.Vector3[] {
  const interval = numberTuple(intervalValue, 2) ?? [0, 1]
  const [start, end] = interval
  const type = curve.type
  const geometry = typeof type === 'string' && isRecord(curve[type]) ? curve[type] : undefined
  if (!geometry) return []

  if (type === 'line') {
    const origin = vector3(geometry.origin) ?? new THREE.Vector3()
    const direction = vector3(geometry.direction)
    if (!direction) return []
    return [origin.clone().addScaledVector(direction, start), origin.clone().addScaledVector(direction, end)]
  }

  if (type === 'circle') {
    const origin = vector3(geometry.origin) ?? new THREE.Vector3()
    const xAxis = vector3(geometry.xAxis) ?? new THREE.Vector3(1, 0, 0)
    const yAxis = vector3(geometry.yAxis) ?? new THREE.Vector3(0, 1, 0)
    if (typeof geometry.radius !== 'number') return []
    const count = Math.max(8, Math.ceil(Math.abs(end - start) / (Math.PI * 2) * 64))
    return Array.from({ length: count + 1 }, (_, index) => {
      const t = THREE.MathUtils.lerp(start, end, index / count)
      return origin
        .clone()
        .addScaledVector(xAxis, geometry.radius as number * Math.cos(t))
        .addScaledVector(yAxis, geometry.radius as number * Math.sin(t))
    })
  }

  if (type === 'nurbs') {
    const order = geometry.order
    const knots = numberArray(geometry.knotVector)
    const points = Array.isArray(geometry.controlPoints) ? geometry.controlPoints : []
    const weights = numberArray(geometry.weights)
    if (typeof order !== 'number' || order < 2 || knots.length === 0 || points.length === 0) return []
    const controls = points.flatMap((point, index) => {
      const xyz = numberTuple(point, 3)
      return xyz ? [new THREE.Vector4(xyz[0], xyz[1], xyz[2], weights[index] ?? 1)] : []
    })
    if (controls.length !== points.length) return []
    try {
      return Array.from({ length: 65 }, (_, index) => {
        const u = THREE.MathUtils.lerp(start, end, index / 64)
        const point = calcBSplinePoint(order - 1, knots, controls, u)
        if (point.w !== 0 && point.w !== 1) point.divideScalar(point.w)
        return new THREE.Vector3(point.x, point.y, point.z)
      })
    } catch {
      return []
    }
  }

  return []
}

function numberArray(value: unknown): number[] { return Array.isArray(value) && value.every(x => typeof x === 'number') ? value : [] }
function numberTuple(value: unknown, size: number): number[] | undefined {
  const result = numberArray(value)
  return result.length === size && result.every(Number.isFinite) ? result : undefined
}
function vector3(value: unknown): THREE.Vector3 | undefined {
  const v = numberTuple(value, 3)
  return v ? new THREE.Vector3(v[0], v[1], v[2]) : undefined
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
