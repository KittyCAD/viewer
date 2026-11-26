export type DecodeResult = { id: number } & ({ response: unknown } | { error: string })

/** Share one worker and one decode per response across concurrent request listeners. */
export class EngineResponseDecoder {
  private worker: Worker | undefined
  private nextId = 0
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  private readonly decoded = new WeakMap<ArrayBuffer, Promise<unknown>>()

  decode(data: ArrayBuffer): Promise<unknown> {
    const cached = this.decoded.get(data)
    if (cached) return cached
    const id = this.nextId++
    const result = Promise.withResolvers<unknown>()
    this.pending.set(id, result)
    this.decoded.set(data, result.promise)
    try {
      if (!this.worker) {
        this.worker = new Worker(new URL('./decode-response.worker.js', import.meta.url), { type: 'module' })
        this.worker.onmessage = (event: MessageEvent<DecodeResult>) => {
          const reply = event.data
          const request = this.pending.get(reply.id)
          if (!request) return
          this.pending.delete(reply.id)
          if ('error' in reply) request.reject(new Error(`Unable to decode engine response: ${reply.error}`))
          else request.resolve(reply.response)
        }
        this.worker.onerror = () => this.dispose(new Error('Engine response decoder worker failed.'))
        this.worker.onmessageerror = () => this.dispose(new Error('Unable to receive decoded engine response.'))
      }
      // Keep the source intact for other listeners observing the same response.
      this.worker.postMessage({ id, data })
    } catch (error) {
      this.dispose(error instanceof Error ? error : new Error(String(error)))
    }
    return result.promise
  }

  dispose(error = new Error('Modeling connection interrupted.')) {
    this.worker?.terminate()
    this.worker = undefined
    for (const request of this.pending.values()) request.reject(error)
    this.pending.clear()
  }
}
