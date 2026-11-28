import * as THREE from 'three'
import type { GLTFLoaderPlugin, GLTFParser } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js'
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js'
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import { annotationTextGeometry, layoutOverlay } from './annotation-layout'
import { recoverTextNotes } from './annotation-recovery'
import { featureUuid, prepareEngineAnnotation } from './engine-annotations'
import type { AnnotationParameters } from './engine-annotations'

const extensionName = 'KITTYCAD_model_based_definition'
export const annotationLayer = 2

/** Render semantic MBD references with the engine's layout and font rules.
 * Exported mesh indices are deliberately unused: labels and geometry are local.
 */
export function annotationExtension(color: number, parameters: AnnotationParameters = { byFeature: new Map(), edgeOwners: new Map() }, backgroundColor = 0x1c1c1c): (parser: GLTFParser) => GLTFLoaderPlugin {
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
      const prepared = prepareEngineAnnotation(json, node, overlay, parameters)
      const group = renderOverlay(prepared?.overlay ?? overlay, color, backgroundColor)
      if (prepared && Array.isArray(node?.matrix)) {
        const inverse = new THREE.Matrix4().fromArray(node.matrix).invert()
        group.applyMatrix4(inverse.multiply(prepared.matrix))
      }
      return Promise.resolve(group)
    },
    async afterRoot(gltf) {
      if (!parameters.textNotes?.length) return
      const json: unknown = parser.json
      const solidMatrices = new Map<number, THREE.Matrix4>()
      const existing = new Map<string, number>()
      const ambiguous = new Set<string>()
      gltf.scene.updateMatrixWorld(true)
      gltf.scene.traverse(object => {
        const solid = record(record(object.userData.gltfExtensions)?.KITTYCAD_boundary_representation)?.solid
        if (typeof solid === 'number') solidMatrices.set(solid, object.matrixWorld.clone())
        const overlay = record(object.userData.mbd)
        for (const raw of Array.isArray(overlay?.textBlocks) ? overlay.textBlocks : []) {
          const block = record(raw), pointer = record(block?.pointer)
          if (!pointer) continue // A free note may have the very same text.
          const uuid = featureUuid(record(json) ?? {}, overlay?.solid, pointer, parameters.edgeOwners)
          if (typeof block?.content !== 'string') continue
          if (uuid === undefined) { ambiguous.add(block.content); continue }
          const key = `${uuid}/${block.content}`
          existing.set(key, (existing.get(key) ?? 0) + 1)
        }
      })
      const missing = parameters.textNotes.filter(note => {
        if (ambiguous.has(note.text)) return false
        const key = `${note.feature.aspect === 'edge' ? 'edge:' : ''}${note.feature.uuid}/${note.text}`
        const count = existing.get(key) ?? 0
        if (!count) return true
        existing.set(key, count - 1)
        return false
      })
      for (const recovered of recoverTextNotes(json, missing, solidMatrices)) {
        const group = renderOverlay(recovered.overlay, color, backgroundColor)
        group.userData.annotationId = recovered.id
        group.applyMatrix4(recovered.matrix)
        gltf.scene.add(group)
      }
    },
  })
}

function renderOverlay(overlay: Record<string, unknown>, color: number, backgroundColor: number) {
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
  for (const dot of layout.dots) {
    const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([...dot.position, 0], 3))
    const material = new THREE.PointsMaterial({ color, size: dot.size, sizeAttenuation: false, toneMapped: false })
    material.onBeforeCompile = shader => {
      // Annotation::render brings surface point sprites 1 mm toward the camera.
      shader.vertexShader = shader.vertexShader.replace('#include <project_vertex>',
        '#include <project_vertex>\nvec4 biased = projectionMatrix * vec4(mvPosition.xyz + vec3(0., 0., 0.001), 1.);\ngl_Position.z = biased.z / biased.w * gl_Position.w;')
      shader.fragmentShader = shader.fragmentShader.replace('#include <clipping_planes_fragment>',
        '#include <clipping_planes_fragment>\nif (distance(gl_PointCoord, vec2(0.5)) > 0.5) discard;')
    }
    add(new THREE.Points(geometry, material))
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
    const labelGroup = new THREE.Group()
    labelGroup.position.set(label.position[0], label.position[1], 0)
    labelGroup.userData.annotationLabel = true
    labelGroup.userData.annotationText = label.text
    const padding = label.height * 0.08
    // Keep the depth-writing fill just behind its own coplanar glyphs to avoid
    // rasterization rounding errors hiding portions of the lettering.
    const backing = new THREE.Mesh(new THREE.PlaneGeometry(size.x + 2 * padding, size.y + 2 * padding),
      new THREE.MeshBasicMaterial({ color: backgroundColor, side: THREE.DoubleSide, toneMapped: false,
        polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2 }))
    // The viewer applies the engine's gamma curve to shaded geometry. Keep
    // this UI fill in sRGB so it matches the scene's unshaded clear color.
    backing.material.onBeforeCompile = shader => {
      shader.fragmentShader = shader.fragmentShader.replace('#include <colorspace_fragment>',
        'gl_FragColor = linearToOutputTexel( gl_FragColor );')
    }
    backing.position.set(x + size.x / 2, y + size.y / 2, 0)
    backing.userData.annotationBackground = true
    // Solids use a (1, 1) polygon offset. Keep text just behind that bias so
    // coplanar model faces hide it, matching native text's strict depth test.
    const text = new THREE.Mesh(geometry,
      new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, depthFunc: THREE.LessDepth, depthWrite: false, toneMapped: false,
        polygonOffset: true, polygonOffsetFactor: 1 + 1 / 32, polygonOffsetUnits: 2 }))
    text.renderOrder = 1
    for (const object of [backing, text]) {
      object.userData.mbdAnnotation = true
      object.layers.set(annotationLayer)
      labelGroup.add(object)
    }
    add(labelGroup)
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
    if (child instanceof THREE.Group && child.userData.mbdAnnotation === true && !child.userData.annotationLabel) roots.push(child)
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
  const labels: THREE.Group[] = []
  for (const group of annotations.children) {
    normalMatrix.getNormalMatrix(group.matrixWorld)
    normal.set(0, 0, 1).applyMatrix3(normalMatrix).normalize()
    normal.transformDirection(camera.matrixWorldInverse)
    group.visible = Math.abs(normal.z) >= 0.05
    group.traverse((child) => {
      if (child instanceof THREE.Group && child.userData.annotationLabel) {
        labels.push(child)
      }
      if (child instanceof LineSegments2) child.material.resolution.set(width, height)
    })
  }
  // Backings write depth so intersecting labels occlude per pixel, rather than
  // by their centers. Draw earlier labels last to match the engine's first-wins
  // priority on coplanar text quads, with glyphs immediately after each backing.
  labels.forEach((label, index) => {
    label.renderOrder = labels.length - index
    // Coplanar triangles round differently at subpixel sample positions. Give
    // stable label priority a small bias in both depth units and slope.
    for (const child of label.children) {
      if (child instanceof THREE.Mesh && child.userData.annotationBackground && child.material instanceof THREE.MeshBasicMaterial) {
        child.material.polygonOffsetFactor = 2 + index / 8
        child.material.polygonOffsetUnits = 2 + 2 * index
      }
    }
  })
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}
