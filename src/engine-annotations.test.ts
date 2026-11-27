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
  const matches = parameters.byFeature.get('face-uuid/flatness')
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

// A preceding solid and unreferenced seam edges make global/loop edge indices
// different from the engine's solid-local indices in annotation pointers.
const edgeGraph = {
  other: { type: 'segment', pathId: 'other-solid' },
  perimeter: { type: 'segment', pathId: 'pin-solid', surfaceId: 'pin-side' },
  pinSweep: { type: 'sweep', pathId: 'pin-solid' },
  pinSeam: { type: 'sweepEdge', sweepId: 'pinSweep', commonSurfaceIds: ['pin-side'] },
  pinRim: { type: 'sweepEdge', sweepId: 'pinSweep', commonSurfaceIds: ['pin-side', 'pin-top'] },
  front: { type: 'segment', pathId: 'block-solid', surfaceId: 'block-front' },
  blockSweep: { type: 'sweep', pathId: 'block-solid' },
  frontTop: { type: 'sweepEdge', sweepId: 'blockSweep', commonSurfaceIds: ['block-front', 'block-top'] },
}
const edgeJson = { asset: json.asset, extensions: { KITTYCAD_boundary_representation: {
  solids: [{ shells: [[0, 1]], extras: { KITTYCAD: { uuid: 'pin-solid' } } },
    { shells: [[1, 1]], extras: { KITTYCAD: { uuid: 'block-solid' } } }],
  shells: [{ faces: [[0, 1], [1, 1]] }, { faces: [[2, 1], [3, 1]] }],
  faces: ['pin-side', 'pin-top', 'block-front', 'block-top'].map((uuid, i) => ({
    loops: [[i, 1]], extras: { KITTYCAD: { uuid } },
  })),
  loops: [{ edges: [[1, 1], [3, -1]] }, { edges: [[3, 1]] },
    { edges: [[4, 1], [5, -1]] }, { edges: [[5, 1]] }],
  edges: ['other', 'perimeter', 'pinSeam', 'pinRim', 'front', 'frontTop'].map(uuid => ({ extras: { KITTYCAD: { uuid } } })),
} } }
const edgeReference = (a: string, b: string) => ({ type: 'Object', value: {
  sideFaces: { type: 'Array', value: [a, b].map(artifact_id => ({ type: 'TagIdentifier', artifact_id })) },
} })

for (const example of [
  { name: 'straightness', solid: 1, index: 1, faces: ['front', 'block-top'],
    offset: [10, 20], feature: [0.04, 0, 0.02], label: [0.0585, 0, 0.04] },
  { name: 'circularity', solid: 0, index: 2, faces: ['perimeter', 'pin-top'],
    offset: [15, 15], feature: [0.122, 0.025, 0.045], label: [0.1455, 0.025, 0.06] },
]) {
  test(`places edge ${example.name} at the engine frame offset with its leader on the feature`, () => {
    const parameters = collectAnnotationParameters({ 0: [{ type: 'StdLibCall', name: `gdt::${example.name}`, labeledArgs: {
      edges: { value: { type: 'Array', value: [edgeReference(example.faces[1], example.faces[0])] } },
      framePosition: { value: { type: 'Array', value: example.offset.map(value => length(value)) } },
    } }] }, edgeGraph)
    const prepared = prepareEngineAnnotation(edgeJson, { matrix: [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, example.feature[2], 1] }, {
      solid: example.solid, extras: { KITTYCAD: { lineHeight: 0.00405 } }, frames: [{
        tolerances: [{ characteristic: example.name, value: { nominal: { value: 0.00005 } } }],
        pointer: { aspect: 'edge', index: example.index, endpoint: example.feature.slice(0, 2) },
      }],
    }, parameters)
    assert.ok(prepared, 'resolves the annotation to its tagged edge')
    const layout = layoutOverlay(prepared.overlay)
    const dot = new THREE.Vector3(...layout.dots[0].position, 0).applyMatrix4(prepared.matrix)
    const label = new THREE.Vector3(...layout.labels[0].position, 0).applyMatrix4(prepared.matrix)
    assert.ok(dot.distanceTo(new THREE.Vector3(...example.feature)) < 1e-9, 'leader stays on the actual feature')
    assert.ok(label.distanceTo(new THREE.Vector3(...example.label)) < 1e-9, 'label uses the engine offset, landing and text padding')
  })
}

test('does not shift edge indices when a seam is missing from the evaluated graph', () => {
  const { pinSeam: _seam, ...incomplete } = edgeGraph
  const parameters = collectAnnotationParameters({ 0: [{ type: 'StdLibCall', name: 'gdt::circularity', labeledArgs: {
    edges: { value: { type: 'Array', value: [edgeReference('perimeter', 'pin-top')] } },
  } }] }, incomplete)
  const prepared = prepareEngineAnnotation(edgeJson, { matrix: new THREE.Matrix4().toArray() }, {
    solid: 0, frames: [{ tolerances: [{ characteristic: 'circularity' }],
      pointer: { aspect: 'edge', index: 1, endpoint: [0, 0] },
    }],
  }, parameters)
  assert.equal(prepared, undefined)
})

test('reports exports that omit visible annotations instead of accepting their overlay count', async () => {
  const { annotationCoverageWarning } = await import('./engine-annotations')
  const graph = Object.fromEntries(['face-note', 'edge-note', 'free-note', 'hidden-note'].map(id => [id, { type: 'gdtAnnotation' }]))
  const operations = { 0: [{ type: 'StdLibCall', name: 'hide',
    unlabeledArg: { value: { type: 'GdtAnnotation', artifact_id: 'hidden-note' } } }] }
  assert.match(annotationCoverageWarning(operations, graph, 1) ?? '', /2.*missing.*3.*expected.*1.*rendered/i)
  assert.equal(annotationCoverageWarning(operations, graph, 3), undefined)
})

test('tracks hiding individual annotations and annotation arrays', async () => {
  const { annotationCoverageWarning } = await import('./engine-annotations')
  const ref = (artifact_id: string) => ({ type: 'GdtAnnotation', artifact_id })
  const visibility = (name: string, value: unknown) => ({ type: 'StdLibCall', name, unlabeledArg: { value } })
  const graph = { a: { type: 'gdtAnnotation' }, b: { type: 'gdtAnnotation' }, body: { type: 'sweep' } }
  assert.equal(annotationCoverageWarning({ 0: [
    visibility('hide', { type: 'Array', value: [ref('a'), ref('b')] }),
  ] }, graph, 0), undefined)
  assert.equal(annotationCoverageWarning(undefined, undefined, 0), undefined)
})

test('keeps engine leader notes at their exported plane coordinates and uses their dot scale', () => {
  const layout = layoutOverlay({
    extras: { KITTYCAD: { lineHeight: 0.00405, leaderScale: 2 } },
    textBlocks: [{ content: '0.5 X 45 DEG CHAMFER',
      placement: { anchor: [-0.0285, 0.01], attachment: 'east' },
      pointer: { aspect: 'edge', index: 2, endpoint: [0, 0] } }],
  })
  assert.equal(layout.labels[0].text, '0.5 X 45 DEG CHAMFER')
  assert.equal(layout.labels[0].horizontal, 'right')
  assert.deepEqual(layout.dots, [{ position: [0, 0], size: 31.25 }])
  assert.equal(layout.arrows.length, 0)
})

for (const [name, characteristic] of [
  ['flatness', 'flatness'], ['straightness', 'straightness'], ['circularity', 'circularity'],
  ['cylindricity', 'cylindricity'], ['concentricity', 'concentricity'], ['symmetry', 'symmetry'],
  ['runout', 'runout'], ['position', 'position'], ['angularity', 'angularity'],
  ['perpendicularity', 'perpendicularity'], ['parallelism', 'parallelism'],
  ['profileLine', 'lineProfile'], ['profileSurface', 'surfaceProfile'],
  ['profile', 'surfaceProfile'],
]) {
  for (const target of ['face', 'edge']) {
    if ((name === 'flatness' || name === 'profileSurface') && target === 'edge') continue
    if (name === 'profileLine' && target === 'face') continue
    // Generic profile selects its characteristic from the target type.
    const kind = name === 'profile' && target === 'edge' ? 'lineProfile' : characteristic
    test(`preserves the ${name} ${target} variant and corrects its placement`, () => {
      const args = target === 'face'
        ? { faces: { value: { type: 'Array', value: [{ type: 'TagIdentifier', artifact_id: 'front' }] } } }
        : { edges: { value: { type: 'Array', value: [edgeReference('front', 'block-top')] } } }
      const parameters = collectAnnotationParameters({ 0: [{ type: 'StdLibCall', name: `gdt::${name}`, labeledArgs: {
        ...args, framePosition: { value: { type: 'Array', value: [length(-20), length(30)] } },
      } }] }, edgeGraph)
      const prepared = prepareEngineAnnotation(edgeJson, { matrix: new THREE.Matrix4().toArray() }, {
        solid: 1, extras: { KITTYCAD: { lineHeight: 0.00405 } }, frames: [{
          tolerances: [{ characteristic: kind, value: { nominal: { value: 0.00005 } } }],
          pointer: { aspect: target, index: target === 'face' ? 0 : 1, endpoint: [0.04, 0.02] },
        }],
      }, parameters)
      assert.ok(prepared, 'matches the exported characteristic to the evaluated call')
      const layout = layoutOverlay(prepared.overlay)
      assert.equal(layout.labels.length, 1)
      assert.equal(layout.labels[0].horizontal, 'right')
      assert.equal(layout.labels[0].position[1], 0.03)
      assert.deepEqual(layout.dots[0].position, [0, 0])
    })
  }
}
