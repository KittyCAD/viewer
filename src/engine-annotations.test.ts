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

test('uses evaluated units and leftward offsets instead of reparsing source text', () => {
  const call = operations[1][0]
  const args = { 1: [{ ...call, labeledArgs: { ...call.labeledArgs,
    framePosition: { value: { type: 'Array', value: [length(-2, 'cm'), length(0.03, 'm')] } },
  } }] }
  const parameters = collectAnnotationParameters(args, graph)
  const matches = parameters.get('face-uuid/flatness')
  assert.deepEqual(matches?.[0].offset, [-0.02, 0.03])
})

test('places a datum relative to its feature rather than treating its landing as the feature', () => {
  const parameters = collectAnnotationParameters({ 1: [{ type: 'StdLibCall', name: 'gdt::datum', labeledArgs: {
    face: { value: { type: 'TagIdentifier', artifact_id: 'segment' } },
    name: { value: { type: 'String', value: 'A' } },
    framePosition: { value: { type: 'Array', value: [length(80), length(-35)] } },
  } }] }, graph)
  const prepared = prepareEngineAnnotation(json, { matrix: [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0.1, 1] }, {
    solid: 0, extras: { KITTYCAD: { lineHeight: 0.0081 } }, datums: { A: {
      placement: { anchor: [0.495, 0.1757], attachment: 'north' },
      pointer: { aspect: 'face', index: 0, endpoint: [0.495, 0.2] },
    } },
  }, parameters)
  assert.ok(prepared)
  assert.ok(new THREE.Vector3().setFromMatrixPosition(prepared.matrix).distanceTo(new THREE.Vector3(0.4, 0.2, 0.1)) < 1e-10)
  const layout = layoutOverlay(prepared.overlay)
  assert.deepEqual(layout.dots[0].position, [0, 0])
  assert.ok(layout.labels[0].position[1] < -0.035)
  assert.ok(layout.arrows[0].tail[1] > layout.arrows[0].tip[1])
})

test('keeps inline notes at their engine top-left anchor', () => {
  const parameters = collectAnnotationParameters({ 0: [{ type: 'StdLibCall', name: 'gdt::note', labeledArgs: {
    note: { value: { type: 'String', value: 'Inspect' } },
  } }] }, {})
  const prepared = prepareEngineAnnotation(json, { matrix: new THREE.Matrix4().toArray() }, {
    textBlocks: [{ content: 'Inspect', placement: { anchor: [0.4, 0.2], attachment: 'center' } }],
  }, parameters)
  assert.ok(prepared)
  const label = layoutOverlay(prepared.overlay).labels[0]
  assert.deepEqual(label.position, [0.4, 0.2])
  assert.equal(label.horizontal, 'left')
  assert.equal(label.vertical, 'top')
})

test('leaves ambiguous repeated annotations untouched instead of choosing a different call', () => {
  const repeated = { 1: [operations[1][0], operations[1][0]] }
  assert.equal(prepareEngineAnnotation(json, { matrix: new THREE.Matrix4().toArray() }, {
    solid: 0, frames: [{ pointer: { aspect: 'face', index: 0 }, tolerances: [{ characteristic: 'flatness' }] }],
  }, collectAnnotationParameters(repeated, graph)), undefined)
})
