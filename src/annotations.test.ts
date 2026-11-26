import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js'
import { annotationExtension, takeAnnotations, updateAnnotations } from './annotations'

// Matches engine bridge/src/export.rs and gltf-json's MBD overlay schema.
// Every item deliberately references the same mesh: its instances must remain independent.
function annotationGlb(withMbd = true, overlayReference = 0, rotatePlane = false): ArrayBuffer {
  const positions = new Float32Array([0, 0, 0, 2, 0, 0, 2, 0, 0, 2, 1, 0])
  const overlay = {
    part: 0, solid: 0,
    extras: { KITTYCAD: { lineHeight: 0.005, precision: 5 } },
    frames: [{ mesh: 0 }], datums: { A: { mesh: 0 } },
    dimensions: [{ mesh: 0 }], textBlocks: [{ mesh: 0, content: 'INSPECT' }],
  }
  const json = {
    asset: { version: '2.0' }, scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      { translation: [10, 20, 30], children: [1, 2] },
      { matrix: rotatePlane
        ? [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 3, 4, 5, 1]
        : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 3, 4, 5, 1],
        extensions: withMbd ? { KITTYCAD_model_based_definition: { overlay: overlayReference } } : {} },
      { translation: [-3, 0, 0], extensions: withMbd ? { KITTYCAD_model_based_definition: { overlay: overlayReference } } : {} },
    ],
    extensions: withMbd ? { KITTYCAD_model_based_definition: { overlays: [overlay] } } : {},
    buffers: [{ byteLength: positions.byteLength }],
    bufferViews: [{ buffer: 0, byteLength: positions.byteLength }],
    accessors: [{ bufferView: 0, componentType: 5126, type: 'VEC3', count: 4, min: [0, 0, 0], max: [2, 1, 0] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 1 }] }],
  }
  const encoded = new TextEncoder().encode(JSON.stringify(json))
  const jsonLength = Math.ceil(encoded.length / 4) * 4
  const bytes = new Uint8Array(28 + jsonLength + positions.byteLength)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, 0x46546c67, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, bytes.length, true)
  view.setUint32(12, jsonLength, true)
  view.setUint32(16, 0x4e4f534a, true)
  bytes.fill(32, 20, 20 + jsonLength)
  bytes.set(encoded, 20)
  view.setUint32(20 + jsonLength, positions.byteLength, true)
  view.setUint32(24 + jsonLength, 0x004e4942, true)
  bytes.set(new Uint8Array(positions.buffer), 28 + jsonLength)
  return bytes.buffer
}

async function load(withMbd = true) {
  const loader = new GLTFLoader().register(annotationExtension(0xffffff))
  return loader.parseAsync(annotationGlb(withMbd), '')
}

test('loads all annotation kinds and preserves each instance and its world placement', async () => {
  const { scene } = await load()
  const annotations = takeAnnotations(scene)
  assert.equal(annotations.children.length, 2)
  assert.deepEqual(new THREE.Box3().setFromObject(annotations).min.toArray(), [7, 20, 30])
  assert.deepEqual(new THREE.Box3().setFromObject(annotations).max.toArray(), [15, 25, 35])
  const lines: LineSegments2[] = []
  annotations.traverse((object) => { if (object instanceof LineSegments2) lines.push(object) })
  assert.equal(lines.length, 8)
  assert.equal(new Set(lines).size, 8)
  assert.ok(lines.every((line) => line.layers.isEnabled(2)))
  assert.ok(lines.every((line) => !line.layers.isEnabled(0)))
  // Taking annotations leaves solid loading free of annotation meshes.
  assert.equal(takeAnnotations(scene).children.length, 0)
})

test('hides annotations at grazing angles and restores them from either side in both camera modes', async () => {
  const { scene } = await load()
  const annotations = takeAnnotations(scene)
  for (const camera of [new THREE.PerspectiveCamera(), new THREE.OrthographicCamera()]) {
    for (const [position, expected] of [
      [[13, 24, 100], true], [[100, 24, 35], false], [[13, 24, -100], true],
    ] as const) {
      camera.position.set(position[0], position[1], position[2])
      camera.lookAt(13, 24, 35)
      camera.updateMatrixWorld(true)
      updateAnnotations(annotations, camera, 800, 600)
      assert.equal(annotations.children[0].visible, expected)
    }
  }
  const line = annotations.children[0].children[0]
  assert.ok(line instanceof LineSegments2)
  assert.deepEqual(line.material.resolution.toArray(), [800, 600])
})

test('GLBs without MBD keep loading and contain no invented annotations', async () => {
  const { scene } = await load(false)
  assert.equal(takeAnnotations(scene).children.length, 0)
})

test('reports a missing overlay instead of silently discarding GD&T', async () => {
  const loader = new GLTFLoader().register(annotationExtension(0xffffff))
  await assert.rejects(loader.parseAsync(annotationGlb(true, 7), ''), /Missing GD&T overlay 7/)
})

test('uses the exported annotation plane when deciding visibility', async () => {
  const loader = new GLTFLoader().register(annotationExtension(0xffffff))
  const { scene } = await loader.parseAsync(annotationGlb(true, 0, true), '')
  const annotations = takeAnnotations(scene)
  const camera = new THREE.PerspectiveCamera()
  camera.position.set(13, 100, 35)
  camera.lookAt(13, 24, 35)
  updateAnnotations(annotations, camera, 800, 600)
  assert.equal(annotations.children[0].visible, true)
  assert.equal(annotations.children[1].visible, false)
  camera.position.set(13, 24, 100)
  camera.lookAt(13, 24, 35)
  updateAnnotations(annotations, camera, 800, 600)
  assert.equal(annotations.children[0].visible, false)
  assert.equal(annotations.children[1].visible, true)
})

test('converts current engine annotation planes to the glTF axes used by its solids', async () => {
  const { scene } = await load()
  const annotations = takeAnnotations(scene, true)
  const box = new THREE.Box3().setFromObject(annotations)
  // Engine [x, y, z] becomes glTF [x, z, -y], including translations.
  for (const [actual, expected] of [
    [box.min.toArray(), [7, 30, -25]],
    [box.max.toArray(), [15, 35, -20]],
  ]) {
    actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]) < 1e-10))
  }
  const camera = new THREE.PerspectiveCamera()
  camera.position.set(13, 100, -24)
  camera.lookAt(13, 35, -24)
  updateAnnotations(annotations, camera, 800, 600)
  assert.equal(annotations.children[0].visible, true)
  camera.position.set(13, 35, 100)
  camera.lookAt(13, 35, -24)
  updateAnnotations(annotations, camera, 800, 600)
  assert.equal(annotations.children[0].visible, false)
})
