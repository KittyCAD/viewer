import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as THREE from 'three'
import { collectAnnotationParameters, prepareEngineAnnotation } from './engine-annotations'
import { layoutOverlay } from './annotation-layout'

const length = (value: number, unit = 'mm') => ({ type: 'Number', value, ty: { type: 'Known', value: { type: 'Length', value: unit } } })
const operations = { 1: [{ type: 'StdLibCall', name: 'gdt::flatness', labeledArgs: {
  faces: { value: { type: 'Array', value: [{ type: 'TagIdentifier', artifact_id: 'segment' }] } },
  framePosition: { value: { type: 'Array', value: [length(20), length(30)] } },
} }] }
const graph = { segment: { type: 'segment', surfaceId: 'face-uuid' } }
const json = { asset: { generator: 'Zoo Geometry Engine' }, extensions: {
  KITTYCAD_boundary_representation: {
    solids: [{ shells: [[0, 1]] }], shells: [{ faces: [[0, 1]] }],
    faces: [{ extras: { KITTYCAD: { uuid: 'face-uuid' } } }],
  },
} }

for (const [name, axes, landing] of [
  ['XZ', [1, 0, 0, 0, 0, 1, 0, -1, 0], [0.435, 0.2]],
  ['YZ', [0, 1, 0, 0, 0, 1, 1, 0, 0], [0.4, 0.235]],
] as const) {
  test(`places a ${name} frame at its feature and applies the evaluated vertical offset`, () => {
    const matrix = [axes[0], axes[1], axes[2], 0, axes[3], axes[4], axes[5], 0, axes[6], axes[7], axes[8], 0, 0, 0, 0.1, 1]
    const overlay = { solid: 0, extras: { KITTYCAD: { lineHeight: 0.0081, precision: 6 } }, frames: [{
      tolerances: [{ characteristic: 'flatness', value: { nominal: { value: 0.0005 } } }],
      placement: { anchor: landing, attachment: 'west' }, pointer: { aspect: 'face', index: 0, endpoint: [0.4, 0.2] },
    }] }
    const prepared = prepareEngineAnnotation(json, { matrix }, overlay, collectAnnotationParameters(operations, graph))
    assert.ok(prepared)
    const layout = layoutOverlay(prepared.overlay)
    const tip = new THREE.Vector3(...layout.dots[0].position, 0).applyMatrix4(prepared.matrix)
    assert.ok(tip.distanceTo(new THREE.Vector3(0.4, 0.2, 0.1)) < 1e-10)
    assert.ok(Math.abs(layout.labels[0].position[1] - 0.03) < 1e-10)
    assert.ok(Math.abs(layout.labels[0].position[0] - 0.037) < 1e-10)
  })
}

test('uses the KCL 36pt font scale for leader landings and dimension arrows', () => {
  const layout = layoutOverlay({ extras: { KITTYCAD: { lineHeight: 0.0081 } }, dimensions: [{
    from: { endpoint: [0, 0] }, to: { endpoint: [1, 0] },
    placement: { anchor: [0.5, 0] }, value: { nominal: { value: 1 } },
  }] })
  assert.ok(Math.abs(layout.arrows[0].scale - 0.005) < 1e-10)
})

test('does not reinterpret semantic glTF coordinates from other exporters', () => {
  assert.equal(prepareEngineAnnotation({ ...json, asset: { generator: 'other' } }, {}, {}, collectAnnotationParameters(operations, graph)), undefined)
})
