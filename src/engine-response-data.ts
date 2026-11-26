import { decode } from '@msgpack/msgpack'
import { decompress } from 'fzstd'

export function decodeBinaryResponse(bytes: Uint8Array): unknown {
  // Engine exports compress the entire MessagePack envelope, not individual files.
  // Compression is optional even when requested (small/incompressible responses).
  const compressed = bytes.byteLength >= 4 &&
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true) === 0xfd2fb528
  return decode(compressed ? decompress(bytes) : bytes)
}
