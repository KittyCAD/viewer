import assert from 'node:assert/strict'
import { test } from 'node:test'
import { encode } from '@msgpack/msgpack'
import { decodeBinaryResponse } from './engine-response-data'
import { exportCommand } from './export-command'

// The independently compressed response used by modeling-app's shipped decoder tests.
const compressed = Uint8Array.from(Buffer.from(
  'KLUv/WBiA/0CAEQFg6dzdWNjZXNzw6pyZXF1ZXN0X2lkxBABpHJlc3CCpHR5cGWmZXhwb3J0pGRhdGGBpWZpbGVzkYKkbmFtZaltb2RlbC5nbGKoY29udGVudHPFBAAqAgDMH1SQDowB',
  'base64'
))

test('decodes the complete zstd response and preserves its request ID and exported bytes', () => {
  assert.deepEqual(decodeBinaryResponse(compressed), {
    success: true,
    request_id: new Uint8Array(16).fill(1),
    resp: { type: 'export', data: { files: [{ name: 'model.glb', contents: new Uint8Array(1024).fill(42) }] } },
  })
})

test('accepts plain MessagePack when the engine leaves a response uncompressed', () => {
  const response = { success: true, request_id: 'small-export', resp: { type: 'export', data: { files: [] } } }
  assert.deepEqual(decodeBinaryResponse(encode(response)), response)
})

test('decodes only the supplied byte range of a binary response', () => {
  const padded = new Uint8Array(compressed.length + 16).fill(255)
  padded.set(compressed, 8)
  assert.deepEqual(decodeBinaryResponse(padded.subarray(8, -8)), decodeBinaryResponse(compressed))
})

test('rejects a corrupt compressed response instead of treating it as MessagePack', () => {
  assert.throws(() => decodeBinaryResponse(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 255])))
})

test('requests zstd on export3d while preserving formats, selections, and GD&T extras', () => {
  for (const format of [
    { type: 'gltf', storage: 'binary', extras: ['mbd', 'geometry_uuids'] },
    { type: 'step' }, { type: 'stl', units: 'mm' },
  ]) {
    const request = exportCommand(['body-a', 'body-b'], format)
    assert.deepEqual(request.cmd, { type: 'export3d', compression: 'zstd', entity_ids: ['body-a', 'body-b'], format })
    assert.equal(request.type, 'modeling_cmd_req')
    assert.match(request.cmd_id, /^[0-9a-f-]{36}$/)
  }
})
