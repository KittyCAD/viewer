import * as THREE from 'three'
import type { GLTFLoaderPlugin, GLTFParser } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js'
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js'
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import { annotationTextGeometry, layoutOverlay } from './annotation-layout'

const extensionName = 'KITTYCAD_model_based_definition'
export const annotationLayer = 2

/** Render semantic MBD references with the engine's layout and font rules.
 * Exported mesh indices are deliberately unused: labels and geometry are local.
 */
export function annotationExtension(color: number): (parser: GLTFParser) => GLTFLoaderPlugin {
  return (parser) => ({
    name: extensionName,
    createNodeAttachment(nodeIndex) {
      // GLTFParser.json is untyped in Three.js. Narrow it at this boundary.
      const json: unknown = parser.json
      const nodes = record(json)?.nodes
      const node = Array.isArray(nodes) ? record(nodes[nodeIndex]) : undefined
      const overlayIndex = record(record(node?.extensions)?.[extensionName])?.overlay
      if (overlayIndex === undefined) return null
      const extension = record(record(record(json)?.extensions)?.[extensionName])
      const overlays = extension?.overlays
      if (!Number.isInteger(overlayIndex) || typeof overlayIndex !== 'number' || !Array.isArray(overlays)) {
        return Promise.reject(new Error('Invalid GD&T overlay reference'))
      }
      const overlay = record(overlays[overlayIndex])
      if (!overlay) return Promise.reject(new Error(`Missing GD&T overlay ${overlayIndex}`))
      return Promise.resolve(renderOverlay(overlay, color))
    },
  })
}

function renderOverlay(overlay: Record<string, unknown>, color: number) {
  const group = new THREE.Group()
  group.name = 'mbd-annotation'
  group.userData.mbdAnnotation = true
  group.userData.mbd = overlay
  const layout = layoutOverlay(overlay)
  const add = (object: THREE.Object3D) => {
    object.userData.mbdAnnotation = true
    object.layers.set(annotationLayer)
    group.add(object)
  }
  if (layout.segments.length) {
    const geometry = new LineSegmentsGeometry().setPositions(
      layout.segments.flatMap(([a, b]) => [a[0], a[1], 0, b[0], b[1], 0])
    )
    const material = new LineMaterial({ color, linewidth: 1.5, toneMapped: false })
    material.polygonOffset = true
    material.polygonOffsetFactor = -1
    material.polygonOffsetUnits = -1
    add(new LineSegments2(geometry, material))
  }
  // Graphics::Utils::Geometry::Arrow: (-.5, 2), (.5, 2), (0, 0).
  const triangles: number[] = []
  for (const arrow of layout.arrows) {
    const direction = new THREE.Vector2(arrow.tail[0] - arrow.tip[0], arrow.tail[1] - arrow.tip[1])
    if (direction.lengthSq() < 1e-24) continue
    direction.normalize()
    if (arrow.datum) {
      // setFeatureControl uses the font's DatumTriangle, not a leader arrow.
      const geometry = annotationTextGeometry(String.fromCharCode(295), arrow.scale)
      const bounds = geometry.boundingBox!
      geometry.translate(-(bounds.min.x + bounds.max.x) / 2, -bounds.min.y, 0)
      geometry.rotateZ(Math.atan2(direction.y, direction.x) - Math.PI / 2)
      geometry.translate(arrow.tip[0], arrow.tip[1], 0)
      add(new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, toneMapped: false })))
      continue
    }
    const x = arrow.tip[0] + direction.x * 2 * arrow.scale
    const y = arrow.tip[1] + direction.y * 2 * arrow.scale
    triangles.push(arrow.tip[0], arrow.tip[1], 0,
      x - direction.y * arrow.scale / 2, y + direction.x * arrow.scale / 2, 0,
      x + direction.y * arrow.scale / 2, y - direction.x * arrow.scale / 2, 0)
  }
  if (triangles.length) {
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(triangles, 3))
    add(new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, toneMapped: false })))
  }
  for (const label of layout.labels) {
    const geometry = annotationTextGeometry(label.text, label.height)
    const bounds = geometry.boundingBox
    if (!bounds || bounds.isEmpty()) { geometry.dispose(); continue }
    const size = bounds.getSize(new THREE.Vector3())
    const x = label.horizontal === 'left' ? 0 : label.horizontal === 'right' ? -size.x : -size.x / 2
    const y = label.vertical === 'top' ? -size.y : label.vertical === 'bottom' ? 0 : -size.y / 2
    geometry.translate(x - bounds.min.x, y - bounds.min.y, 0)
    const text = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, toneMapped: false }))
    text.position.set(label.position[0], label.position[1], 0)
    text.userData.annotationText = label.text
    add(text)
  }
  return group
}
/** Detach annotations while retaining their complete glTF node world transforms. */
export function takeAnnotations(scene: THREE.Group, engineCoordinates = false): THREE.Group {
  const result = new THREE.Group()
  result.name = 'mbd-annotations'
  scene.updateMatrixWorld(true)
  const roots: THREE.Object3D[] = []
  scene.traverse((child) => {
    if (child instanceof THREE.Group && child.userData.mbdAnnotation === true) roots.push(child)
  })
  for (const root of roots) result.attach(root)
  if (engineCoordinates) {
    // Current engine/bridge/src/export.rs converts solids to [x, z, -y],
    // but exports annotation planes in engine coordinates. Correct only its
    // annotation snapshot here; remove this when the exporter converts planes.
    result.rotation.x = -Math.PI / 2
  }
  return result
}

/** Port Annotation::render's two-sided, grazing-angle visibility rule.
 * Run for each render camera, including thumbnails and orthographic views.
 */
export function updateAnnotations(annotations: THREE.Group, camera: THREE.Camera, width: number, height: number) {
  annotations.updateWorldMatrix(true, true)
  camera.updateWorldMatrix(true, false)
  const normal = new THREE.Vector3()
  const normalMatrix = new THREE.Matrix3()
  for (const group of annotations.children) {
    normalMatrix.getNormalMatrix(group.matrixWorld)
    normal.set(0, 0, 1).applyMatrix3(normalMatrix).normalize()
    normal.transformDirection(camera.matrixWorldInverse)
    group.visible = Math.abs(normal.z) >= 0.05
    group.traverse((child) => {
      if (child instanceof LineSegments2) child.material.resolution.set(width, height)
    })
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}
