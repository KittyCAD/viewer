import { decodeBinaryResponse } from './engine-response-data'
import type { DecodeResult } from './engine-response'

self.onmessage = (event: MessageEvent<{ id: number; data: ArrayBuffer }>) => {
  const { id, data } = event.data
  let result: DecodeResult
  try {
    result = { id, response: decodeBinaryResponse(new Uint8Array(data)) }
  } catch (error) {
    result = { id, error: error instanceof Error ? error.message : String(error) }
  }
  self.postMessage(result)
}
