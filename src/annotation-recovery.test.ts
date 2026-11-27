import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as THREE from 'three'
import { collectTextNotes, recoverTextNotes } from './annotation-recovery'
import type { EvaluatedTextNote } from './annotation-recovery'
import fixture from './fixtures/gdt-engine-export.json'

const note: EvaluatedTextNote = {
  id: 'note', text: 'INSPECT', feature: { aspect: 'face', uuid: '' },
  offset: [-0.02, 0.01], height: 0.00405, leaderScale: 2,
  xAxis: [1, 0, 0], yAxis: [0, 0, 1],
}

test('attaches a cylindrical-face note at the middle of the circular surface domain', () => {
  const brep = fixture.json.extensions.KITTYCAD_boundary_representation
  const face = brep.faces.find(face => brep.surfaces[face.surface[0]].type === 'cylinder')!
  const notes = recoverTextNotes(fixture.json, [{ ...note, feature: { aspect: 'face', uuid: face.extras.KITTYCAD.uuid } }],
    new Map(brep.solids.map((_, index) => [index, new THREE.Matrix4()])))
  assert.equal(notes.length, 1)
  const position = new THREE.Vector3().setFromMatrixPosition(notes[0].matrix)
  assert.ok(position.distanceTo(new THREE.Vector3(0.122, 0.025, 0.0325)) < 1e-9)
})

test('does not recover a partially bounded face from incomplete curve information', () => {
  const json = structuredClone(fixture.json)
  const brep = json.extensions.KITTYCAD_boundary_representation
  const face = brep.faces.find(face => brep.surfaces[face.surface[0]].type === 'plane')!
  brep.curves3D.length = 0
  assert.equal(recoverTextNotes(json, [{ ...note, feature: { aspect: 'face', uuid: face.extras.KITTYCAD.uuid } }],
    new Map(brep.solids.map((_, index) => [index, new THREE.Matrix4()]))).length, 0)
})

test('keeps evaluated loop iterations separate and honors the hidden annotation ID', () => {
  const value = (value: unknown) => ({ value })
  const length = (value: number) => ({ type: 'Number', value, ty: { value: { type: 'Length', value: 'mm' } } })
  const call = (offset: number) => ({ type: 'StdLibCall', name: 'gdt::annotation', sourceRange: [10, 20, 1], labeledArgs: {
    annotation: value({ value: 'REPEATED' }), faces: value({ value: [{ artifact_id: 'face' }] }),
    framePosition: value({ value: [length(offset), length(10)] }),
  } })
  const plane = { type: 'plane', codeRef: { range: [10, 20, 1] }, planeInfo: {
    xAxis: { x: 1, y: 0, z: 0 }, yAxis: { x: 0, y: 0, z: 1 },
  } }
  const graph = { first: { type: 'gdtAnnotation', codeRef: { range: [10, 20, 1] } },
    second: { type: 'gdtAnnotation', codeRef: { range: [10, 20, 1] } }, firstPlane: plane, secondPlane: plane }
  const notes = collectTextNotes({ 1: [call(20), call(-30)] }, graph, new Set(['second']))
  assert.equal(notes.length, 1)
  assert.equal(notes[0].id, 'second')
  assert.deepEqual(notes[0].offset, [-0.03, 0.01])
})
