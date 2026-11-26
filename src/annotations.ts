import * as THREE from 'three'
import type { GLTFLoaderPlugin, GLTFParser } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js'
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js'
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'

const extensionName = 'KITTYCAD_model_based_definition'
export const annotationLayer = 2

/** Load the engine's visual meshes for frames, datums, dimensions, and notes.
 * Layout, glyphs, arrows, and values are already included in those meshes.
 * Source: engine/bridge/src/export.rs and format/src/step/render.rs.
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
      return loadOverlay(parser, overlay, color)
    },
  })
}

async function loadOverlay(parser: GLTFParser, overlay: Record<string, unknown>, color: number) {
  const group = new THREE.Group()
  group.name = 'mbd-annotation'
  group.userData.mbdAnnotation = true
  group.userData.mbd = overlay
  const datums = record(overlay.datums)
  const items = [
    ...Object.values(datums ?? {}),
    ...array(overlay.frames),
    ...array(overlay.dimensions),
    ...array(overlay.textBlocks),
  ]
  for (const item of items) {
    const index = record(item)?.mesh
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
      throw new Error('GD&T item has no valid visual mesh')
    }
    const mesh: unknown = await parser.getDependency('mesh', index)
    if (!(mesh instanceof THREE.Object3D)) throw new Error(`Missing GD&T visual mesh ${index}`)
    // An overlay mesh is often referenced more than once. Never reparent the
    // loader's cached object or share mutable material state between instances.
    mesh.traverse((child) => {
      if (!(child instanceof THREE.LineSegments)) return
      const source = child.geometry
      const position = source.getAttribute('position')
      const count = source.index?.count ?? position.count
      const positions: number[] = []
      for (let i = 0; i < count; i += 1) {
        const vertex = source.index?.getX(i) ?? i
        positions.push(position.getX(vertex), position.getY(vertex), position.getZ(vertex))
      }
      const geometry = new LineSegmentsGeometry().setPositions(positions)
      const material = new LineMaterial({ color, linewidth: 1.5, toneMapped: false })
      // Keep the engine's depth-tested placement, with a small surface bias.
      material.polygonOffset = true
      material.polygonOffsetFactor = -1
      material.polygonOffsetUnits = -1
      const lines = new LineSegments2(geometry, material)
      lines.userData.mbdAnnotation = true
      lines.layers.set(annotationLayer)
      group.add(lines)
    })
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

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}
