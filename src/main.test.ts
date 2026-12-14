import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encode as encodeMsgpack } from '@msgpack/msgpack'
import JSZip from 'jszip'
import { createApp, startApp } from './main'

type FakeFileHandle = {
  kind: 'file'
  name: string
  getFile: () => Promise<{ lastModified: number; size: number; text: () => Promise<string> }>
  createWritable?: () => Promise<{
    write: (
      data:
        | string
        | Blob
        | BufferSource
        | {
            type: 'write'
            position: number
            data: string | Blob | BufferSource
          },
    ) => Promise<void>
    close: () => Promise<void>
  }>
}

type FakeDirectoryHandle = {
  kind: 'directory'
  name: string
  entries: () => AsyncGenerator<[string, FakeFileHandle | FakeDirectoryHandle], void, void>
  getFileHandle?: (
    name: string,
    options?: { create?: boolean },
  ) => Promise<FakeFileHandle>
}

function deferred() {
  let resolve = (_value?: unknown) => {}
  const promise = new Promise<unknown>(nextResolve => {
    resolve = nextResolve
  })
  return { promise, resolve }
}

async function flushMicrotasks(count = 10) {
  for (let index = 0; index < count; index += 1) {
    await Promise.resolve()
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1000,
  intervalMs = 10,
) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition')
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs))
    await flushMicrotasks()
  }
}

function createStubWebView(
  submit: (
    input: string | Map<string, string>,
    options?: { mainKclPathName?: string },
  ) => Promise<unknown>,
  options: { onStartClick?: () => void } = {},
) {
  const el = document.createElement('div')
  const video = document.createElement('video')
  Object.defineProperty(video, 'pause', {
    value: vi.fn(),
    configurable: true,
  })
  Object.defineProperty(video, 'play', {
    value: vi.fn(async () => undefined),
    configurable: true,
  })
  const start = document.createElement('div')
  start.className = 'start'
  if (options.onStartClick) {
    start.addEventListener('click', options.onStartClick)
  }
  el.append(video)
  el.append(start)
  const executorTarget = new EventTarget()
  const executor = {
    addEventListener: executorTarget.addEventListener.bind(executorTarget, 'message'),
    removeEventListener: executorTarget.removeEventListener.bind(executorTarget, 'message'),
    dispatchEvent: executorTarget.dispatchEvent.bind(executorTarget),
    cancel: vi.fn(),
    submit,
  }
  const rtcTarget = new EventTarget() as EventTarget & {
    executor: () => typeof executor
    channel: {
      readyState: string
      send: ReturnType<typeof vi.fn>
    }
    send: ReturnType<typeof vi.fn>
    wasm: ReturnType<typeof vi.fn>
  }
  rtcTarget.executor = () => executor
  rtcTarget.channel = {
    readyState: 'open',
    send: vi.fn(),
  }
  rtcTarget.send = vi.fn(async () => undefined)
  rtcTarget.wasm = vi.fn(async () => undefined)
  const webView = new EventTarget() as EventTarget & {
    el: HTMLElement
    rtc?: typeof rtcTarget
  }
  webView.el = el
  webView.rtc = rtcTarget
  return webView
}

function createTrackedWebView(submit: (input: string | Map<string, string>) => Promise<unknown>) {
  const webView = createStubWebView(submit) as ReturnType<typeof createStubWebView> & {
    deconstructor: ReturnType<typeof vi.fn>
  }
  webView.deconstructor = vi.fn(async () => undefined)
  return webView
}

function setToken(input: HTMLInputElement, token: string) {
  input.focus()
  input.setSelectionRange(0, input.value.length)
  input.dispatchEvent(
    new InputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      data: token,
      inputType: 'insertText',
    }),
  )
}

function touchEvent(
  type: string,
  touches: Array<{ identifier: number; clientX: number; clientY: number }>,
) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'changedTouches', {
    value: touches,
    configurable: true,
  })
  return event
}

function modelingCommandFromChannelSend(send: ReturnType<typeof vi.fn>, index: number) {
  return JSON.parse(send.mock.calls[index][0]).cmd
}

function stubVideoRect(webView: ReturnType<typeof createStubWebView>) {
  const video = webView.el.querySelector('video') as HTMLVideoElement
  Object.defineProperty(video, 'getBoundingClientRect', {
    value: () =>
      ({
        left: 0,
        top: 0,
        width: 640,
        height: 360,
        right: 640,
        bottom: 360,
      }) as DOMRect,
    configurable: true,
  })
  return video
}

function responseFromBuffer(
  buffer: ArrayBuffer,
  contentType = 'application/octet-stream',
) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': contentType }),
    arrayBuffer: async () => buffer,
  }
}

function tarBuffer(files: Record<string, string>) {
  const encoder = new TextEncoder()
  const blocks: Uint8Array[] = []
  for (const [name, contents] of Object.entries(files)) {
    const bytes = encoder.encode(contents)
    const header = new Uint8Array(512)
    const writeString = (offset: number, length: number, value: string) => {
      header.set(encoder.encode(value).slice(0, length), offset)
    }
    const writeOctal = (offset: number, length: number, value: number) => {
      writeString(offset, length, value.toString(8).padStart(length - 1, '0'))
    }
    writeString(0, 100, name)
    writeOctal(100, 8, 0o644)
    writeOctal(108, 8, 0)
    writeOctal(116, 8, 0)
    writeOctal(124, 12, bytes.length)
    writeOctal(136, 12, 0)
    header.fill(0x20, 148, 156)
    writeString(156, 1, '0')
    writeString(257, 6, 'ustar')
    let checksum = 0
    for (const byte of header) {
      checksum += byte
    }
    writeString(148, 8, checksum.toString(8).padStart(6, '0'))
    header[154] = 0
    header[155] = 0x20
    blocks.push(header)
    const data = new Uint8Array(Math.ceil(bytes.length / 512) * 512)
    data.set(bytes)
    blocks.push(data)
  }
  blocks.push(new Uint8Array(512), new Uint8Array(512))
  const totalLength = blocks.reduce((sum, block) => sum + block.length, 0)
  const output = new Uint8Array(totalLength)
  let offset = 0
  for (const block of blocks) {
    output.set(block, offset)
    offset += block.length
  }
  return output.buffer
}

async function openAiInputPanel(app: ReturnType<typeof createApp>) {
  app.elements.aiInputButton.click()
  await flushMicrotasks()
  app.elements.aiInputUnderstandButton.click()
  await flushMicrotasks()
}

function createStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  return {
    storage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value)
      },
      removeItem: (key: string) => {
        values.delete(key)
      },
    },
    values,
  }
}

function createMutableFileHandle(name: string, initialText = '', initialModified = 1) {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let bytes = encoder.encode(initialText)
  let lastModified = initialModified
  const toBytes = async (value: string | Blob | BufferSource) => {
    if (typeof value === 'string') {
      return encoder.encode(value)
    }
    if (value instanceof Blob) {
      return new Uint8Array(await value.arrayBuffer())
    }
    if (value instanceof ArrayBuffer) {
      return new Uint8Array(value.slice(0))
    }
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength))
    }
    return encoder.encode(String(value))
  }
  return {
    kind: 'file' as const,
    name,
    getFile: async () => ({
      lastModified,
      size: bytes.byteLength,
      text: async () => decoder.decode(bytes),
    }),
    createWritable: async () => ({
      write: async next => {
        if (
          next &&
          typeof next === 'object' &&
          'type' in next &&
          next.type === 'write'
        ) {
          const chunk = await toBytes(next.data)
          const position = Math.max(0, next.position)
          const length = Math.max(bytes.byteLength, position + chunk.byteLength)
          const merged = new Uint8Array(length)
          merged.set(bytes)
          merged.set(chunk, position)
          bytes = merged
        } else {
          bytes = await toBytes(next)
        }
        lastModified += 1
      },
      close: async () => undefined,
    }),
    readText: () => decoder.decode(bytes),
    readBytes: () => bytes,
    setText: (next: string) => {
      bytes = encoder.encode(next)
      lastModified += 1
    },
  }
}

function createMutableDirectoryHandle(name: string, initialFiles: Record<string, string>) {
  const files = new Map(
    Object.entries(initialFiles).map(([fileName, text], index) => [
      fileName,
      createMutableFileHandle(fileName, text, index + 1),
    ]),
  )
  return {
    kind: 'directory' as const,
    name,
    files,
    entries: async function* () {
      for (const [fileName, handle] of files) {
        yield [fileName, handle]
      }
    },
    getFileHandle: async (fileName: string, options?: { create?: boolean }) => {
      const existing = files.get(fileName)
      if (existing) {
        return existing
      }
      if (!options?.create) {
        throw new DOMException('missing', 'NotFoundError')
      }
      const next = createMutableFileHandle(fileName, '', files.size + 1)
      files.set(fileName, next)
      return next
    },
  }
}

describe('sanitized innerHTML mitigation', () => {
  it('sanitizes assigned markup before insertion', () => {
    const host = document.createElement('div')

    host.innerHTML = '<img src="x" onerror="alert(1)"><script>alert(1)</script><span>safe</span>'

    expect(host.querySelector('script')).toBeNull()
    expect(host.querySelector('img')?.getAttribute('onerror')).toBeNull()
    expect(host.querySelector('span')?.textContent).toBe('safe')
  })
})

describe('createApp', () => {
  const mounted: Array<ReturnType<typeof createApp>> = []

  beforeEach(() => {
    vi.useFakeTimers()
    document.body.innerHTML = '<div id="app"></div>'
    ;(window as Window & { zoo?: Record<string, unknown> }).zoo = undefined
    window.zooExecutorResult = undefined
    window.zooSelectedFeatures = undefined
  })

  afterEach(() => {
    for (const app of mounted.splice(0)) {
      app.destroy()
    }
    vi.useRealTimers()
  })

  it('waits for settings before creating a client and uses the configured API token on hosted domains', async () => {
    const response = Promise.withResolvers<Response>()
    const fetchSettings = vi.fn(() => response.promise)
    const createClient = vi.fn(() => ({ token: 'configured-token' }))
    const root = document.getElementById('app')!
    const started = startApp(root, {
      location: { hostname: 'viewer.example.com', href: 'https://viewer.example.com' },
      storage: createStorage().storage,
      createClient,
    }, fetchSettings)
    expect(fetchSettings).not.toHaveBeenCalled()
    expect(createClient).not.toHaveBeenCalled()
    expect(root.querySelector('[data-settings-loading]')).not.toBeNull()
    expect(root.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('Loading settings')
    expect(root.querySelector('button, input, select')).toBeNull()
    vi.advanceTimersToNextFrame()
    await flushMicrotasks()
    expect(fetchSettings).not.toHaveBeenCalled()
    vi.advanceTimersToNextFrame()
    await flushMicrotasks()
    expect(fetchSettings).toHaveBeenCalledWith('/settings.json', { cache: 'no-store' })
    response.resolve(new Response(JSON.stringify({ zooViewerConfig: {
      apiBaseUrl: 'https://api.example.com/',
      apiToken: ' configured-token ',
    } })))
    const app = await started
    mounted.push(app)
    expect(createClient).toHaveBeenCalledWith({
      baseUrl: 'https://api.example.com', token: 'configured-token',
    })
    expect(app.state.token).toBe('configured-token')
    await openAiInputPanel(app)
    for (const input of [app.elements.tokenInput, app.elements.aiInputTokenInput]) {
      expect(input.hidden).toBe(true)
      expect(input.value).toBe('')
    }
    expect(root.querySelector('[data-settings-loading]')).toBeNull()
    expect(app.elements.fileButton.hidden).toBe(false)
  })

  it.each(['missing', 'network error'])('reveals file selectors after settings fail: %s', async failure => {
    const response = Promise.withResolvers<Response>()
    const root = document.getElementById('app')!
    const started = startApp(root, {
      storage: createStorage().storage,
      createClient: () => ({}),
      createWebView: () => createStubWebView(async () => undefined),
    }, vi.fn(() => response.promise))
    expect(root.querySelector('[data-settings-loading]')).not.toBeNull()
    expect(root.querySelector('button, input, select')).toBeNull()
    vi.advanceTimersToNextFrame()
    vi.advanceTimersToNextFrame()
    await flushMicrotasks()
    if (failure === 'missing') response.resolve(new Response('', { status: 404 }))
    else response.reject(new TypeError('Failed to fetch'))
    const app = await started
    mounted.push(app)
    expect(root.querySelector('[data-settings-loading]')).toBeNull()
    expect(app.elements.fileButton.hidden).toBe(false)
  })

  it('ignores unknown config properties and falls back for invalid field values', () => {
    const createClient = vi.fn(() => ({}))
    const app = createApp(document.getElementById('app')!, {
      location: { hostname: 'localhost', href: 'http://localhost' },
      storage: createStorage().storage,
      createClient,
      createWebView: () => createStubWebView(async () => undefined),
    }, {
      apiBaseUrl: false,
      apiToken: 123,
      unrelatedSetting: { nested: true },
    } as unknown as Parameters<typeof createApp>[2])
    mounted.push(app)
    expect(createClient).toHaveBeenCalledWith({ baseUrl: 'https://api.zoo.dev', token: '' })
    expect(app.state.token).toBe('')
  })

  it('uses configured OAuth settings when there is no API token', () => {
    const createClient = vi.fn(() => ({}))
    mounted.push(createApp(document.getElementById('app')!, {
      location: { hostname: 'viewer.example.com', href: 'https://viewer.example.com' },
      storage: createStorage().storage,
      createClient,
    }, {
      apiBaseUrl: 'https://api.example.com/',
      oauthClientId: 'custom-client',
      oauthRedirectUrl: 'https://viewer.example.com/',
    }))
    expect(createClient).toHaveBeenCalledWith({
      baseUrl: 'https://api.example.com', clientId: 'custom-client',
      redirectUrl: 'https://viewer.example.com', scopes: ['modeling'],
    })
  })

  it('prefers a saved token over the configured token without persisting the configured token', () => {
    const { storage } = createStorage({ 'zoo-api-token': 'saved-token' })
    const app = createApp(document.getElementById('app')!, {
      storage, createClient: () => ({}),
    }, { apiToken: 'configured-token' })
    mounted.push(app)
    expect(app.state.token).toBe('saved-token')
    expect(storage.getItem('zoo-api-token')).toBe('saved-token')
  })

  it('does not show launcher text for API token entry', () => {
    const { storage } = createStorage()
    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => createStubWebView(async () => undefined),
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    expect(app.elements.startButton.getAttribute('title')).toBeNull()
    expect(app.elements.startButton.textContent).not.toContain('Set API token')
  })

  it('does not render diff or explode mode controls', () => {
    const { storage } = createStorage()
    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => createStubWebView(async () => undefined),
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    expect(document.querySelector('[data-diff]')).toBeNull()
    expect(document.querySelector('[data-explode]')).toBeNull()
  })

  it('focuses the token input when a source button is clicked without one', async () => {
    const { storage } = createStorage()
    const showOpenFilePicker = vi.fn(async () => [])
    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: showOpenFilePicker as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => createStubWebView(async () => undefined),
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    app.elements.fileButton.click()
    await flushMicrotasks()

    expect(document.activeElement).toBe(app.elements.tokenInput)
    expect(app.state.token).toBe('')
    expect(app.elements.picker.hidden).toBe(false)
    expect(showOpenFilePicker).not.toHaveBeenCalled()
  })

  it('focuses the viewer surface when the scene is clicked', () => {
    const { storage } = createStorage()
    const webView = createStubWebView(async () => undefined)
    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    app.elements.tokenInput.focus()
    const video = stubVideoRect(webView)

    webView.el.dispatchEvent(
      new MouseEvent('pointerdown', {
        bubbles: true,
        button: 0,
        clientX: 24,
        clientY: 24,
      }),
    )

    expect(document.activeElement).toBe(video)
    expect(video.tabIndex).toBe(-1)
  })

  it('sends one-finger touch swipes as rotate commands over the data channel', () => {
    const { storage } = createStorage()
    const webView = createStubWebView(async () => undefined)
    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)
    stubVideoRect(webView)

    webView.el.dispatchEvent(
      touchEvent('touchstart', [{ identifier: 1, clientX: 20, clientY: 30 }]),
    )
    webView.el.dispatchEvent(
      touchEvent('touchmove', [{ identifier: 1, clientX: 80, clientY: 60 }]),
    )
    webView.el.dispatchEvent(
      touchEvent('touchend', [{ identifier: 1, clientX: 80, clientY: 60 }]),
    )

    const send = webView.rtc!.channel.send
    expect(modelingCommandFromChannelSend(send, 0)).toMatchObject({
      type: 'camera_drag_start',
      interaction: 'rotatetrackball',
      window: { x: 20, y: 30 },
    })
    expect(modelingCommandFromChannelSend(send, 1)).toMatchObject({
      type: 'camera_drag_move',
      interaction: 'rotatetrackball',
      window: { x: 80, y: 60 },
    })
    expect(modelingCommandFromChannelSend(send, 2)).toMatchObject({
      type: 'camera_drag_end',
      interaction: 'rotatetrackball',
      window: { x: 80, y: 60 },
    })
  })

  it('sends two-finger touch gestures as pan and pinch zoom commands', () => {
    const { storage } = createStorage()
    const webView = createStubWebView(async () => undefined)
    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)
    stubVideoRect(webView)

    webView.el.dispatchEvent(
      touchEvent('touchstart', [
        { identifier: 1, clientX: 20, clientY: 40 },
        { identifier: 2, clientX: 120, clientY: 40 },
      ]),
    )
    webView.el.dispatchEvent(
      touchEvent('touchmove', [
        { identifier: 1, clientX: 30, clientY: 50 },
        { identifier: 2, clientX: 150, clientY: 50 },
      ]),
    )

    const send = webView.rtc!.channel.send
    expect(modelingCommandFromChannelSend(send, 0)).toMatchObject({
      type: 'camera_drag_start',
      interaction: 'pan',
      window: { x: 70, y: 40 },
    })
    expect(modelingCommandFromChannelSend(send, 1)).toMatchObject({
      type: 'camera_drag_move',
      interaction: 'pan',
      window: { x: 90, y: 50 },
    })
    expect(modelingCommandFromChannelSend(send, 2)).toMatchObject({
      type: 'default_camera_zoom',
    })
    expect(modelingCommandFromChannelSend(send, 2).magnitude).toBeGreaterThan(0)
  })

  it('shows a browser recommendation banner outside Google Chrome', () => {
    const { storage } = createStorage()
    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/17.4 Safari/605.1.15',
        vendor: 'Apple Computer, Inc.',
      },
      createWebView: () => createStubWebView(async () => undefined),
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    expect(app.elements.browserBanner.hidden).toBe(false)
    expect(app.elements.browserBanner.textContent).toContain(
      'Live reloading only available in',
    )
    expect(
      app.elements.browserBanner.querySelector<HTMLAnchorElement>('.browser-banner-link')?.href,
    ).toBe('https://www.google.com/chrome/')
    expect(
      app.elements.browserBanner.querySelectorAll('.browser-banner-option .browser-banner-icon img')
        .length,
    ).toBe(2)
    expect(
      app.elements.browserBanner.querySelector<HTMLImageElement>(
        '.browser-banner-link img',
      )?.getAttribute('src'),
    ).toBe('./chrome.svg')
  })

  it('shows a version badge in the connection chrome', () => {
    const { storage } = createStorage()
    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => createStubWebView(async () => undefined),
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    expect(app.elements.versionBadge.textContent).toBe('dev')
    expect(app.elements.versionBadge.title).toBe('Version dev')
  })

  it('hides the Chrome download banner in Google Chrome', () => {
    const { storage } = createStorage()
    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
        vendor: 'Google Inc.',
      },
      createWebView: () => createStubWebView(async () => undefined),
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    expect(app.elements.browserBanner.hidden).toBe(true)
  })

  it('hides the Chrome download banner in Microsoft Edge', () => {
    const { storage } = createStorage()
    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36 Edg/135.0.0.0',
        vendor: 'Google Inc.',
      },
      createWebView: () => createStubWebView(async () => undefined),
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    expect(app.elements.browserBanner.hidden).toBe(true)
  })

  it('does not connect before a file or directory is selected', () => {
    const { storage } = createStorage()
    const webView = createTrackedWebView(async () => undefined)
    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)
    const startDispatch = vi.spyOn(app.elements.startButton, 'dispatchEvent')

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.startButton.click()

    expect(startDispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'click' }))
    expect(app.state.executor).toBeNull()
  })

  it('uses OAuth on viewer.zoo.dev without an account preflight and hides the token input', async () => {
    const { storage } = createStorage({
      'zoo-api-token': 'api-token-should-not-be-used',
    })
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: vi.fn(() => null),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      },
    })
    const createClient = vi.fn((options: { token?: string; baseUrl?: string }) => ({
      token: options.token,
      baseUrl: options.baseUrl,
      isReturningFromAuthServer: vi.fn(async () => false),
      getAccessToken: vi.fn(async () => undefined),
      authorize: vi.fn(async () => undefined),
    }))
    const fetch = vi.fn(async () => ({ ok: true, status: 200, headers: new Headers() }))

    try {
      const app = createApp(document.getElementById('app')!, {
        showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
        showDirectoryPicker: vi.fn(async () => {
          throw new DOMException('aborted', 'AbortError')
        }) as typeof window.showDirectoryPicker,
        readClipboardText: vi.fn(async () => ''),
        fetch,
        createClient,
        createWebView: () => createStubWebView(async () => undefined),
        measure: () => ({ width: 640, height: 360 }),
        location: { hostname: 'viewer.zoo.dev', href: 'https://viewer.zoo.dev' },
        storage,
      })
      mounted.push(app)

      await Promise.resolve()
      await Promise.resolve()

      expect(createClient).toHaveBeenCalledWith({
        baseUrl: 'https://api.zoo.dev',
        clientId: '1f68e219-54a0-4577-bbeb-baa55f4cfbe2',
        redirectUrl: 'https://viewer.zoo.dev',
        scopes: ['modeling'],
      })
      expect(fetch).not.toHaveBeenCalled()
      expect(app.state.token).toBe('')
      expect(app.elements.tokenInput.hidden).toBe(true)
    } finally {
      if (originalLocalStorage) {
        Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
      }
    }
  })

  it('uses OAuth client configuration without blocking source selection', async () => {
    const { storage } = createStorage()
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: vi.fn(() => null),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      },
    })
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'cube = 1',
      }),
    }
    const oauthClient: {
      token?: string
      getAccessToken: ReturnType<typeof vi.fn>
      authorize: ReturnType<typeof vi.fn>
      isReturningFromAuthServer: ReturnType<typeof vi.fn>
    } = {
      token: undefined,
      getAccessToken: vi.fn(async () => {
        oauthClient.token = 'oauth-token'
        return { token: { value: 'oauth-token' } }
      }),
      authorize: vi.fn(async () => undefined),
      isReturningFromAuthServer: vi.fn(async () => false),
    }
    const createClient = vi.fn(() => oauthClient)
    const showOpenFilePicker = vi.fn(async () => [
      fileHandle as unknown as FileSystemFileHandle,
    ])

    try {
      const app = createApp(document.getElementById('app')!, {
        showOpenFilePicker,
        showDirectoryPicker: vi.fn(async () => {
          throw new DOMException('aborted', 'AbortError')
        }) as typeof window.showDirectoryPicker,
        readClipboardText: vi.fn(async () => ''),
        createClient,
        createWebView: () => createStubWebView(async () => undefined),
        measure: () => ({ width: 640, height: 360 }),
        location: { hostname: 'viewer.zoo.dev.test', href: 'https://viewer.zoo.dev.test/app?code=1' },
        storage,
      })
      mounted.push(app)

      expect(createClient).toHaveBeenCalledWith({
        baseUrl: 'https://api.zoo.dev',
        clientId: '1f68e219-54a0-4577-bbeb-baa55f4cfbe2',
        redirectUrl: 'https://viewer.zoo.dev',
        scopes: ['modeling'],
      })
      expect(app.elements.tokenInput.hidden).toBe(true)

      app.elements.fileButton.click()
      await flushMicrotasks()

      expect(oauthClient.getAccessToken).not.toHaveBeenCalled()
      expect(oauthClient.authorize).not.toHaveBeenCalled()
      expect(showOpenFilePicker).toHaveBeenCalled()
      expect(app.state.token).toBe('')
      expect(app.state.source?.label).toBe('main.kcl')
    } finally {
      if (originalLocalStorage) {
        Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
      }
    }
  })

  it('opens the file picker in OAuth mode before an app token exists', async () => {
    const { storage } = createStorage()
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: vi.fn(() => null),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      },
    })
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'cube = 1',
      }),
    }
    const oauthClient = {
      token: undefined,
      getAccessToken: vi.fn(async () => undefined),
      authorize: vi.fn(async () => undefined),
      isReturningFromAuthServer: vi.fn(async () => false),
    }
    const showOpenFilePicker = vi.fn(async () => [
      fileHandle as unknown as FileSystemFileHandle,
    ])
    const webViewStart = vi.fn()
    const webView = createStubWebView(async () => undefined, {
      onStartClick: webViewStart,
    })

    try {
      const app = createApp(document.getElementById('app')!, {
        showOpenFilePicker,
        showDirectoryPicker: vi.fn(async () => {
          throw new DOMException('aborted', 'AbortError')
        }) as typeof window.showDirectoryPicker,
        readClipboardText: vi.fn(async () => ''),
        createClient: vi.fn(() => oauthClient),
        createWebView: () => webView,
        measure: () => ({ width: 640, height: 360 }),
        location: { hostname: 'viewer.zoo.dev', href: 'https://viewer.zoo.dev' },
        storage,
      })
      mounted.push(app)

      app.elements.fileButton.click()
      await flushMicrotasks()

      expect(showOpenFilePicker).toHaveBeenCalled()
      expect(app.state.source?.kind).toBe('file')
      expect(webViewStart).toHaveBeenCalledTimes(1)
      expect(oauthClient.getAccessToken).not.toHaveBeenCalled()
      expect(oauthClient.authorize).not.toHaveBeenCalled()
    } finally {
      if (originalLocalStorage) {
        Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
      }
    }
  })

  it('preserves OAuth helper methods while allowing an explicit API token override', async () => {
    const { storage } = createStorage()
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: vi.fn(() => null),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      },
    })
    const oauth2 = {
      getAccessToken: vi.fn(async () => ({ token: { value: 'oauth-token' } })),
      fetchAuthorizationCode: vi.fn(),
      isReturningFromAuthServer: vi.fn(async () => false),
    }
    const oauthClient = {
      token: undefined as string | undefined,
      oauth2,
      getAccessToken: vi.fn(async function (this: { oauth2: typeof oauth2 }) {
        return this.oauth2.getAccessToken()
      }),
      authorize: vi.fn(async function (this: { oauth2: typeof oauth2 }) {
        this.oauth2.fetchAuthorizationCode()
      }),
      isReturningFromAuthServer: vi.fn(async function (this: { oauth2: typeof oauth2 }) {
        return this.oauth2.isReturningFromAuthServer()
      }),
    }

    try {
      const app = createApp(document.getElementById('app')!, {
        showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
        showDirectoryPicker: vi.fn(async () => {
          throw new DOMException('aborted', 'AbortError')
        }) as typeof window.showDirectoryPicker,
        readClipboardText: vi.fn(async () => ''),
        createClient: vi.fn(() => oauthClient),
        createWebView: () => createStubWebView(async () => undefined),
        measure: () => ({ width: 640, height: 360 }),
        location: { hostname: 'viewer.zoo.dev', href: 'https://viewer.zoo.dev' },
        storage,
      })
      mounted.push(app)
      await flushMicrotasks()

      expect(oauth2.isReturningFromAuthServer).toHaveBeenCalled()

      await openAiInputPanel(app)
      setToken(app.elements.aiInputTokenInput, 'api-token')

      await expect(oauth2.getAccessToken()).resolves.toEqual({
        token: { value: 'api-token' },
      })
    } finally {
      if (originalLocalStorage) {
        Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
      }
    }
  })

  it('adapts API-key clients for WebRTC without recursing through OAuth helpers', async () => {
    const { storage } = createStorage()
    const apiKeyClient = {
      token: undefined as string | undefined,
      getAccessToken: vi.fn(async () => {
        throw new Error('local API-key mode should not call client.getAccessToken')
      }),
      authorize: vi.fn(async () => {
        throw new Error('local API-key mode should not redirect to OAuth')
      }),
    }
    let webViewClient: typeof apiKeyClient | undefined

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createClient: vi.fn(() => apiKeyClient),
      createWebView: args => {
        webViewClient = args.zooClient as typeof apiKeyClient
        return createStubWebView(async () => undefined)
      },
      measure: () => ({ width: 640, height: 360 }),
      location: { hostname: '127.0.0.1', href: 'http://127.0.0.1:3000' },
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')

    await expect(webViewClient?.oauth2?.getAccessToken()).resolves.toEqual({
      token: { value: 'api-token' },
    })
    expect(apiKeyClient.getAccessToken).not.toHaveBeenCalled()
    expect(apiKeyClient.authorize).not.toHaveBeenCalled()
  })

  it('reuses the app client and mounts a fresh web view after disconnect', async () => {
    const { storage } = createStorage()
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: vi.fn(() => null),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      },
    })
    const clients: Array<{
      token?: string
      getAccessToken: ReturnType<typeof vi.fn>
      authorize: ReturnType<typeof vi.fn>
      isReturningFromAuthServer: ReturnType<typeof vi.fn>
    }> = []
    const createClient = vi.fn(() => {
      const nextClient = {
        token: undefined,
        getAccessToken: vi.fn(async () => undefined),
        authorize: vi.fn(async () => undefined),
        isReturningFromAuthServer: vi.fn(async () => false),
      }
      clients.push(nextClient)
      return nextClient
    })
    const webView = createTrackedWebView(async () => undefined)
    const createWebView = vi.fn(() => webView)

    try {
      const app = createApp(document.getElementById('app')!, {
        showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
        showDirectoryPicker: vi.fn(async () => {
          throw new DOMException('aborted', 'AbortError')
        }) as typeof window.showDirectoryPicker,
        readClipboardText: vi.fn(async () => ''),
        createClient,
        createWebView,
        measure: () => ({ width: 640, height: 360 }),
        location: { hostname: 'viewer.zoo.dev', href: 'https://viewer.zoo.dev' },
        storage,
      })
      mounted.push(app)

      webView.dispatchEvent(new Event('ready'))
      webView.rtc?.dispatchEvent(new Event('close'))
      await flushMicrotasks()

      expect(createClient).toHaveBeenCalledTimes(1)
      expect(createWebView).toHaveBeenCalledTimes(2)
      expect(createWebView.mock.calls[0]?.[0].zooClient).toBe(clients[0])
      expect(createWebView.mock.calls[1]?.[0].zooClient).toBe(clients[0])
      expect(clients[0]?.oauth2?.getAccessToken).toEqual(expect.any(Function))
      expect(webView.deconstructor).toHaveBeenCalled()
    } finally {
      if (originalLocalStorage) {
        Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
      }
    }
  })

  it('keeps API key auth when running locally', () => {
    const { storage } = createStorage({
      'zoo-api-token': 'local-api-token',
    })
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: vi.fn(() => null),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      },
    })
    const createClient = vi.fn((options: { token?: string; baseUrl?: string }) => ({
      token: options.token,
      baseUrl: options.baseUrl,
    }))

    try {
      const app = createApp(document.getElementById('app')!, {
        showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
        showDirectoryPicker: vi.fn(async () => {
          throw new DOMException('aborted', 'AbortError')
        }) as typeof window.showDirectoryPicker,
        readClipboardText: vi.fn(async () => ''),
        createClient,
        createWebView: () => createStubWebView(async () => undefined),
        measure: () => ({ width: 640, height: 360 }),
        location: { hostname: 'localhost', href: 'http://localhost:3000' },
        storage,
      })
      mounted.push(app)

      expect(createClient).toHaveBeenCalledWith({
        token: 'local-api-token',
        baseUrl: 'https://api.zoo.dev',
      })
      expect(app.state.token).toBe('local-api-token')
      expect(app.elements.tokenInput.hidden).toBe(false)
      expect(app.elements.tokenInput.value).toBe('local-ap*******')
    } finally {
      if (originalLocalStorage) {
        Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
      }
    }
  })

  it('returns token-auth users to the launcher on websocket auth failure', async () => {
    const { storage } = createStorage()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'cube = 1',
      }),
    }
    const webView = createStubWebView(async () => undefined)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    app.elements.startButton.click()
    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()

    webView.rtc?.executor().dispatchEvent(
      new MessageEvent('message', {
        data: {
          from: 'websocket',
          payload: {
            type: 'message',
            data: JSON.stringify({
              success: false,
              errors: [
                {
                  error_code: 'auth_token_invalid',
                  message: 'Auth token invalid',
                },
              ],
            }),
          },
        },
      }),
    )

    expect(app.state.source).toBe(null)
    expect(app.elements.browserBanner.textContent).toContain(
      'Authentication failed. Paste a valid Zoo API token to reconnect.',
    )
  })

  it('asks for a KCL file and associates it with the web view instance', async () => {
    const { storage, values } = createStorage()
    let modified = 1
    let text = 'cube = 1'
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: modified,
        text: async () => text,
      }),
    }
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)
    const createWebView = vi.fn(() => webView)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    app.elements.startButton.click()
    setToken(app.elements.tokenInput, 'api-token-123456789012')
    expect(values.get('zoo-api-token')).toBe('api-token-123456789012')
    expect(app.elements.tokenInput.value).toBe('api-toke**************')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()

    expect(app.state.source?.label).toBe('main.kcl')
    expect(app.elements.picker.style.opacity).toBe('0')
    expect(createWebView).toHaveBeenCalledWith({
      zooClient: expect.anything(),
      size: { width: 640, height: 360 },
    })

    app.state.webView?.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()

    expect(submit).toHaveBeenCalledWith(new Map([['main.kcl', text]]), {
      mainKclPathName: 'main.kcl',
    })
    expect(webView.rtc?.send).toHaveBeenCalledWith(
      expect.stringContaining('"type":"zoom_to_fit"'),
    )

    modified = 2
    text = 'cube = 2'
    await vi.advanceTimersByTimeAsync(1000)

    expect(submit).toHaveBeenCalledTimes(2)
  })

  it('starts a poller after the web view connects', async () => {
    const { storage } = createStorage()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'cube = 1',
      }),
    }
    const webView = createStubWebView(async () => undefined)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    app.elements.startButton.click()
    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))

    expect(app.state.pollTimer).not.toBe(0)
  })

  it('resets to the launcher when a previously selected file disappears during polling', async () => {
    const { storage } = createStorage()
    let missing = false
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => {
        if (missing) {
          throw new DOMException('missing', 'NotFoundError')
        }
        return {
          lastModified: 1,
          text: async () => 'cube = 1',
        }
      },
    }
    const submit = vi.fn(async () => undefined)
    const webView = createTrackedWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    ;(webView.rtc?.send as ReturnType<typeof vi.fn>).mockImplementation(async message => {
      if (!String(message).includes('"type":"set_selection_filter"')) {
        return undefined
      }
      const requestId = JSON.parse(String(message)).cmd_id
      return encodeMsgpack({
        request_id: requestId,
        success: true,
        resp: {
          type: 'modeling',
          data: { modeling_response: { type: 'set_selection_filter', data: {} } },
        },
      })
    })

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    await flushMicrotasks()

    missing = true
    await vi.advanceTimersByTimeAsync(1000)
    await flushMicrotasks()

    expect(app.state.source).toBeNull()
    expect(app.state.disconnectMessage).toContain('could not be found')
    expect(app.state.pollTimer).toBe(0)
  })

  it('uses the selected file name as the execute entrypoint for single-file sources', async () => {
    const { storage } = createStorage()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'widget.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'cube = 1',
      }),
    }
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    ;(webView.rtc?.send as ReturnType<typeof vi.fn>).mockImplementation(async message => {
      if (!String(message).includes('"type":"set_selection_filter"')) {
        return undefined
      }
      const requestId = JSON.parse(String(message)).cmd_id
      return encodeMsgpack({
        request_id: requestId,
        success: true,
        resp: {
          type: 'modeling',
          data: { modeling_response: { type: 'set_selection_filter', data: {} } },
        },
      })
    })

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()

    expect(submit).toHaveBeenCalledWith(new Map([['widget.kcl', 'cube = 1']]), {
      mainKclPathName: 'widget.kcl',
    })
  })

  it('stalls the poller while a render is running', async () => {
    const { storage } = createStorage()
    const run = deferred()
    let modified = 1
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: modified,
        text: async () => 'cube = 1',
      }),
    }
    const submit = vi.fn(() => run.promise)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    app.elements.startButton.click()
    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()

    expect(submit).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)

    modified = 2
    await vi.advanceTimersByTimeAsync(1000)

    expect(submit).toHaveBeenCalledTimes(1)

    run.resolve(undefined)
    await Promise.resolve()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(0)

    expect(vi.getTimerCount()).toBe(1)
  })

  it('restarts polling when the tab returns to the foreground', async () => {
    const { storage } = createStorage()
    let hidden = false
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    })

    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'cube = 1',
      }),
    }
    const webView = createStubWebView(async () => undefined)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      document,
      storage,
    })
    mounted.push(app)

    app.elements.startButton.click()
    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))

    expect(app.state.pollTimer).not.toBe(0)

    hidden = true
    document.dispatchEvent(new Event('visibilitychange'))
    expect(app.state.pollTimer).toBe(0)

    hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    expect(app.state.pollTimer).not.toBe(0)
  })

  it('orients the main view from the Views panel', async () => {
    const { storage } = createStorage()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'cube = 1',
      }),
    }
    const webView = createStubWebView(async () => ({
      exec_outcome: {
        artifactGraph: {
          'named-view-detail': {
            type: 'namedView',
            id: 'named-view-detail',
            name: 'Detail',
            baseline: 'show',
            showIds: [],
            hideIds: ['body-path'],
            camera: {
              look: {
                type: 'directed',
                direction: { x: 0, y: 1, z: 0 },
                up: { x: 0, y: 0, z: 1 },
              },
              target: { x: 10, y: 20, z: 30 },
              distance: 50,
              projection: 'perspective',
            },
          },
          'body-path': {
            type: 'path',
            id: 'body-path',
            consumed: false,
          },
        },
      },
    }))

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)

    expect(app.elements.viewsPanel.hidden).toBe(true)
    app.elements.viewsToggleButton.click()
    expect(app.elements.viewsPanel.hidden).toBe(false)
    expect(app.elements.viewsPanel.textContent).toContain('Orientations')
    expect(app.elements.viewsPanel.textContent).toContain('Named Views')
    expect(
      Array.from(
        app.elements.viewsPanel.querySelectorAll<HTMLButtonElement>(
          '[data-orientation]',
        ),
        button => button.querySelector('span')?.textContent,
      ),
    ).toEqual(['Top', 'Front', 'Left', 'Right', 'Back', 'Bottom'])
    expect(app.elements.viewsPanel.querySelectorAll('.orientation-cube')).toHaveLength(6)
    expect(
      Array.from(app.elements.namedViewsList.querySelectorAll('button'), button =>
        button.textContent,
      ),
    ).toEqual(['Detail'])
    app.elements.orientationOptions
      .querySelector<HTMLElement>('[data-orientation="left"] span')!
      .click()

    const request = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.findLast(
      ([message]) =>
        String(message).includes('"type":"modeling_cmd_batch_req"') &&
        String(message).includes('"type":"default_camera_look_at"') &&
        String(message).includes('"type":"zoom_to_fit"'),
    )?.[0]

    expect(request).toBeTruthy()
    const parsed = JSON.parse(String(request))
    expect(parsed.requests[0].cmd).toMatchObject({
      type: 'default_camera_look_at',
      vantage: { x: -128, y: 0, z: 0 },
      up: { x: 0, y: 0, z: 1 },
    })
    expect(parsed.requests[1].cmd).toMatchObject({
      type: 'zoom_to_fit',
      object_ids: [],
      padding: 0.1,
    })

    app.elements.namedViewsList.querySelector<HTMLButtonElement>('button')!.click()
    const namedViewMessage = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]
    const namedViewRequest = JSON.parse(String(namedViewMessage))
    expect(namedViewRequest.requests.map(({ cmd }: { cmd: { type: string } }) => cmd.type)).toEqual([
      'object_visible',
      'default_camera_set_perspective',
      'default_camera_look_at',
    ])
    expect(namedViewRequest.requests[0].cmd).toEqual({
      type: 'object_visible',
      object_id: 'body-path',
      hidden: true,
    })
    expect(namedViewRequest.requests[2].cmd).toMatchObject({
      center: { x: 10, y: 20, z: 30 },
      vantage: { x: 10, y: -30, z: 30 },
      up: { x: 0, y: 0, z: 1 },
    })
  })

  it('shows a disconnect button only after connection and tears down on click', async () => {
    const { storage } = createStorage()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'cube = 1',
      }),
    }
    const webView = createTrackedWebView(async () => undefined)
    const createWebView = vi.fn(() => webView)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    expect(app.elements.disconnectButton.hidden).toBe(true)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))

    expect(app.elements.disconnectButton.hidden).toBe(false)

    app.elements.disconnectButton.click()

    expect(webView.deconstructor).toHaveBeenCalled()
    expect(createWebView).toHaveBeenCalledTimes(2)
    expect(app.state.executor).toBeNull()
    expect(app.state.source).toBeNull()
    expect(app.elements.disconnectButton.hidden).toBe(true)
    expect(app.elements.picker.style.opacity).toBe('1')
  })

  it('shows one outgoing command capsule for each sent engine message', async () => {
    const { storage } = createStorage()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        size: 8,
        text: async () => 'cube = 1',
      }),
    }
    const webView = createTrackedWebView(async () => undefined)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    expect(app.elements.commandIndicatorRow.hidden).toBe(true)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))

    expect(app.elements.commandIndicatorRow.hidden).toBe(false)
    expect(app.elements.commandIndicator.querySelectorAll('.command-indicator-capsule')).toHaveLength(0)

    app.elements.edgesButton.click()

    expect(app.elements.commandIndicator.querySelectorAll('.command-indicator-capsule')).toHaveLength(1)
    expect(webView.rtc?.send).toHaveBeenCalled()

    app.elements.commandIndicator
      .querySelector('.command-indicator-capsule')
      ?.dispatchEvent(new Event('animationend'))
    expect(app.elements.commandIndicator.querySelectorAll('.command-indicator-capsule')).toHaveLength(0)
  })

  it('tracks the unprocessed response ratio in the shared bar', async () => {
    const { storage } = createStorage()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        size: 8,
        text: async () => 'cube = 1',
      }),
    }
    const webView = createTrackedWebView(async () => undefined)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await waitFor(() => app.elements.commandIndicator.dataset.active === 'false')

    app.elements.edgesButton.click()

    expect(app.elements.commandIndicator.dataset.active).toBe('true')
    expect(app.elements.commandIndicatorFill.style.transform).toBe('scaleX(1)')

    const requestId = JSON.parse(webView.rtc!.send.mock.calls.at(-1)![0]).batch_id
    webView.rtc!.executor().dispatchEvent(
      new MessageEvent('message', {
        data: {
          from: 'websocket',
          payload: {
            type: 'message',
            data: {
              success: true,
              request_id: requestId,
              resp: {
                type: 'modeling',
                data: {
                  modeling_response: {
                    type: 'set_edge_visibility',
                    data: {},
                  },
                },
              },
            },
          },
        },
      }),
    )

    expect(app.elements.commandIndicator.dataset.active).toBe('false')
    expect(app.elements.commandIndicatorFill.style.transform).toBe('scaleX(0)')
  })

  it('clears the shared bar when export responses arrive', async () => {
    const { storage } = createStorage()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        size: 8,
        text: async () => 'cube = 1',
      }),
    }
    const webView = createTrackedWebView(async () => undefined)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await waitFor(() => app.elements.commandIndicator.dataset.active === 'false')

    app.elements.exportToggleButton.click()
    ;(webView.rtc?.send as ReturnType<typeof vi.fn>).mockImplementation(async message => {
      if (!String(message).includes('"type":"export3d"')) {
        return undefined
      }
      const exportRequestId = JSON.parse(String(message)).cmd_id
      return encodeMsgpack({
        request_id: exportRequestId,
        success: true,
        resp: {
          type: 'export',
          data: {
            files: [{ name: 'main.step', contents: 'U1RFUCBkYXRh' }],
          },
        },
      })
    })

    app.elements.exportOptions
      .querySelector<HTMLButtonElement>('[data-export-format="step"]')!
      .click()

    expect(app.elements.commandIndicator.dataset.active).toBe('true')
    expect(app.elements.commandIndicatorFill.style.transform).toBe('scaleX(1)')

    await flushMicrotasks()

    expect(app.elements.exportStatus.textContent).toBe('Downloaded main.step')
    expect(app.elements.commandIndicator.dataset.active).toBe('false')
    expect(app.elements.commandIndicatorFill.style.transform).toBe('scaleX(0)')
  })

  it('lights the command indicator during model render and shows websocket-send capsules', async () => {
    const { storage } = createStorage()
    const run = deferred()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        size: 8,
        text: async () => 'cube = 1',
      }),
    }
    const submit = vi.fn(() => run.promise)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await waitFor(() => app.elements.commandIndicator.dataset.active === 'false')
    await vi.runOnlyPendingTimersAsync()

    expect(submit).toHaveBeenCalledTimes(1)
    await waitFor(() => app.elements.commandIndicator.dataset.loading === 'true')

    expect(app.elements.commandIndicatorRow.hidden).toBe(false)
    expect(app.elements.disconnectButton.hidden).toBe(false)
    expect(app.elements.commandIndicator.querySelectorAll('.command-indicator-capsule')).toHaveLength(0)
    const layoutReads = vi.spyOn(app.elements.commandIndicatorDot, 'offsetWidth', 'get')

    webView.rtc?.executor().dispatchEvent(
      new MessageEvent('message', {
        data: {
          to: 'websocket',
          payload: {
            type: 'send',
            data: JSON.stringify({
              type: 'modeling_cmd_batch_req',
              batch_id: 'render-batch-1',
              responses: true,
              requests: [
                {
                  cmd_id: 'render-command-1',
                  cmd: {
                    type: 'object_set_material_params_pbr',
                    object_id: 'part-1',
                    color: { r: 1, g: 1, b: 1, a: 1 },
                    metalness: 0,
                    roughness: 0,
                    ambient_occlusion: 0,
                  },
                },
              ],
            }),
          },
        },
      }),
    )

    expect(layoutReads).not.toHaveBeenCalled()
    layoutReads.mockRestore()
    expect(app.elements.commandIndicator.querySelectorAll('.command-indicator-capsule')).toHaveLength(1)
    expect(app.elements.commandIndicator.dataset.active).toBe('true')
    expect(app.elements.commandIndicatorFill.style.transform).toBe('scaleX(1)')

    webView.rtc?.executor().dispatchEvent(
      new MessageEvent('message', {
        data: {
          from: 'websocket',
          payload: {
            type: 'message',
            data: {
              success: true,
              request_id: 'render-batch-1',
              resp: {
                type: 'modeling_batch',
                data: { responses: {} },
              },
            },
          },
        },
      }),
    )

    expect(app.elements.commandIndicator.dataset.active).toBe('false')
    expect(app.elements.commandIndicatorFill.style.transform).toBe('scaleX(0)')
  })

  it('toggles no ui mode and keeps the control available', async () => {
    const { storage } = createStorage()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'cube = 1',
      }),
    }
    const webView = createStubWebView(async () => undefined)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    expect(app.elements.noUiToggleButton.hidden).toBe(true)
    expect(document.getElementById('app')?.classList.contains('no-ui-mode')).toBe(false)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await flushMicrotasks()

    expect(app.elements.noUiToggleButton.hidden).toBe(false)

    app.elements.noUiToggleButton.click()

    expect(app.state.noUiMode).toBe(true)
    expect(document.getElementById('app')?.classList.contains('no-ui-mode')).toBe(true)
    expect(app.elements.noUiToggleButton.hidden).toBe(false)

    app.elements.noUiToggleButton.click()

    expect(app.state.noUiMode).toBe(false)
    expect(document.getElementById('app')?.classList.contains('no-ui-mode')).toBe(false)
  })

  it('returns to the launcher with a disconnect banner when rtc closes', async () => {
    const { storage } = createStorage()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'cube = 1',
      }),
    }
    const webView = createTrackedWebView(async () => undefined)
    const createWebView = vi.fn(() => webView)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))

    webView.rtc?.dispatchEvent(new Event('close'))
    await Promise.resolve()

    expect(webView.deconstructor).toHaveBeenCalled()
    expect(createWebView).toHaveBeenCalledTimes(2)
    expect(app.state.source).toBeNull()
    expect(app.state.executor).toBeNull()
    expect(app.elements.picker.style.opacity).toBe('1')
    expect(app.elements.browserBanner.hidden).toBe(false)
    expect(app.elements.browserBanner.textContent).toContain(
      'Disconnected from Zoo. Choose a file, project, or clipboard contents to reconnect.',
    )
  })

  it('shows an edge toggle only when connected and sends edge visibility commands', async () => {
    const { storage } = createStorage()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'cube = 1',
      }),
    }
    const webView = createStubWebView(async () => undefined)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    expect(app.elements.edgesButton.hidden).toBe(true)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))

    expect(app.elements.edgesButton.hidden).toBe(false)
    expect(app.elements.edgesButton.dataset.active).toBe('true')

    app.elements.edgesButton.click()

    expect(app.elements.edgesButton.dataset.active).toBe('false')
    expect(webView.rtc?.send).toHaveBeenCalledWith(
      expect.stringContaining('"type":"edge_lines_visible"'),
    )
    expect(webView.rtc?.send).toHaveBeenCalledWith(expect.stringContaining('"hidden":true'))
  })

  it('shows an xray toggle only when connected and preserves tracked material that arrives after execution resolves', async () => {
    const { storage } = createStorage()
    const execution = deferred()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'part = extrude(profile001, length = 1)',
      }),
    }
    const webView = createStubWebView(async () => execution.promise)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    expect(app.elements.xrayButton.hidden).toBe(true)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)

    const executor = webView.rtc?.executor()
    execution.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(0)

    const sceneGetEntityIdsCall = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.find(
      ([message]) => String(message).includes('"type":"scene_get_entity_ids"'),
    )?.[0]
    expect(sceneGetEntityIdsCall).toBeTruthy()

    executor?.dispatchEvent(
      new MessageEvent('message', {
        data: {
          from: 'websocket',
          payload: {
            type: 'message',
            data: JSON.stringify({
              success: true,
              request_id: JSON.parse(String(sceneGetEntityIdsCall)).cmd_id,
              resp: {
                type: 'modeling',
                data: {
                  modeling_response: {
                    type: 'scene_get_entity_ids',
                    data: {
                      entity_ids: [['solid-object-1']],
                    },
                  },
                },
              },
            }),
          },
        },
      }),
    )
    executor?.dispatchEvent(
      new MessageEvent('message', {
        data: {
          from: 'websocket',
          payload: {
            type: 'message',
            data: JSON.stringify({
              success: true,
              request_id: 'batch-request-id',
              resp: {
                type: 'modeling_batch',
                data: {
                  responses: {
                    'extrude-solid-1': {
                      response: {
                        type: 'extrude',
                        data: {},
                      },
                    },
                  },
                },
              },
            }),
          },
        },
      }),
    )
    executor?.dispatchEvent(
      new MessageEvent('message', {
        data: {
          to: 'websocket',
          payload: {
            type: 'send',
            data: {
              cmd_id: 'material-1',
              cmd: {
                type: 'object_set_material_params_pbr',
                object_id: 'solid-object-1',
                color: { r: 0.2, g: 0.4, b: 0.6, a: 0.7 },
                metalness: 0.8,
                roughness: 0.3,
                ambient_occlusion: 0.1,
              },
            },
          },
        },
      }),
    )

    expect(app.elements.xrayButton.hidden).toBe(false)

    app.elements.xrayButton.click()

    const xrayOnCall = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.findLast(
      ([message]) => String(message).includes('"type":"set_order_independent_transparency"'),
    )?.[0]
    expect(xrayOnCall).toBeTruthy()
    const xrayOnBatch = JSON.parse(String(xrayOnCall)) as {
      requests: Array<{
        cmd: {
          type: string
          enabled?: boolean
          object_id?: string
          color?: { r: number; g: number; b: number; a: number }
          metalness?: number
          roughness?: number
          ambient_occlusion?: number
        }
      }>
    }
    expect(xrayOnBatch.requests[0]?.cmd).toEqual({
      type: 'set_order_independent_transparency',
      enabled: true,
    })
    expect(xrayOnBatch.requests.slice(1).map(request => ({ cmd: request.cmd }))).toEqual([
      {
        cmd: {
          type: 'object_set_material_params_pbr',
          object_id: 'solid-object-1',
          color: { r: 0.2, g: 0.4, b: 0.6, a: 0.22 },
          metalness: 0.8,
          roughness: 0.3,
          ambient_occlusion: 0.1,
        },
      },
    ])
    expect(app.elements.xrayOpacityInput.hidden).toBe(false)

    app.elements.xrayOpacityInput.value = '0.6'
    app.elements.xrayOpacityInput.dispatchEvent(new Event('input', { bubbles: true }))

    const xrayOpacityCall = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.findLast(
      ([message]) =>
        String(message).includes('"type":"set_order_independent_transparency"') &&
        message !== xrayOnCall,
    )?.[0]
    expect(xrayOpacityCall).toBeTruthy()
    const xrayOpacityBatch = JSON.parse(String(xrayOpacityCall)) as {
      requests: Array<{
        cmd: {
          type: string
          object_id?: string
          color?: { r: number; g: number; b: number; a: number }
        }
      }>
    }
    expect(xrayOpacityBatch.requests[1]?.cmd).toMatchObject({
      type: 'object_set_material_params_pbr',
      object_id: 'solid-object-1',
      color: { r: 0.2, g: 0.4, b: 0.6, a: 0.6 },
    })

    app.elements.xrayButton.click()

    const xrayOffCall = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.findLast(
      ([message]) =>
        String(message).includes('"type":"set_order_independent_transparency"') &&
        message !== xrayOnCall &&
        message !== xrayOpacityCall,
    )?.[0]
    expect(xrayOffCall).toBeTruthy()
    const xrayOffBatch = JSON.parse(String(xrayOffCall)) as {
      requests: Array<{
        cmd: {
          type: string
          enabled?: boolean
          object_id?: string
          color?: { r: number; g: number; b: number; a: number }
          metalness?: number
          roughness?: number
          ambient_occlusion?: number
        }
      }>
    }
    expect(xrayOffBatch.requests[0]?.cmd).toEqual({
      type: 'set_order_independent_transparency',
      enabled: true,
    })
    expect(xrayOffBatch.requests.slice(1).map(request => ({ cmd: request.cmd }))).toEqual([
      {
        cmd: {
          type: 'object_set_material_params_pbr',
          object_id: 'solid-object-1',
          color: { r: 0.2, g: 0.4, b: 0.6, a: 0.7 },
          metalness: 0.8,
          roughness: 0.3,
          ambient_occlusion: 0.1,
        },
      },
    ])
    expect(app.elements.xrayOpacityInput.hidden).toBe(true)
  })

  it('reapplies tracked body materials onto resolved solid scene objects in normal mode', async () => {
    const { storage } = createStorage()
    const execution = deferred()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'part = extrude(profile001, length = 1)',
      }),
    }
    const webView = createStubWebView(async () => execution.promise)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)

    const executor = webView.rtc?.executor()
    execution.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(0)

    const sceneGetEntityIdsCall = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.find(
      ([message]) => String(message).includes('"type":"scene_get_entity_ids"'),
    )?.[0]
    expect(sceneGetEntityIdsCall).toBeTruthy()

    executor?.dispatchEvent(
      new MessageEvent('message', {
        data: {
          from: 'websocket',
          payload: {
            type: 'message',
            data: JSON.stringify({
              success: true,
              request_id: 'batch-request-id',
              resp: {
                type: 'modeling_batch',
                data: {
                  responses: {
                    'extrude-solid-1': {
                      response: {
                        type: 'extrude',
                        data: {},
                      },
                    },
                  },
                },
              },
            }),
          },
        },
      }),
    )

    executor?.dispatchEvent(
      new MessageEvent('message', {
        data: {
          to: 'websocket',
          payload: {
            type: 'send',
            data: {
              cmd_id: 'material-1',
              cmd: {
                type: 'object_set_material_params_pbr',
                object_id: 'extrude-solid-1',
                color: { r: 0.2, g: 0.4, b: 0.6, a: 0.7 },
                metalness: 0.8,
                roughness: 0.3,
                ambient_occlusion: 0.1,
              },
            },
          },
        },
      }),
    )

    executor?.dispatchEvent(
      new MessageEvent('message', {
        data: {
          from: 'websocket',
          payload: {
            type: 'message',
            data: JSON.stringify({
              success: true,
              request_id: JSON.parse(String(sceneGetEntityIdsCall)).cmd_id,
              resp: {
                type: 'modeling',
                data: {
                  modeling_response: {
                    type: 'scene_get_entity_ids',
                    data: {
                      entity_ids: [['solid-object-1']],
                    },
                  },
                },
              },
            }),
          },
        },
      }),
    )

    const recolorCall = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.findLast(
      ([message]) =>
        String(message).includes('"type":"object_set_material_params_pbr"') &&
        String(message).includes('"object_id":"solid-object-1"'),
    )?.[0]
    expect(recolorCall).toBeTruthy()

    const recolorBatch = JSON.parse(String(recolorCall)) as {
      requests: Array<{
        cmd: {
          type: string
          object_id?: string
          color?: { r: number; g: number; b: number; a: number }
          metalness?: number
          roughness?: number
          ambient_occlusion?: number
        }
      }>
    }
    expect(recolorBatch.requests.slice(1).map(request => ({ cmd: request.cmd }))).toEqual([
      {
        cmd: {
          type: 'object_set_material_params_pbr',
          object_id: 'solid-object-1',
          color: { r: 0.2, g: 0.4, b: 0.6, a: 0.7 },
          metalness: 0.8,
          roughness: 0.3,
          ambient_occlusion: 0.1,
        },
      },
    ])
  })

  it('defaults to face/edge selection and lets users switch to bodies', async () => {
    const { storage } = createStorage()
    const execution = deferred()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'part = extrude(profile001, length = 1)',
      }),
    }
    const webView = createStubWebView(async () => execution.promise)
    webView.el.getBoundingClientRect = () =>
      ({
        left: 10,
        top: 20,
        width: 640,
        height: 360,
        right: 650,
        bottom: 380,
        x: 10,
        y: 20,
        toJSON: () => undefined,
      }) as DOMRect

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)

    const executor = webView.rtc?.executor()
    execution.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(0)

    const selectionFilterCall = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.find(
      ([message]) => String(message).includes('"type":"set_selection_filter"'),
    )?.[0]
    expect(selectionFilterCall).toBeTruthy()
    expect(JSON.parse(String(selectionFilterCall))).toMatchObject({
      type: 'modeling_cmd_req',
      cmd: {
        type: 'set_selection_filter',
        filter: ['face', 'edge'],
      },
    })
    expect(app.elements.selectionUuidValue.hidden).toBe(false)
    expect(app.elements.selectionUuidValue.textContent).toBe('N/A')
    expect(app.elements.selectionKclValue.hidden).toBe(true)
    expect(app.elements.selectionKclValue.textContent).toBe('')
    expect(app.elements.selectionModeBodyButton.hidden).toBe(false)
    expect(app.elements.selectionModeFeatureButton.hidden).toBe(false)
    expect(app.elements.selectionModeBodyButton.dataset.active).toBe('false')
    expect(app.elements.selectionModeFeatureButton.dataset.active).toBe('true')

    app.elements.selectionModeBodyButton.click()
    const bodySelectionFilterCall = (
      webView.rtc?.send as ReturnType<typeof vi.fn>
    ).mock.calls.findLast(([message]) => String(message).includes('"type":"set_selection_filter"'))?.[0]
    expect(bodySelectionFilterCall).toBeTruthy()
    expect(JSON.parse(String(bodySelectionFilterCall))).toMatchObject({
      type: 'modeling_cmd_req',
      cmd: {
        type: 'set_selection_filter',
        filter: ['solid3d'],
      },
    })
    expect(app.elements.selectionModeBodyButton.dataset.active).toBe('true')
    expect(app.elements.selectionModeFeatureButton.dataset.active).toBe('false')
  })

  it('shows and copies the UUID from the direct selection response', async () => {
    const { storage } = createStorage()
    const writeClipboardText = vi.fn(async () => undefined)
    const execution = deferred()
    const sourceText = 'body = cube()\nfillet(body)\n'
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        size: sourceText.length,
        text: async () => sourceText,
      }),
    }
    const webView = createStubWebView(async () => execution.promise)
    Object.defineProperty(webView.el, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
        right: 100,
        bottom: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    })
    const video = webView.el.querySelector('video') as HTMLVideoElement
    Object.defineProperty(video, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
        right: 100,
        bottom: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    })
    Object.defineProperty(video, 'videoWidth', {
      configurable: true,
      value: 200,
    })
    Object.defineProperty(video, 'videoHeight', {
      configurable: true,
      value: 300,
    })

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      writeClipboardText,
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)

    const executor = webView.rtc?.executor()
    execution.resolve({
      exec_outcome: {
        filenames: { 0: 'main.kcl' },
        variables: {
          body: {
            type: 'Solid',
          },
          profile: {
            type: 'Sketch',
          },
        },
        artifactGraph: {},
        operations: [
          {
            type: 'StdLibCall',
            name: 'extrude',
            sourceRange: [0, 'body = cube()'.length, 0],
          },
        ],
      },
    })
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(0)

    executor?.dispatchEvent(
      new MessageEvent('message', {
        data: {
          from: 'websocket',
          payload: {
            type: 'message',
            data: JSON.stringify({
              success: true,
              request_id: 'body-1',
              resp: {
                type: 'modeling',
                data: {
                  modeling_response: {
                    type: 'extrude',
                    data: {
                      solid_id: 'artifact-solid-1',
                    },
                  },
                },
              },
            }),
          },
        },
      }),
    )

    const sceneCall = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.findLast(
      ([message]) => String(message).includes('"type":"scene_get_entity_ids"'),
    )?.[0]
    expect(sceneCall).toBeTruthy()
    executor?.dispatchEvent(
      new MessageEvent('message', {
        data: {
          from: 'websocket',
          payload: {
            type: 'message',
            data: JSON.stringify({
              success: true,
              request_id: JSON.parse(String(sceneCall)).cmd_id,
              resp: {
                type: 'modeling',
                data: {
                  modeling_response: {
                    type: 'scene_get_entity_ids',
                    data: {
                      entity_ids: [['scene-solid-1']],
                    },
                  },
                },
              },
            }),
          },
        },
      }),
    )
    await flushMicrotasks()

    app.elements.selectionModeBodyButton.click()
    await flushMicrotasks()

    ;(webView.rtc?.send as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(
        JSON.stringify({
          success: true,
          resp: {
            type: 'modeling',
            data: {
              modeling_response: {
                type: 'set_selection_filter',
                data: {},
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          success: true,
          resp: {
            type: 'modeling',
            data: {
              modeling_response: {
                type: 'select_with_point',
                data: {
                  entity_id: 'scene-solid-1',
                },
              },
            },
          },
        }),
      )
    webView.el.dispatchEvent(
      new MouseEvent('pointerdown', {
        bubbles: true,
        button: 0,
        clientX: 40,
        clientY: 70,
      }),
    )
    webView.el.dispatchEvent(
      new MouseEvent('pointerup', {
        bubbles: true,
        button: 0,
        clientX: 40,
        clientY: 70,
      }),
    )
    await flushMicrotasks()
    const selectCall = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.findLast(
      ([message]) => String(message).includes('"type":"select_with_point"'),
    )?.[0]
    expect(selectCall).toBeTruthy()
    expect(JSON.parse(String(selectCall))).toMatchObject({
      type: 'modeling_cmd_req',
      cmd: {
        type: 'select_with_point',
        selected_at_window: { x: 80, y: 210 },
        selection_type: 'replace',
      },
    })
    expect(window.zooSelectedFeatures).toEqual([
      { type: 'solid3d', uuid: 'scene-solid-1' },
    ])
    expect(app.elements.selectionUuidValue.hidden).toBe(false)
    expect(app.elements.selectionUuidValue.textContent).toBe('scene-solid-1')
    expect(app.elements.selectionUuidValue.title).toBe('solid3d UUID: scene-solid-1')
    expect(app.elements.selectionKclValue.textContent).toBe('body')
    expect(app.elements.selectionKclValue.hidden).toBe(false)
    const selectionCluster = app.elements.selectionUuidValue.closest('.selection-cluster')
    expect(selectionCluster).not.toBeNull()
    expect(selectionCluster!.querySelector('[data-selection-mode-body]')).not.toBeNull()
    expect(selectionCluster!.querySelector('[data-selection-mode-feature]')).not.toBeNull()
    expect(document.querySelector('[data-selection-popover]')).toBeNull()
    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    expect(app.elements.selectionUuidValue.hidden).toBe(false)
    app.elements.selectionUuidValue.click()
    expect(writeClipboardText).toHaveBeenCalledWith('scene-solid-1')
    expect(
      (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.some(([message]) =>
        String(message).includes('"type":"default_camera_get_settings"'),
      ),
    ).toBe(false)
    expect(
      (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.some(([message]) =>
        String(message).includes('"type":"default_camera_center_to_selection"'),
      ),
    ).toBe(false)
  })

  it('shows face and edge UUIDs while resolving their parent solid object', async () => {
    const { storage } = createStorage()
    const execution = deferred()
    const sourceText = 'body = cube()\nfillet(body)\n'
    const snippet = 'fillet(body)'
    const snippetStart = sourceText.indexOf(snippet)
    const snippetEnd = snippetStart + snippet.length
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        size: sourceText.length,
        text: async () => sourceText,
      }),
    }
    const webView = createStubWebView(async () => execution.promise)
    Object.defineProperty(webView.el, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
        right: 100,
        bottom: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    })
    const video = webView.el.querySelector('video') as HTMLVideoElement
    Object.defineProperty(video, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
        right: 100,
        bottom: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    })
    Object.defineProperty(video, 'videoWidth', {
      configurable: true,
      value: 200,
    })
    Object.defineProperty(video, 'videoHeight', {
      configurable: true,
      value: 300,
    })

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)

    const executor = webView.rtc?.executor()
    execution.resolve({
      exec_outcome: {
        filenames: { 0: 'main.kcl' },
        artifactGraph: {
          'artifact-solid-1': {
            type: 'sweep',
            codeRef: {
              range: [snippetStart, snippetEnd, 0],
            },
            childId: 'solid-node-1',
          },
          'solid-node-1': {
            type: 'solid3d',
            entity_id: 'scene-solid-1',
          },
        },
      },
    })
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(0)

    executor?.dispatchEvent(
      new MessageEvent('message', {
        data: {
          from: 'websocket',
          payload: {
            type: 'message',
            data: JSON.stringify({
              success: true,
              request_id: 'body-1',
              resp: {
                type: 'modeling',
                data: {
                  modeling_response: {
                    type: 'extrude',
                    data: {
                      solid_id: 'artifact-solid-1',
                    },
                  },
                },
              },
            }),
          },
        },
      }),
    )

    const sceneCall = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.findLast(
      ([message]) => String(message).includes('"type":"scene_get_entity_ids"'),
    )?.[0]
    expect(sceneCall).toBeTruthy()
    executor?.dispatchEvent(
      new MessageEvent('message', {
        data: {
          from: 'websocket',
          payload: {
            type: 'message',
            data: JSON.stringify({
              success: true,
              request_id: JSON.parse(String(sceneCall)).cmd_id,
              resp: {
                type: 'modeling',
                data: {
                  modeling_response: {
                    type: 'scene_get_entity_ids',
                    data: {
                      entity_ids: [['scene-solid-1']],
                    },
                  },
                },
              },
            }),
          },
        },
      }),
    )
    await flushMicrotasks()

    app.elements.selectionModeFeatureButton.click()
    await flushMicrotasks()

    ;(webView.rtc?.send as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(
        JSON.stringify({
          success: true,
          resp: {
            type: 'modeling',
            data: {
              modeling_response: {
                type: 'set_selection_filter',
                data: {},
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          success: true,
          resp: {
            type: 'modeling',
            data: {
              modeling_response: {
                type: 'select_with_point',
                data: {
                  entity_id: 'scene-edge-1',
                },
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          success: true,
          resp: {
            type: 'modeling',
            data: {
              modeling_response: {
                type: 'select_get',
                data: {
                  entity_ids: ['scene-edge-1'],
                },
              },
            },
          },
        }),
      )
    webView.el.dispatchEvent(
      new MouseEvent('pointerdown', {
        bubbles: true,
        button: 0,
        clientX: 40,
        clientY: 70,
      }),
    )
    webView.el.dispatchEvent(
      new MouseEvent('pointerup', {
        bubbles: true,
        button: 0,
        clientX: 40,
        clientY: 70,
      }),
    )
    await flushMicrotasks()

    const parentLookupCall = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.findLast(
      ([message]) => String(message).includes('"type":"entity_get_parent_id"'),
    )?.[0]
    expect(parentLookupCall).toBeTruthy()
    const parentLookupRequest = JSON.parse(String(parentLookupCall)) as {
      cmd_id: string
      cmd: { entity_id?: string }
    }
    expect(parentLookupRequest.cmd.entity_id).toBe('scene-edge-1')
    ;(webView.rtc?.send as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      JSON.stringify({
        success: true,
        resp: {
          type: 'modeling',
          data: {
            modeling_response: {
              type: 'entity_get_primitive_index',
              data: {
                primitive_index: 2,
                entity_type: 'edge',
              },
            },
          },
        },
      }),
    )
    executor?.dispatchEvent(
      new MessageEvent('message', {
        data: {
          from: 'websocket',
          payload: {
            type: 'message',
            data: JSON.stringify({
              success: true,
              request_id: parentLookupRequest.cmd_id,
              resp: {
                type: 'modeling',
                data: {
                  modeling_response: {
                    type: 'entity_get_parent_id',
                    data: {
                      entity_id: 'scene-solid-1',
                    },
                  },
                },
              },
            }),
          },
        },
      }),
    )
    await flushMicrotasks()

    expect(window.zooSelectedFeatures).toEqual([
      {
        type: 'feature',
        uuid: 'scene-edge-1',
        objectId: 'scene-solid-1',
        primitiveIndex: 2,
        primitiveType: 'edge',
      },
    ])
    expect(app.elements.selectionUuidValue.textContent).toBe('scene-edge-1')
    expect(app.elements.selectionUuidValue.title).toBe('feature UUID: scene-edge-1')
    expect(app.elements.selectionKclValue.textContent).toBe('edgeId(body, index = 2)')
  })

  it('prefers the richer face or edge selection payload over raw selection ids', async () => {
    const { storage } = createStorage()
    const execution = deferred()
    const sourceText = "profile = startSketchOn('XY')\nline(end = [1, 0])\nbody = extrude(profile, length = 4)\n"
    const edgeSnippet = 'line(end = [1, 0])'
    const edgeSnippetStart = sourceText.indexOf(edgeSnippet)
    const edgeSnippetEnd = edgeSnippetStart + edgeSnippet.length
    const extrudeSnippet = 'body = extrude(profile, length = 4)'
    const extrudeSnippetStart = sourceText.indexOf(extrudeSnippet)
    const extrudeSnippetEnd = extrudeSnippetStart + extrudeSnippet.length
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        size: sourceText.length,
        text: async () => sourceText,
      }),
    }
    const webView = createStubWebView(async () => execution.promise)
    Object.defineProperty(webView.el, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
        right: 100,
        bottom: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    })
    const video = webView.el.querySelector('video') as HTMLVideoElement
    Object.defineProperty(video, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
        right: 100,
        bottom: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    })
    Object.defineProperty(video, 'videoWidth', {
      configurable: true,
      value: 200,
    })
    Object.defineProperty(video, 'videoHeight', {
      configurable: true,
      value: 300,
    })

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)

    const executor = webView.rtc?.executor()
    execution.resolve({
      exec_outcome: {
        filenames: { 0: 'main.kcl' },
        artifactGraph: {
          'artifact-solid-1': {
            type: 'sweep',
            codeRef: {
              range: [extrudeSnippetStart, extrudeSnippetEnd, 0],
            },
            childId: 'solid-node-1',
          },
          'solid-node-1': {
            type: 'solid3d',
            entity_id: 'scene-solid-1',
          },
          'artifact-edge-1': {
            type: 'segment',
            entity_id: 'scene-edge-1',
            codeRef: {
              range: [edgeSnippetStart, edgeSnippetEnd, 0],
            },
          },
        },
      },
    })
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(0)

    executor?.dispatchEvent(
      new MessageEvent('message', {
        data: {
          from: 'websocket',
          payload: {
            type: 'message',
            data: JSON.stringify({
              success: true,
              request_id: 'body-1',
              resp: {
                type: 'modeling',
                data: {
                  modeling_response: {
                    type: 'extrude',
                    data: {
                      solid_id: 'artifact-solid-1',
                    },
                  },
                },
              },
            }),
          },
        },
      }),
    )

    const sceneCall = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.findLast(
      ([message]) => String(message).includes('"type":"scene_get_entity_ids"'),
    )?.[0]
    expect(sceneCall).toBeTruthy()
    executor?.dispatchEvent(
      new MessageEvent('message', {
        data: {
          from: 'websocket',
          payload: {
            type: 'message',
            data: JSON.stringify({
              success: true,
              request_id: JSON.parse(String(sceneCall)).cmd_id,
              resp: {
                type: 'modeling',
                data: {
                  modeling_response: {
                    type: 'scene_get_entity_ids',
                    data: {
                      entity_ids: [['scene-solid-1']],
                    },
                  },
                },
              },
            }),
          },
        },
      }),
    )
    await flushMicrotasks()

    app.elements.selectionModeFeatureButton.click()
    await flushMicrotasks()

    ;(webView.rtc?.send as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(
        JSON.stringify({
          success: true,
          resp: {
            type: 'modeling',
            data: {
              modeling_response: {
                type: 'set_selection_filter',
                data: {},
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          success: true,
          resp: {
            type: 'modeling',
            data: {
              modeling_response: {
                type: 'select_with_point',
                data: {
                  selection: {
                    entities: [
                      {
                        type: 'edge',
                        uuid: 'scene-edge-1',
                        object_id: 'scene-solid-1',
                      },
                    ],
                  },
                },
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          success: true,
          resp: {
            type: 'modeling',
            data: {
              modeling_response: {
                type: 'select_get',
                data: {
                  entity_ids: ['scene-edge-1'],
                },
              },
            },
          },
        }),
      )
    webView.el.dispatchEvent(
      new MouseEvent('pointerdown', {
        bubbles: true,
        button: 0,
        clientX: 40,
        clientY: 70,
      }),
    )
    webView.el.dispatchEvent(
      new MouseEvent('pointerup', {
        bubbles: true,
        button: 0,
        clientX: 40,
        clientY: 70,
      }),
    )
    await flushMicrotasks()

    expect(window.zooSelectedFeatures).toEqual([
      { type: 'edge', uuid: 'scene-edge-1', objectId: 'scene-solid-1' },
    ])
    expect(app.elements.selectionUuidValue.textContent).toBe('scene-edge-1')
    expect(app.elements.selectionUuidValue.title).toBe('edge UUID: scene-edge-1')
  })

  it('prefers the selected solid UUID from the selection payload', async () => {
    const { storage } = createStorage()
    const execution = deferred()
    const sourceText = 'body = cube()\nfillet(body)\n'
    const snippet = 'fillet(body)'
    const snippetStart = sourceText.indexOf(snippet)
    const snippetEnd = snippetStart + snippet.length
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        size: sourceText.length,
        text: async () => sourceText,
      }),
    }
    const webView = createStubWebView(async () => execution.promise)
    Object.defineProperty(webView.el, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
        right: 100,
        bottom: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    })
    const video = webView.el.querySelector('video') as HTMLVideoElement
    Object.defineProperty(video, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
        right: 100,
        bottom: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    })
    Object.defineProperty(video, 'videoWidth', {
      configurable: true,
      value: 200,
    })
    Object.defineProperty(video, 'videoHeight', {
      configurable: true,
      value: 300,
    })

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)

    const executor = webView.rtc?.executor()
    execution.resolve({
      exec_outcome: {
        filenames: { 0: 'main.kcl' },
        artifactGraph: {
          'artifact-solid-1': {
            type: 'sweep',
            codeRef: {
              range: [snippetStart, snippetEnd, 0],
            },
          },
        },
      },
    })
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(0)

    executor?.dispatchEvent(
      new MessageEvent('message', {
        data: {
          from: 'websocket',
          payload: {
            type: 'message',
            data: JSON.stringify({
              success: true,
              request_id: 'body-1',
              resp: {
                type: 'modeling',
                data: {
                  modeling_response: {
                    type: 'extrude',
                    data: {
                      solid_id: 'artifact-solid-1',
                    },
                  },
                },
              },
            }),
          },
        },
      }),
    )

    const sceneCall = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.findLast(
      ([message]) => String(message).includes('"type":"scene_get_entity_ids"'),
    )?.[0]
    expect(sceneCall).toBeTruthy()
    executor?.dispatchEvent(
      new MessageEvent('message', {
        data: {
          from: 'websocket',
          payload: {
            type: 'message',
            data: JSON.stringify({
              success: true,
              request_id: JSON.parse(String(sceneCall)).cmd_id,
              resp: {
                type: 'modeling',
                data: {
                  modeling_response: {
                    type: 'scene_get_entity_ids',
                    data: {
                      entity_ids: [['scene-solid-1']],
                    },
                  },
                },
              },
            }),
          },
        },
      }),
    )
    await flushMicrotasks()

    ;(webView.rtc?.send as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(
        JSON.stringify({
          success: true,
          resp: {
            type: 'modeling',
            data: {
              modeling_response: {
                type: 'set_selection_filter',
                data: {},
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          success: true,
          resp: {
            type: 'modeling',
            data: {
              modeling_response: {
                type: 'select_with_point',
                data: {
                  selection: {
                    entities: [
                      {
                        type: 'solid3d',
                        object_id: 'scene-solid-1',
                        uuid: 'artifact-solid-1',
                      },
                    ],
                  },
                },
              },
            },
          },
        }),
      )
    webView.el.dispatchEvent(
      new MouseEvent('pointerdown', {
        bubbles: true,
        button: 0,
        clientX: 40,
        clientY: 70,
      }),
    )
    webView.el.dispatchEvent(
      new MouseEvent('pointerup', {
        bubbles: true,
        button: 0,
        clientX: 40,
        clientY: 70,
      }),
    )
    await flushMicrotasks()
    const selectCall = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.findLast(
      ([message]) => String(message).includes('"type":"select_with_point"'),
    )?.[0]
    expect(selectCall).toBeTruthy()

    expect(window.zooSelectedFeatures).toEqual([
      { type: 'solid3d', uuid: 'artifact-solid-1', objectId: 'scene-solid-1' },
    ])
    expect(app.elements.selectionUuidValue.hidden).toBe(false)
    expect(app.elements.selectionUuidValue.textContent).toBe('artifact-solid-1')
  })

  it('falls back to select_get when select_with_point does not include typed selected entities', async () => {
    const { storage } = createStorage()
    const execution = deferred()
    const sourceText = 'body = cube()\nfillet(body)\n'
    const snippet = 'fillet(body)'
    const snippetStart = sourceText.indexOf(snippet)
    const snippetEnd = snippetStart + snippet.length
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        size: sourceText.length,
        text: async () => sourceText,
      }),
    }
    const webView = createStubWebView(async () => execution.promise)
    Object.defineProperty(webView.el, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
        right: 100,
        bottom: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    })
    const video = webView.el.querySelector('video') as HTMLVideoElement
    Object.defineProperty(video, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
        right: 100,
        bottom: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    })
    Object.defineProperty(video, 'videoWidth', {
      configurable: true,
      value: 200,
    })
    Object.defineProperty(video, 'videoHeight', {
      configurable: true,
      value: 300,
    })

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)

    execution.resolve({
      exec_outcome: {
        filenames: { 0: 'main.kcl' },
        artifactGraph: {
          'artifact-solid-1': {
            type: 'sweep',
            codeRef: {
              range: [snippetStart, snippetEnd, 0],
            },
          },
        },
      },
    })
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(0)

    app.elements.selectionModeBodyButton.click()
    await flushMicrotasks()

    ;(webView.rtc?.send as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(
        JSON.stringify({
          success: true,
          resp: {
            type: 'modeling',
            data: {
              modeling_response: {
                type: 'set_selection_filter',
                data: {},
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          success: true,
          resp: {
            type: 'modeling',
            data: {
              modeling_response: {
                type: 'select_with_point',
                data: {},
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          success: true,
          resp: {
            type: 'modeling',
            data: {
              modeling_response: {
                type: 'select_get',
                data: {
                  entity_ids: ['artifact-solid-1'],
                },
              },
            },
          },
        }),
      )
    webView.el.dispatchEvent(
      new MouseEvent('pointerdown', {
        bubbles: true,
        button: 0,
        clientX: 40,
        clientY: 70,
      }),
    )
    webView.el.dispatchEvent(
      new MouseEvent('pointerup', {
        bubbles: true,
        button: 0,
        clientX: 40,
        clientY: 70,
      }),
    )
    await flushMicrotasks()

    expect(window.zooSelectedFeatures).toEqual([
      { type: 'solid3d', uuid: 'artifact-solid-1' },
    ])
    expect(window.zooLastSelectionResponse).toEqual({
      selectWithPoint: {},
      selectWithPointResolved: [],
      selectGet: {
        entity_ids: ['artifact-solid-1'],
      },
      selectGetResolved: [{ type: 'solid3d', uuid: 'artifact-solid-1' }],
    })
    expect(app.elements.selectionUuidValue.hidden).toBe(false)
    expect(app.elements.selectionUuidValue.textContent).toBe('artifact-solid-1')
  })

  it('shows KCL errors returned by the executor result', async () => {
    const { storage } = createStorage()
    const writeClipboardText = vi.fn(async () => undefined)
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'foo = bar',
      }),
    }
    const submit = vi.fn(async () => ({
      error: {
        kind: 'name',
        details: {
          msg: 'Undefined value `bar`.',
          sourceRanges: [[0, 3, 0]],
        },
      },
      nonFatal: [],
      variables: {},
      filenames: {
        0: { type: 'Local', value: 'main.kcl' },
      },
    }))
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      writeClipboardText,
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)
    await Promise.resolve()
    await Promise.resolve()

    expect(app.elements.kclError.hidden).toBe(false)
    expect(app.elements.kclErrorLabel.textContent).toBe('KCL error')
    expect(app.elements.kclErrorText.textContent).toContain('main.kcl:1:1')
    expect(app.elements.kclErrorText.textContent).toContain('Undefined value `bar`.')

    app.elements.kclError.click()
    expect(writeClipboardText).toHaveBeenCalledWith('main.kcl:1:1')
  })

  it('stores values returned by the executor result', async () => {
    const { storage } = createStorage()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () =>
          "answer = 42\nenabled = true\nprofile = startSketchOn('XY')\nbody = extrude(profile, length = answer)",
      }),
    }
    const values = {
      answer: {
        type: 'Number',
        value: 42,
      },
      enabled: {
        type: 'Boolean',
        value: true,
      },
      profile: {
        type: 'Sketch',
        value: {
          id: 'sketch-1',
          plane: 'XY',
        },
      },
      body: {
        type: 'Solid',
        value: {
          id: 'solid-1',
        },
      },
    }
    const submit = vi.fn(async () => ({
      errors: [],
      variables: values,
    }))
    const webView = createStubWebView(submit)
    const downloadFile = vi.fn()

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
      downloadFile,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)
    await Promise.resolve()
    await Promise.resolve()

    expect(app.state.executorValues).toEqual(values)
    expect(app.elements.kclError.hidden).toBe(true)
    expect(app.elements.parametersShell.hidden).toBe(false)
    expect(app.elements.parametersPanel.hidden).toBe(true)
    expect(app.elements.resultsPanel.hidden).toBe(true)
    expect(app.elements.parametersToggleButton.textContent).toBe('Parameters')
    expect(app.elements.resultsToggleButton.textContent).toBe('Results')
    expect(
      app.elements.exportToggleButton.querySelector<HTMLInputElement>('.button-toggle-check')
        ?.checked,
    ).toBe(false)
    expect(app.elements.exportPopover.hidden).toBe(true)
    app.elements.exportToggleButton.click()
    expect(app.elements.exportPopover.hidden).toBe(false)
    expect(
      app.elements.exportToggleButton.querySelector<HTMLInputElement>('.button-toggle-check')
        ?.checked,
    ).toBe(true)
    ;(webView.rtc?.send as ReturnType<typeof vi.fn>).mockImplementation(async message => {
      if (!String(message).includes('"type":"export3d"')) {
        return undefined
      }
      const exportRequestId = JSON.parse(String(message)).cmd_id
      return encodeMsgpack({
        request_id: exportRequestId,
        success: true,
        resp: {
          type: 'export',
          data: {
            files: [{ name: 'main.step', contents: 'U1RFUCBkYXRh' }],
          },
        },
      })
    })
    app.elements.exportOptions
      .querySelector<HTMLButtonElement>('[data-export-format="step"]')!
      .click()
    const exportCall = (webView.rtc?.send as ReturnType<typeof vi.fn>).mock.calls.findLast(
      ([message]) => String(message).includes('"type":"export3d"'),
    )?.[0]
    expect(exportCall).toBeTruthy()
    expect(JSON.parse(String(exportCall)).cmd).toEqual({
      type: 'export3d',
      entity_ids: [],
      format: { type: 'step' },
    })
    await flushMicrotasks()
    expect(app.elements.exportStatus.textContent).toBe('Downloaded main.step')
    expect(downloadFile).toHaveBeenCalledWith('main.step', expect.any(Blob))
    await expect((downloadFile.mock.calls[0]![1] as Blob).text()).resolves.toBe('STEP data')
    expect(
      app.elements.exportOptions.querySelector<HTMLButtonElement>('[data-export-format="step"]')
        ?.disabled,
    ).toBe(false)
    ;(webView.rtc?.send as ReturnType<typeof vi.fn>).mockImplementation(async message => {
      if (!String(message).includes('"type":"export3d"')) {
        return undefined
      }
      return encodeMsgpack({
        success: true,
        resp: {
          type: 'export',
          data: {
            files: [{ name: 'fallback.step', contents: 'RkFMTEJBQ0s=' }],
          },
        },
      })
    })
    app.elements.exportOptions
      .querySelector<HTMLButtonElement>('[data-export-format="step"]')!
      .click()
    await flushMicrotasks()
    expect(app.elements.exportStatus.textContent).toBe('Downloaded fallback.step')
    app.elements.parametersToggleButton.click()
    expect(app.elements.parametersPanel.hidden).toBe(false)
    expect(app.elements.parametersToggleButton.textContent).toBe('Parameters')
    expect(
      app.elements.parametersToggleButton.querySelector<HTMLInputElement>(
        '.button-toggle-check',
      )?.checked,
    ).toBe(true)
    expect(app.elements.parametersList.querySelector('details')).toBeNull()
    expect(app.elements.parametersList.querySelector('[data-native-parameters]')).not.toBeNull()
    const slider = app.elements.parametersList.querySelector<HTMLInputElement>(
      '[data-parameter-range][data-parameter-name="answer"]',
    )
    const valueInput = app.elements.parametersList.querySelector<HTMLInputElement>(
      '[data-parameter-value][data-parameter-name="answer"]',
    )
    expect(slider?.min).toBe('0')
    expect(slider?.max).toBe('100')
    expect(slider?.step).toBe('10')
    expect(slider?.value).toBe('42')
    expect(valueInput?.value).toBe('42')
    const checkbox = app.elements.parametersList.querySelector<HTMLInputElement>(
      '[data-parameter-checkbox][data-parameter-name="enabled"]',
    )
    expect(checkbox?.checked).toBe(true)
    app.elements.resultsToggleButton.click()
    expect(app.elements.resultsPanel.hidden).toBe(false)
    expect(app.elements.resultsToggleButton.textContent).toBe('Results')
    expect(
      app.elements.resultsToggleButton.querySelector<HTMLInputElement>('.button-toggle-check')
        ?.checked,
    ).toBe(true)
    const structure = app.elements.resultsList.querySelector<HTMLDetailsElement>(
      '[data-result-structure][data-result-name="profile"]',
    )
    expect(structure?.textContent).toContain('profile')
    expect(structure?.querySelector('.parameter-kind')?.textContent).toBe('Sketch')
    expect(structure?.textContent).toContain('sketch-1')
    expect(structure?.querySelector('pre')?.textContent).toBe(
      '{\n  "id": "sketch-1",\n  "plane": "XY"\n}',
    )
    expect(structure?.querySelector('pre')?.textContent).not.toContain('"type"')
    const answerResult = Array.from(
      app.elements.resultsList.querySelectorAll<HTMLElement>('.parameter-control'),
    ).find(control => control.querySelector('.parameter-name')?.textContent === 'answer')
    expect(answerResult?.querySelector('.result-value')?.textContent).toBe('42')
    app.elements.resultsList.scrollTop = 18
    structure!.open = true
    structure!.dispatchEvent(new Event('toggle', { bubbles: true }))
    const structureCode = structure!.querySelector<HTMLPreElement>('pre')!
    structureCode.scrollTop = 24
    structureCode.dispatchEvent(new Event('scroll', { bubbles: true }))
    app.elements.resultsToggleButton.click()
    app.elements.resultsToggleButton.click()
    const rerenderedStructure = app.elements.resultsList.querySelector<HTMLDetailsElement>(
      '[data-result-structure][data-result-name="profile"]',
    )
    expect(rerenderedStructure?.open).toBe(true)
    expect(app.elements.resultsList.scrollTop).toBe(18)
    expect(rerenderedStructure?.querySelector<HTMLPreElement>('pre')?.scrollTop).toBe(24)
    rerenderedStructure!.open = true
    app.elements.resultsList.scrollTop = 27
    rerenderedStructure!.querySelector<HTMLPreElement>('pre')!.scrollTop = 31
    await vi.advanceTimersByTimeAsync(1100)
    await flushMicrotasks()
    const preservedAcrossTimerRerender = app.elements.resultsList.querySelector<HTMLDetailsElement>(
      '[data-result-structure][data-result-name="profile"]',
    )
    expect(preservedAcrossTimerRerender).toBe(rerenderedStructure)
    expect(app.elements.resultsList.scrollTop).toBe(27)
    expect(preservedAcrossTimerRerender?.open).toBe(true)
    expect(preservedAcrossTimerRerender?.querySelector<HTMLPreElement>('pre')?.scrollTop).toBe(31)
    const nextCheckbox = app.elements.parametersList.querySelector<HTMLInputElement>(
      '[data-parameter-checkbox][data-parameter-name="enabled"]',
    )
    nextCheckbox!.checked = false
    nextCheckbox!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushMicrotasks()
    expect(submit).toHaveBeenLastCalledWith(
      new Map([
        [
          'main.kcl',
          "answer = 42\nenabled = false\nprofile = startSketchOn('XY')\nbody = extrude(profile, length = answer)",
        ],
      ]),
      { mainKclPathName: 'main.kcl' },
    )
    expect(app.state.source?.kind).toBe('file')

    const nextSlider = app.elements.parametersList.querySelector<HTMLInputElement>(
      '[data-parameter-range][data-parameter-name="answer"]',
    )
    const nextValueInput = app.elements.parametersList.querySelector<HTMLInputElement>(
      '[data-parameter-value][data-parameter-name="answer"]',
    )
    nextSlider!.value = '50'
    nextSlider!.dispatchEvent(new Event('input', { bubbles: true }))
    expect(nextValueInput?.value).toBe('50')
    nextSlider!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushMicrotasks()
    expect(submit).toHaveBeenLastCalledWith(
      new Map([
        [
          'main.kcl',
          "answer = 50\nenabled = false\nprofile = startSketchOn('XY')\nbody = extrude(profile, length = answer)",
        ],
      ]),
      { mainKclPathName: 'main.kcl' },
    )
  })

  it('exposes the raw executor result on window for external tooling', async () => {
    const { storage } = createStorage()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'answer = 42',
      }),
    }
    const result = {
      errors: [],
      variables: {
        answer: {
          type: 'Number',
          value: 42,
        },
      },
      meta: {
        source: 'executor',
      },
    }
    const submit = vi.fn(async () => result)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)
    await Promise.resolve()
    await Promise.resolve()

    expect(window.zooExecutorResult).toEqual(result)
    expect((window as Window & { zoo?: Record<string, unknown> }).zoo?.executorResult).toEqual(
      result,
    )
  })

  it('shows thrown KCL execution failures', async () => {
    const { storage } = createStorage()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'foo = bar',
      }),
    }
    const submit = vi.fn(async () => {
      throw new Error('Undefined value `bar`.')
    })
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)
    await Promise.resolve()
    await Promise.resolve()

    expect(app.elements.kclError.hidden).toBe(false)
    expect(app.elements.kclErrorText.textContent).toContain('Undefined value `bar`.')
  })

  it('loads another source after disconnect by creating a fresh web view', async () => {
    const { storage } = createStorage()
    let firstText = 'cube = 1'
    let secondText = 'cube = 2'
    const firstHandle: FakeFileHandle = {
      kind: 'file',
      name: 'first.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => firstText,
      }),
    }
    const secondHandle: FakeFileHandle = {
      kind: 'file',
      name: 'second.kcl',
      getFile: async () => ({
        lastModified: 2,
        text: async () => secondText,
      }),
    }
    const firstSubmit = vi.fn(async () => undefined)
    const secondSubmit = vi.fn(async () => undefined)
    const firstWebView = createTrackedWebView(firstSubmit)
    const secondWebView = createTrackedWebView(secondSubmit)
    const createWebView = vi.fn()
    createWebView.mockReturnValueOnce(firstWebView)
    createWebView.mockReturnValueOnce(secondWebView)
    const showOpenFilePicker = vi.fn()
    showOpenFilePicker.mockResolvedValueOnce([firstHandle as unknown as FileSystemFileHandle])
    showOpenFilePicker.mockResolvedValueOnce([secondHandle as unknown as FileSystemFileHandle])

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    firstWebView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()

    expect(firstSubmit).toHaveBeenCalledWith(new Map([['first.kcl', firstText]]), {
      mainKclPathName: 'first.kcl',
    })

    app.elements.disconnectButton.click()

    app.elements.fileButton.click()
    await Promise.resolve()
    await Promise.resolve()
    secondWebView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()

    expect(secondSubmit).toHaveBeenCalledWith(new Map([['second.kcl', secondText]]), {
      mainKclPathName: 'second.kcl',
    })
    expect(app.state.source?.label).toBe('second.kcl')
    expect(createWebView).toHaveBeenCalledTimes(2)
  })

  it('loads the token from localStorage on startup', () => {
    const { storage } = createStorage({
      'zoo-api-token': 'api-token-123456789012',
    })

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => createStubWebView(async () => undefined),
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    expect(app.state.token).toBe('api-token-123456789012')
    expect(app.elements.tokenInput.value).toBe('api-toke**************')
  })

  it('associates a directory source with the app when requested', async () => {
    const { storage } = createStorage()
    const directoryHandle: FakeDirectoryHandle = {
      kind: 'directory',
      name: 'project',
      entries: async function* () {
        yield [
          'main.kcl',
          {
            kind: 'file',
            name: 'main.kcl',
            getFile: async () => ({
              lastModified: 1,
              text: async () => 'cube = 1',
            }),
          },
        ]
      },
    }

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(
        async () => directoryHandle as unknown as FileSystemDirectoryHandle,
      ),
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => createStubWebView(async () => undefined),
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    app.elements.startButton.click()
    setToken(app.elements.tokenInput, 'api-token')
    expect(app.elements.projectMenu.hidden).toBe(true)
    app.elements.projectButton.click()
    expect(app.elements.projectMenu.hidden).toBe(false)
    app.elements.directoryButton.click()
    await flushMicrotasks()

    expect(app.state.source?.kind).toBe('directory')
    expect(app.state.source?.label).toBe('project')
    expect(app.elements.directoryFileField.hidden).toBe(false)
    expect(app.elements.sourceValue.hidden).toBe(true)
  })

  it('loads a ZIP project from the Project dropdown', async () => {
    vi.useRealTimers()
    const { storage } = createStorage()
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)
    const zip = new JSZip()
    zip.file('widget/main.kcl', 'cube = 1')
    zip.file('widget/lib/part.kcl', 'part = 2')
    const zipBytes = await zip.generateAsync({ type: 'uint8array' })
    const zipFile = new File([zipBytes], 'widget.zip', {
      type: 'application/zip',
      lastModified: 9,
    })
    Object.defineProperty(zipFile, 'arrayBuffer', {
      configurable: true,
      value: async () => zipBytes.buffer.slice(
        zipBytes.byteOffset,
        zipBytes.byteOffset + zipBytes.byteLength,
      ),
    })

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    const zipInput = document
      .getElementById('app')!
      .querySelector<HTMLInputElement>('[data-regular-zip-input]')!
    vi.spyOn(zipInput, 'click').mockImplementation(() => {
      Object.defineProperty(zipInput, 'files', {
        configurable: true,
        value: [zipFile],
      })
      zipInput.dispatchEvent(new Event('change'))
    })

    setToken(app.elements.tokenInput, 'api-token')
    expect(app.elements.fileButton.dataset.pulse).toBeUndefined()
    app.elements.projectButton.click()
    app.elements.zipButton.click()
    await waitFor(() => app.state.source?.kind === 'browser-directory')

    expect(app.state.source?.kind).toBe('browser-directory')
    expect(app.state.source?.label).toBe('widget.zip')

    webView.dispatchEvent(new Event('ready'))
    await waitFor(() => submit.mock.calls.length > 0)

    expect(submit).toHaveBeenCalledWith(
      new Map([
        ['main.kcl', 'cube = 1'],
        ['lib/part.kcl', 'part = 2'],
      ]),
      { mainKclPathName: 'main.kcl' },
    )
  })

  it('uses a regular file input outside Chrome and Edge', async () => {
    const { storage } = createStorage()
    const showOpenFilePicker = vi.fn(async () => {
      throw new Error('should not use File Access API')
    })
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker,
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/17.4 Safari/605.1.15',
        vendor: 'Apple Computer, Inc.',
      },
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    const regularFileInput = document
      .getElementById('app')!
      .querySelector<HTMLInputElement>('[data-regular-file-input]')!
    const file = new File(['cube = 1'], 'widget.kcl', {
      type: 'text/plain',
      lastModified: 7,
    })
    vi.spyOn(regularFileInput, 'click').mockImplementation(() => {
      Object.defineProperty(regularFileInput, 'files', {
        configurable: true,
        value: [file],
      })
      regularFileInput.dispatchEvent(new Event('change'))
    })

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await flushMicrotasks()

    expect(showOpenFilePicker).not.toHaveBeenCalled()
    expect(app.state.source?.kind).toBe('browser-file')
    expect(app.state.source?.label).toBe('widget.kcl')

    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    await flushMicrotasks()

    expect(submit).toHaveBeenCalledWith(new Map([['widget.kcl', 'cube = 1']]), {
      mainKclPathName: 'widget.kcl',
    })
    expect(app.state.pollTimer).toBe(0)
  })

  it('loads a remote single file from the fetch query string without forcing photo mode', async () => {
    const { storage } = createStorage()
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)
    let resolveFetch!: (value: ReturnType<typeof responseFromBuffer>) => void
    const fetch = vi.fn(
      () =>
        new Promise<ReturnType<typeof responseFromBuffer>>(resolve => {
          resolveFetch = resolve
        }),
    )

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      fetch: fetch as unknown as typeof fetch,
      location: {
        hostname: 'viewer.test',
        href: 'https://viewer.test/?fetch=https%3A%2F%2Ffiles.test%2Fwidget.kcl',
      },
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    expect(fetch).toHaveBeenCalledWith('https://files.test/widget.kcl')
    expect(app.elements.remoteLoadStatus.textContent).toBe('https://files.test/widget.kcl')
    expect(app.elements.fileButton.parentElement?.hidden).toBe(true)

    resolveFetch(responseFromBuffer(new TextEncoder().encode('cube = 1').buffer))
    await flushMicrotasks()

    expect(app.state.source?.kind).toBe('browser-directory')
    expect(app.state.source?.label).toBe('widget.kcl')
    expect(app.state.noUiMode).toBe(false)

    webView.dispatchEvent(new Event('ready'))
    await flushMicrotasks()

    expect(submit).toHaveBeenCalledWith(new Map([['widget.kcl', 'cube = 1']]), {
      mainKclPathName: 'widget.kcl',
    })
    expect(app.state.noUiMode).toBe(false)
  })

  it('shows a remote loader after disconnecting from a fetch query source', async () => {
    const { storage } = createStorage()
    const submit = vi.fn(async () => undefined)
    const webViews: ReturnType<typeof createStubWebView>[] = []
    const fetch = vi.fn(async () =>
      responseFromBuffer(new TextEncoder().encode('cube = 1').buffer),
    )

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      fetch: fetch as unknown as typeof fetch,
      location: {
        hostname: 'viewer.test',
        href: 'https://viewer.test/?fetch=https%3A%2F%2Ffiles.test%2Fwidget.kcl',
      },
      createWebView: () => {
        const webView = createStubWebView(submit)
        webViews.push(webView)
        return webView
      },
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    await flushMicrotasks()
    webViews[0]!.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    await flushMicrotasks()

    app.elements.disconnectButton.click()

    expect(app.elements.remoteButton.hidden).toBe(false)
    expect(app.elements.remoteButton.textContent).toBe('Remote')

    app.elements.remoteButton.click()
    await flushMicrotasks()

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenLastCalledWith('https://files.test/widget.kcl')
  })

  it('loads iframe postMessage project files as a browser-directory source', async () => {
    const { storage } = createStorage()
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          action: 'load',
          project: {
            'main.kcl': 'cube = 1',
            'parts/support.kcl': 'support = 2',
          },
        },
      }),
    )
    await flushMicrotasks()

    expect(app.state.source?.kind).toBe('browser-directory')
    expect(app.state.source?.label).toBe('Embedded project')

    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    await flushMicrotasks()

    expect(submit).toHaveBeenCalledWith(
      new Map([
        ['main.kcl', 'cube = 1'],
        ['parts/support.kcl', 'support = 2'],
      ]),
      {
        mainKclPathName: 'main.kcl',
      },
    )
  })

  it('uses the supplied entrypoint and nested modules on the embedded host port', async () => {
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)
    const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: null } as unknown as MessagePort
    const app = createApp(document.getElementById('app')!, {
      createWebView: () => webView, storage: createStorage().storage,
    }, { apiToken: 'test-modeling-token' }, port)
    mounted.push(app)
    expect(port.postMessage).toHaveBeenCalledWith({ type: 'ready' })
    const project = { 'main.kcl': 'a = 1', 'parts/ring.kcl': 'b = 2', 'parts/dims.kcl': 'c = 3' }
    const request = new MessageEvent('message', { data: { action: 'load', project, entrypoint: 'parts/ring.kcl' } })
    window.dispatchEvent(request)
    expect(app.state.source).toBeNull()
    port.onmessage!.call(port, request)
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    expect(submit).toHaveBeenCalledWith(new Map(Object.entries(project)), { mainKclPathName: 'parts/ring.kcl' })
  })

  it('loads iframe postMessage project files when the message data is a JSON string', async () => {
    const { storage } = createStorage()
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    window.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          action: 'load',
          project: {
            'main.kcl': 'sphere = 1',
          },
        }),
      }),
    )
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    await flushMicrotasks()

    expect(submit).toHaveBeenCalledWith(new Map([['main.kcl', 'sphere = 1']]), {
      mainKclPathName: 'main.kcl',
    })
  })

  it('starts OAuth authorization for unauthenticated iframe postMessage loads', async () => {
    const { storage } = createStorage()
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: vi.fn(() => null),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      },
    })
    const oauthClient = {
      token: undefined,
      getAccessToken: vi.fn(async () => undefined),
      authorize: vi.fn(async () => undefined),
      isReturningFromAuthServer: vi.fn(async () => false),
    }
    const webViewStart = vi.fn()
    const webView = createStubWebView(async () => undefined, {
      onStartClick: webViewStart,
    })

    try {
      const app = createApp(document.getElementById('app')!, {
        showOpenFilePicker: vi.fn(async () => []) as typeof window.showOpenFilePicker,
        showDirectoryPicker: vi.fn(async () => {
          throw new DOMException('aborted', 'AbortError')
        }) as typeof window.showDirectoryPicker,
        readClipboardText: vi.fn(async () => ''),
        createClient: vi.fn(() => oauthClient),
        createWebView: () => webView,
        measure: () => ({ width: 640, height: 360 }),
        location: { hostname: 'viewer.zoo.dev', href: 'https://viewer.zoo.dev' },
        storage,
      })
      mounted.push(app)

      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            action: 'load',
            project: {
              'main.kcl': 'cube = 1',
            },
          },
        }),
      )
      await flushMicrotasks()

      expect(oauthClient.getAccessToken).toHaveBeenCalled()
      expect(oauthClient.authorize).toHaveBeenCalled()
      expect(app.state.source).toBeNull()
      expect(webViewStart).not.toHaveBeenCalled()
    } finally {
      if (originalLocalStorage) {
        Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
      }
    }
  })

  it('shows a failed remote file state when the fetch request fails', async () => {
    const { storage } = createStorage()

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      fetch: vi.fn(async () => ({
        ok: false,
        status: 404,
        headers: new Headers(),
        arrayBuffer: async () => new ArrayBuffer(0),
      })) as unknown as typeof fetch,
      location: {
        hostname: 'viewer.test',
        href: 'https://viewer.test/?fetch=https%3A%2F%2Ffiles.test%2Fmissing.kcl',
      },
      createWebView: () => createStubWebView(async () => undefined),
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    await flushMicrotasks()

    expect(app.state.source).toBeNull()
    expect(app.elements.fileButton.parentElement?.hidden).toBe(false)
    expect(app.elements.remoteLoadStatus.textContent).toBe(
      'Failed to load remote contentRemote file request failed with 404',
    )
    expect(app.elements.remoteLoadStatus.dataset.status).toBe('failed')
    expect(
      app.elements.remoteLoadStatus.querySelector('.remote-load-error')?.textContent,
    ).toBe('Remote file request failed with 404')
  })

  it('explains likely CORS failures for opaque remote fetch errors', async () => {
    const { storage } = createStorage()

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      fetch: vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }) as unknown as typeof fetch,
      location: {
        hostname: '127.0.0.1',
        href: 'http://127.0.0.1:3000/?fetch=https%3A%2F%2Ftmpfiles.org%2Fwtwswf5XAcRt',
      },
      createWebView: () => createStubWebView(async () => undefined),
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    await flushMicrotasks()

    expect(
      app.elements.remoteLoadStatus.querySelector('.remote-load-error')?.textContent,
    ).toBe(
      'Failed to fetch https://tmpfiles.org/wtwswf5XAcRt. The browser may have blocked the request because the remote server does not allow cross-origin requests from http://127.0.0.1:3000.',
    )
  })

  it('loads remote zip and tar files from the fetch query string', async () => {
    vi.useRealTimers()
    const zip = new JSZip()
    zip.file('main.kcl', 'cube = 1')
    zip.file('lib/part.kcl', 'part = 2')
    const zipBuffer = await zip.generateAsync({ type: 'arraybuffer' })
    const tar = tarBuffer({ 'main.kcl': 'cube = 3', 'lib/part.kcl': 'part = 4' })

    const cases = [
      {
        href: 'https://viewer.test/?fetch=https%3A%2F%2Ffiles.test%2Fproject.zip',
        response: responseFromBuffer(zipBuffer, 'application/zip'),
        expectedMain: 'cube = 1',
      },
      {
        href: 'https://viewer.test/?fetch=https%3A%2F%2Ffiles.test%2Fproject.tar',
        response: responseFromBuffer(tar, 'application/x-tar'),
        expectedMain: 'cube = 3',
      },
    ]

    for (const testCase of cases) {
      const { storage } = createStorage()
      const submit = vi.fn(async () => undefined)
      const webView = createStubWebView(submit)

      const app = createApp(document.getElementById('app')!, {
        showOpenFilePicker: vi.fn(async () => []),
        showDirectoryPicker: vi.fn(async () => {
          throw new DOMException('aborted', 'AbortError')
        }) as typeof window.showDirectoryPicker,
        readClipboardText: vi.fn(async () => ''),
        fetch: vi.fn(async () => testCase.response) as unknown as typeof fetch,
        location: {
          hostname: 'viewer.test',
          href: testCase.href,
        },
        createWebView: () => webView,
        measure: () => ({ width: 640, height: 360 }),
        storage,
      })
      mounted.push(app)
      await waitFor(() => app.state.source?.kind === 'browser-directory')

      webView.dispatchEvent(new Event('ready'))
      await waitFor(() => submit.mock.calls.length > 0)

      expect(app.elements.directoryFileField.hidden).toBe(false)
      expect(
        Array.from(app.elements.directoryFileSelect.options).map(option => option.value),
      ).toEqual(['lib/part.kcl', 'main.kcl'])
      expect(submit).toHaveBeenCalledWith(
        new Map([
          ['main.kcl', testCase.expectedMain],
          ['lib/part.kcl', testCase.expectedMain === 'cube = 1' ? 'part = 2' : 'part = 4'],
        ]),
        { mainKclPathName: 'main.kcl' },
      )
    }
  })

  it('normalizes remote archive roots and project entrypoints before first render', async () => {
    vi.useRealTimers()
    const zip = new JSZip()
    zip.file('project/main.kcl', 'main = 1')
    zip.file('project/src/entry.kcl', 'entry = 2')
    zip.file('project/thumbnail.png', 'png bytes')
    zip.file('__MACOSX/project/._main.kcl', 'metadata')
    zip.file('project/src/._entry.kcl', 'metadata')
    zip.file('project/project.toml', '[settings]\nentrypoint_path = "src/entry.kcl"\n')
    const zipBuffer = await zip.generateAsync({ type: 'arraybuffer' })
    const { storage } = createStorage()
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      fetch: vi.fn(async () =>
        responseFromBuffer(zipBuffer, 'application/zip'),
      ) as unknown as typeof fetch,
      location: {
        hostname: 'viewer.test',
        href: 'https://viewer.test/?fetch=https%3A%2F%2Ffiles.test%2Fproject.zip',
      },
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)
    await waitFor(() => app.state.source?.kind === 'browser-directory')

    webView.dispatchEvent(new Event('ready'))
    await waitFor(() => submit.mock.calls.length > 0)

    expect(
      Array.from(app.elements.directoryFileSelect.options).map(option => option.value),
    ).toEqual(['main.kcl', 'src/entry.kcl'])
    expect(submit).toHaveBeenCalledWith(
      new Map([
        ['main.kcl', 'main = 1'],
        ['project.toml', '[settings]\nentrypoint_path = "src/entry.kcl"\n'],
        ['src/entry.kcl', 'entry = 2'],
      ]),
      { mainKclPathName: 'src/entry.kcl' },
    )
  })

  it('uses a regular directory input outside Chrome and Edge', async () => {
    const { storage } = createStorage()
    const showDirectoryPicker = vi.fn(async () => {
      throw new Error('should not use File Access API')
    })
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: showDirectoryPicker as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7; rv:137.0) Gecko/20100101 Firefox/137.0',
        vendor: '',
      },
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    const regularDirectoryInput = document
      .getElementById('app')!
      .querySelector<HTMLInputElement>('[data-regular-directory-input]')!
    const mainFile = new File(['cube = 1'], 'main.kcl', {
      type: 'text/plain',
      lastModified: 4,
    })
    const nestedFile = new File(['part = 2'], 'part.kcl', {
      type: 'text/plain',
      lastModified: 6,
    })
    Object.defineProperty(mainFile, 'webkitRelativePath', {
      configurable: true,
      value: 'project/main.kcl',
    })
    Object.defineProperty(nestedFile, 'webkitRelativePath', {
      configurable: true,
      value: 'project/lib/part.kcl',
    })
    vi.spyOn(regularDirectoryInput, 'click').mockImplementation(() => {
      Object.defineProperty(regularDirectoryInput, 'files', {
        configurable: true,
        value: [mainFile, nestedFile],
      })
      regularDirectoryInput.dispatchEvent(new Event('change'))
    })

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.directoryButton.click()
    await flushMicrotasks()

    expect(showDirectoryPicker).not.toHaveBeenCalled()
    expect(app.state.source?.kind).toBe('browser-directory')
    expect(app.state.source?.label).toBe('project')

    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)
    await flushMicrotasks()

    expect(app.elements.directoryFileField.hidden).toBe(false)
    expect(
      Array.from(app.elements.directoryFileSelect.options).map(option => option.value),
    ).toEqual(['lib/part.kcl', 'main.kcl'])
    expect(app.elements.directoryFileSelect.value).toBe('main.kcl')
    expect(app.elements.sourceValue.hidden).toBe(true)
    expect(submit).toHaveBeenCalledWith(
      new Map([
        ['main.kcl', 'cube = 1'],
        ['lib/part.kcl', 'part = 2'],
      ]),
      { mainKclPathName: 'main.kcl' },
    )
    expect(app.state.pollTimer).toBe(0)
  })

  it('reruns a directory source when the active project file changes', async () => {
    const { storage } = createStorage()
    const directoryHandle = createMutableDirectoryHandle('project', {
      'main.kcl': 'cube = 1',
      'lib/part.kcl': 'part = 2',
    })
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(
        async () => directoryHandle as unknown as FileSystemDirectoryHandle,
      ),
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.directoryButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)
    await flushMicrotasks()

    expect(submit).toHaveBeenCalledTimes(1)
    expect(submit.mock.calls[0]?.[0]).toEqual(
      new Map([
        ['main.kcl', 'cube = 1'],
        ['lib/part.kcl', 'part = 2'],
      ]),
    )
    expect(submit.mock.calls[0]?.[1]).toEqual({ mainKclPathName: 'main.kcl' })

    app.elements.directoryFileSelect.value = 'lib/part.kcl'
    app.elements.directoryFileSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await vi.advanceTimersByTimeAsync(0)
    await flushMicrotasks()
    await flushMicrotasks()

    expect(app.state.activeDirectoryFilePath).toBe('lib/part.kcl')
    expect(submit).toHaveBeenCalledTimes(2)
    expect(submit.mock.calls[1]?.[0]).toEqual(
      new Map([
        ['main.kcl', 'cube = 1'],
        ['lib/part.kcl', 'part = 2'],
      ]),
    )
    expect(submit.mock.calls[1]?.[1]).toEqual({ mainKclPathName: 'lib/part.kcl' })
  })

  it('shows KCL errors for a directory source using the project entry file', async () => {
    const { storage } = createStorage()
    const writeClipboardText = vi.fn(async () => undefined)
    const directoryHandle = createMutableDirectoryHandle('project', {
      'main.kcl': 'foo = bar',
      'lib/part.kcl': 'part = 2',
    })
    const submit = vi.fn(async (_input, options) => {
      expect(options).toEqual({ mainKclPathName: 'main.kcl' })
      return {
        error: {
          kind: 'name',
          details: {
            msg: 'Undefined value `bar`.',
            sourceRanges: [[0, 3, 0]],
          },
        },
        nonFatal: [],
        variables: {},
        filenames: {
          0: { type: 'Local', value: 'main.kcl' },
          1: { type: 'Local', value: 'lib/part.kcl' },
        },
      }
    })
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(
        async () => directoryHandle as unknown as FileSystemDirectoryHandle,
      ),
      readClipboardText: vi.fn(async () => ''),
      writeClipboardText,
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.directoryButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)
    await flushMicrotasks()

    expect(app.elements.kclError.hidden).toBe(false)
    expect(app.elements.kclErrorText.textContent).toContain('main.kcl:1:1')
    expect(app.elements.kclErrorText.textContent).toContain('Undefined value `bar`.')

    app.elements.kclError.click()
    expect(writeClipboardText).toHaveBeenCalledWith('main.kcl:1:1')
  })

  it('sends websocket.pipe contents and writes the returned response back to websocket.pipe', async () => {
    const { storage } = createStorage()
    const directoryHandle = createMutableDirectoryHandle('project', {
      'main.kcl': 'cube = 1',
      'websocket.pipe': '',
    })
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)
    webView.rtc!.send.mockImplementation(async (message: string) =>
      message === '{"type":"ping"}' ? '{"ok":true}' : undefined,
    )

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(
        async () => directoryHandle as unknown as FileSystemDirectoryHandle,
      ),
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.directoryButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    await flushMicrotasks()

    directoryHandle.files.get('websocket.pipe')?.setText('{"type":"ping"}')

    await vi.advanceTimersByTimeAsync(1000)
    await flushMicrotasks()

    expect(webView.rtc?.send).toHaveBeenCalledWith('{"type":"ping"}')
    expect(directoryHandle.files.get('websocket.pipe')?.readText()).toBe('{"ok":true}')
  })

  it('writes nested binary websocket responses directly to websocket.pipe', async () => {
    const { storage } = createStorage()
    const directoryHandle = createMutableDirectoryHandle('project', {
      'main.kcl': 'cube = 1',
      'websocket.pipe': '',
    })
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)
    const binary = Uint8Array.from([1, 2, 3, 4])
    webView.rtc!.send.mockImplementation(async (message: string) =>
      message === '{"type":"binary"}' ? { data: binary } : undefined,
    )

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(
        async () => directoryHandle as unknown as FileSystemDirectoryHandle,
      ),
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.directoryButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    await flushMicrotasks()

    directoryHandle.files.get('websocket.pipe')?.setText('{"type":"binary"}')

    await vi.advanceTimersByTimeAsync(1000)
    await flushMicrotasks()

    expect(webView.rtc?.send).toHaveBeenCalledWith('{"type":"binary"}')
    expect([...((directoryHandle.files.get('websocket.pipe') as ReturnType<typeof createMutableFileHandle>).readBytes())]).toEqual([1, 2, 3, 4])
  })

  it('appends websocket pipe errors to errors.log when it exists', async () => {
    const { storage } = createStorage()
    const directoryHandle = createMutableDirectoryHandle('project', {
      'main.kcl': 'cube = 1',
      'websocket.pipe': '',
      'errors.log': '',
    })
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)
    webView.rtc!.send.mockRejectedValue(new Error('Pipe failed'))

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(
        async () => directoryHandle as unknown as FileSystemDirectoryHandle,
      ),
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.directoryButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    await flushMicrotasks()

    directoryHandle.files.get('websocket.pipe')?.setText('{"type":"ping"}')

    await vi.advanceTimersByTimeAsync(1000)
    await flushMicrotasks()

    expect(directoryHandle.files.get('errors.log')?.readText()).toContain('Pipe failed')
  })

  it('does not create websocket.pipe unless it already exists', async () => {
    const { storage } = createStorage()
    const directoryHandle = createMutableDirectoryHandle('project', {
      'main.kcl': 'cube = 1',
    })
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(
        async () => directoryHandle as unknown as FileSystemDirectoryHandle,
      ),
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.directoryButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    await flushMicrotasks()

    await vi.advanceTimersByTimeAsync(1000)
    await flushMicrotasks()

    expect(directoryHandle.files.has('websocket.pipe')).toBe(false)
  })

  it('appends execution errors to errors.log when it exists', async () => {
    const { storage } = createStorage()
    const directoryHandle = createMutableDirectoryHandle('project', {
      'main.kcl': 'cube = 1',
      'errors.log': '',
    })
    const submit = vi.fn(async () => {
      throw new Error('Render exploded')
    })
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(
        async () => directoryHandle as unknown as FileSystemDirectoryHandle,
      ),
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.directoryButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    await flushMicrotasks()

    expect(directoryHandle.files.get('errors.log')?.readText()).toContain('Render exploded')
  })

  it('binds getFileHandle to the directory handle when websocket.pipe is missing', async () => {
    const { storage } = createStorage()
    const baseDirectoryHandle = createMutableDirectoryHandle('project', {
      'main.kcl': 'cube = 1',
    })
    const directoryHandle: FakeDirectoryHandle = {
      ...baseDirectoryHandle,
      getFileHandle: async function (
        this: FakeDirectoryHandle,
        fileName: string,
        options?: { create?: boolean },
      ) {
        if (this !== directoryHandle) {
          throw new TypeError('Illegal invocation')
        }
        return baseDirectoryHandle.getFileHandle!(fileName, options)
      },
    }
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(
        async () => directoryHandle as unknown as FileSystemDirectoryHandle,
      ),
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.directoryButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    await flushMicrotasks()

    await vi.advanceTimersByTimeAsync(1000)
    await flushMicrotasks()

    expect(directoryHandle.files.has('websocket.pipe')).toBe(false)
  })

  it('does not re-send its own websocket.pipe response on the next poll', async () => {
    const { storage } = createStorage()
    const directoryHandle = createMutableDirectoryHandle('project', {
      'main.kcl': 'cube = 1',
      'websocket.pipe': '',
    })
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)
    webView.rtc!.send.mockResolvedValue('{"ok":true}')

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(
        async () => directoryHandle as unknown as FileSystemDirectoryHandle,
      ),
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.directoryButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    await flushMicrotasks()

    directoryHandle.files.get('websocket.pipe')?.setText('{"type":"ping"}')

    await vi.advanceTimersByTimeAsync(1000)
    await flushMicrotasks()
    const pipeSendCallsAfterFirstPoll = webView.rtc!.send.mock.calls.filter(
      ([message]) => message === '{"type":"ping"}',
    ).length
    await vi.advanceTimersByTimeAsync(1000)
    await flushMicrotasks()

    const pipeSendCallsAfterSecondPoll = webView.rtc!.send.mock.calls.filter(
      ([message]) => message === '{"type":"ping"}',
    ).length
    expect(pipeSendCallsAfterFirstPoll).toBe(1)
    expect(pipeSendCallsAfterSecondPoll).toBe(1)
    expect(directoryHandle.files.get('websocket.pipe')?.readText()).toBe('{"ok":true}')
  })

  it('ignores websocket bridge files when scanning a directory source', async () => {
    const { storage } = createStorage()
    const directoryHandle = createMutableDirectoryHandle('project', {
      'main.kcl': 'cube = 1',
      'websocket.pipe': '{"type":"ping"}',
    })
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(
        async () => directoryHandle as unknown as FileSystemDirectoryHandle,
      ),
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.directoryButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    await flushMicrotasks()

    expect(submit).toHaveBeenCalledTimes(1)
    expect(submit.mock.calls[0]?.[0]).toBeInstanceOf(Map)
    expect((submit.mock.calls[0]?.[0] as Map<string, string>).get('main.kcl')).toBe('cube = 1')
    expect((submit.mock.calls[0]?.[0] as Map<string, string>).has('websocket.pipe')).toBe(false)
  })

  it('ignores noisy hidden and generated directories when scanning a project directory', async () => {
    const { storage } = createStorage()
    const directoryHandle: FakeDirectoryHandle = {
      kind: 'directory',
      name: 'project',
      entries: async function* () {
        yield [
          '.git',
          {
            kind: 'directory',
            name: '.git',
            entries: async function* () {
              yield [
                'index',
                {
                  kind: 'file',
                  name: 'index',
                  getFile: async () => ({
                    lastModified: Date.now(),
                    size: 4,
                    text: async () => 'noisy',
                  }),
                },
              ]
            },
          },
        ]
        yield [
          'node_modules',
          {
            kind: 'directory',
            name: 'node_modules',
            entries: async function* () {
              yield [
                'dep.js',
                {
                  kind: 'file',
                  name: 'dep.js',
                  getFile: async () => ({
                    lastModified: Date.now(),
                    size: 4,
                    text: async () => 'noisy',
                  }),
                },
              ]
            },
          },
        ]
        yield [
          'main.kcl',
          {
            kind: 'file',
            name: 'main.kcl',
            getFile: async () => ({
              lastModified: 1,
              size: 8,
              text: async () => 'cube = 1',
            }),
          },
        ]
      },
    }
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(
        async () => directoryHandle as unknown as FileSystemDirectoryHandle,
      ),
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.directoryButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    await flushMicrotasks()

    expect(submit).toHaveBeenCalledTimes(1)
    expect(submit.mock.calls[0]?.[0]).toBeInstanceOf(Map)
    expect((submit.mock.calls[0]?.[0] as Map<string, string>).get('main.kcl')).toBe('cube = 1')
    expect((submit.mock.calls[0]?.[0] as Map<string, string>).has('.git/index')).toBe(false)
    expect((submit.mock.calls[0]?.[0] as Map<string, string>).has('node_modules/dep.js')).toBe(false)
  })

  it('ignores repeated ready events from the same web view instance', async () => {
    const { storage } = createStorage()
    const directoryHandle = createMutableDirectoryHandle('project', {
      'main.kcl': 'cube = 1',
    })
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(
        async () => directoryHandle as unknown as FileSystemDirectoryHandle,
      ),
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.directoryButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    await flushMicrotasks()

    expect(submit).toHaveBeenCalledTimes(1)
    const lastModifiedAfterFirstReady = app.state.lastModified

    webView.dispatchEvent(new Event('ready'))
    await vi.runOnlyPendingTimersAsync()
    await flushMicrotasks()

    expect(app.state.lastModified).toBe(lastModifiedAfterFirstReady)
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it('opens AI skill context before showing the AI KCL input', async () => {
    const { storage } = createStorage()

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => createStubWebView(async () => undefined),
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    app.elements.aiInputButton.click()
    await flushMicrotasks()

    expect(app.elements.aiInputButton.textContent).toBe('Clipboard')
    expect(app.elements.aiInputButton.getAttribute('aria-label')).toBe('Clipboard mode')
    expect(app.elements.aiInputButton.title).toBe('Clipboard mode')
    expect(app.elements.aiInputPanel.hidden).toBe(false)
    expect(app.elements.aiInputContext.hidden).toBe(false)
    expect(app.elements.aiInputModeTitle.textContent).toBe('Clipboard mode')
    expect(app.elements.aiInputModeHint.textContent).toContain('Press I understand to continue')
    expect(app.elements.aiInputContextTitle.textContent).toBe('AI Context')
    expect(app.elements.aiInputContextText.textContent).toContain('You are helping edit KCL')
    expect(app.elements.aiInputContextText.textContent).toContain('https://docs.zoo.dev')
    expect(app.elements.aiInputCancelButton.textContent).toBe('Cancel')
    expect(app.elements.aiInputUnderstandButton.textContent).toBe('I understand')
    expect(document.activeElement).toBe(app.elements.aiInputUnderstandButton)
    expect(app.elements.aiInputTextArea.hidden).toBe(true)
    expect(app.elements.aiInputTokenInput.hidden).toBe(true)
    expect(app.elements.aiInputContinueButton.closest('.ai-input-actions')?.hasAttribute('hidden')).toBe(true)

    app.elements.aiInputUnderstandButton.click()
    await flushMicrotasks()

    expect(app.elements.aiInputContext.hidden).toBe(true)
    expect(app.elements.aiInputTextArea.hidden).toBe(false)
    expect(document.activeElement).toBe(app.elements.aiInputTextArea)
    expect(app.elements.aiInputTextArea.rows).toBe(1)
    expect(app.elements.aiInputTextArea.placeholder).toContain('selected project file')
    expect(app.elements.aiInputPathInput.hidden).toBe(false)
    expect(app.elements.aiInputPathInput.value).toBe('main.kcl')
    expect(app.elements.aiInputFileSelect.hidden).toBe(false)
    expect([...app.elements.aiInputFileSelect.options].map(option => option.value)).toEqual([
      'main.kcl',
    ])
    expect(app.elements.aiInputTokenInput.placeholder).toBe('Zoo API key')
    expect(app.elements.aiInputTokenInput.hidden).toBe(false)
    expect(app.elements.aiInputContinueButton.textContent).toBe('Execute')
    expect(app.elements.aiInputContinueButton.getAttribute('aria-label')).toBe(
      'Execute AI KCL input',
    )
  })

  it('closes the AI skill context when Cancel is clicked', async () => {
    const { storage } = createStorage()

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => createStubWebView(async () => undefined),
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    app.elements.aiInputButton.click()
    await flushMicrotasks()

    app.elements.aiInputCancelButton.click()
    await flushMicrotasks()

    expect(app.elements.aiInputPanel.hidden).toBe(true)
    expect(app.state.aiInputVisible).toBe(false)
    expect(app.state.aiInputContextAcknowledged).toBe(false)
    expect(app.state.source).toBeNull()
    expect(document.activeElement).toBe(app.elements.aiInputButton)
  })

  it('accepts an API key from the AI input panel', async () => {
    const { storage, values } = createStorage()

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => createStubWebView(async () => undefined),
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    await openAiInputPanel(app)
    setToken(app.elements.aiInputTokenInput, 'ai-panel-token')

    expect(app.state.token).toBe('ai-panel-token')
    expect(values.get('zoo-api-token')).toBe('ai-panel-token')
    expect(app.elements.tokenInput.value).toBe('ai-panel******')
    expect(app.elements.aiInputTokenInput.value).toBe('ai-panel******')
  })

  it('connects from AI input Execute even when the KCL input is empty', async () => {
    const { storage } = createStorage()
    const webView = createStubWebView(async () => undefined)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    const startAttempts = vi.fn()
    app.elements.startButton.addEventListener('click', startAttempts)

    await openAiInputPanel(app)
    setToken(app.elements.aiInputTokenInput, 'api-token')
    app.elements.aiInputContinueButton.click()
    await flushMicrotasks()

    expect(app.state.source?.kind).toBe('ai-input')
    expect(app.elements.aiInputPanel.hidden).toBe(false)
    expect(app.state.aiInputText).toBe('')
    expect(startAttempts).toHaveBeenCalledTimes(1)
  })

  it('lets the underlying web view start listener run after a file is picked', async () => {
    const { storage } = createStorage()
    const fileHandle: FakeFileHandle = {
      kind: 'file',
      name: 'main.kcl',
      getFile: async () => ({
        lastModified: 1,
        text: async () => 'cube = 1',
      }),
    }
    const webViewStart = vi.fn()
    const webView = createStubWebView(async () => undefined, {
      onStartClick: webViewStart,
    })

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [fileHandle as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await flushMicrotasks()

    expect(app.state.source?.kind).toBe('file')
    expect(webViewStart).toHaveBeenCalledTimes(1)
  })

  it('retries connection when AI input Execute is clicked after an unconnected attempt', async () => {
    const { storage } = createStorage()
    const webView = createStubWebView(async () => undefined)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    const startAttempts = vi.fn()
    app.elements.startButton.addEventListener('click', startAttempts)

    await openAiInputPanel(app)
    setToken(app.elements.aiInputTokenInput, 'api-token')
    app.elements.aiInputContinueButton.click()
    await flushMicrotasks()

    expect(app.state.source?.kind).toBe('ai-input')
    expect(app.state.executor).toBeNull()
    expect(startAttempts).toHaveBeenCalledTimes(1)

    app.elements.aiInputContinueButton.click()
    await flushMicrotasks()

    expect(startAttempts).toHaveBeenCalledTimes(2)
  })

  it('loads and re-renders KCL only when AI input Execute is clicked', async () => {
    const { storage } = createStorage()
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    await openAiInputPanel(app)
    app.elements.aiInputTextArea.value = 'cube = 1'
    app.elements.aiInputTextArea.dispatchEvent(new Event('input', { bubbles: true }))
    await vi.advanceTimersByTimeAsync(301)
    await flushMicrotasks()

    expect(app.state.source).toBeNull()
    expect(submit).not.toHaveBeenCalled()

    app.elements.aiInputContinueButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await flushMicrotasks()

    expect(app.state.source?.kind).toBe('ai-input')
    expect(submit).toHaveBeenCalledWith(new Map([['main.kcl', 'cube = 1']]), {
      mainKclPathName: 'main.kcl',
    })

    expect(app.elements.aiInputPanel.hidden).toBe(true)
    await openAiInputPanel(app)
    expect(app.elements.aiInputTextArea.value).toBe('cube = 1')
    app.elements.aiInputTextArea.value = 'cube = 2'
    app.elements.aiInputTextArea.dispatchEvent(new Event('input', { bubbles: true }))
    await vi.advanceTimersByTimeAsync(301)
    await flushMicrotasks()

    expect(submit).toHaveBeenCalledTimes(1)

    app.elements.aiInputContinueButton.click()
    await flushMicrotasks()

    expect(submit).toHaveBeenCalledTimes(2)
    expect(submit).toHaveBeenLastCalledWith(new Map([['main.kcl', 'cube = 2']]), {
      mainKclPathName: 'main.kcl',
    })
  })

  it('edits multiple AI project files and submits them as a Map', async () => {
    const { storage } = createStorage()
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    await openAiInputPanel(app)

    app.elements.aiInputTextArea.value = 'import "lib.kcl"'
    app.elements.aiInputTextArea.dispatchEvent(new Event('input', { bubbles: true }))
    app.elements.aiInputAddButton.click()
    await flushMicrotasks()

    expect(app.elements.aiInputPathInput.value).toBe('file-1.kcl')
    app.elements.aiInputPathInput.value = 'lib.kcl'
    app.elements.aiInputPathInput.dispatchEvent(new Event('input', { bubbles: true }))
    app.elements.aiInputPathInput.dispatchEvent(new Event('change', { bubbles: true }))
    app.elements.aiInputTextArea.value = 'answer = 42'
    app.elements.aiInputTextArea.dispatchEvent(new Event('input', { bubbles: true }))

    expect([...app.elements.aiInputFileSelect.options].map(option => option.value)).toEqual([
      'lib.kcl',
      'main.kcl',
    ])

    app.elements.aiInputFileSelect.value = 'main.kcl'
    app.elements.aiInputFileSelect.dispatchEvent(new Event('change', { bubbles: true }))

    expect(app.elements.aiInputTextArea.value).toBe('import "lib.kcl"')

    app.elements.aiInputContinueButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await flushMicrotasks()

    expect(submit).toHaveBeenCalledWith(
      new Map([
        ['main.kcl', 'import "lib.kcl"'],
        ['lib.kcl', 'answer = 42'],
      ]),
      { mainKclPathName: 'main.kcl' },
    )

    app.elements.aiInputFileSelect.value = 'lib.kcl'
    app.elements.aiInputFileSelect.dispatchEvent(new Event('change', { bubbles: true }))
    app.elements.aiInputDeleteButton.click()

    expect([...app.elements.aiInputFileSelect.options].map(option => option.value)).toEqual([
      'main.kcl',
    ])
    expect(app.elements.aiInputTextArea.value).toBe('import "lib.kcl"')
  })

  it.each(['file', 'directory'])('keeps an idle %s from executing on timestamp-only changes', async kind => {
    const { storage } = createStorage()
    let modified = 0
    let sourceText = 'width = 42'
    const file: FakeFileHandle = {
      kind: 'file', name: 'main.kcl',
      getFile: async () => ({ lastModified: ++modified, text: async () => sourceText }),
    }
    const directory: FakeDirectoryHandle = {
      kind: 'directory', name: 'project',
      entries: async function* () { yield ['main.kcl', file] },
    }
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)
    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [file as unknown as FileSystemFileHandle]),
      showDirectoryPicker: vi.fn(async () => directory as unknown as FileSystemDirectoryHandle),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)
    setToken(app.elements.tokenInput, 'api-token')
    if (kind === 'file') app.elements.fileButton.click()
    else app.elements.directoryButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)
    await flushMicrotasks()
    expect(submit).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(submit).toHaveBeenCalledTimes(1)
    expect(app.state.execution).toBeNull()

    sourceText = 'width = 50'
    await vi.advanceTimersByTimeAsync(1000)
    expect(submit).toHaveBeenCalledTimes(2)
    expect(submit).toHaveBeenLastCalledWith(new Map([['main.kcl', sourceText]]), {
      mainKclPathName: 'main.kcl',
    })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(submit).toHaveBeenCalledTimes(2)
    expect(app.state.execution).toBeNull()
  })

  it('keeps controls visible during file reloads and fits the camera only on first load', async () => {
    const { storage } = createStorage()
    const file = createMutableFileHandle('main.kcl', 'width = 42')
    const initial = { errors: [], variables: { width: { type: 'Number', value: 42 } } }
    const submit = vi.fn(async (): Promise<unknown> => initial)
    const webView = createStubWebView(submit)
    webView.rtc!.send.mockImplementation(async raw => {
      const request = JSON.parse(String(raw))
      if (request.cmd?.type !== 'scene_get_entity_ids') return undefined
      return {
        request_id: request.cmd_id, success: true,
        resp: { type: 'modeling', data: { modeling_response: {
          type: 'scene_get_entity_ids', data: { entity_ids: [] },
        } } },
      }
    })
    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [file as unknown as FileSystemFileHandle]),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)
    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)
    await flushMicrotasks()
    app.elements.parametersToggleButton.click()
    app.elements.resultsToggleButton.click()
    const input = app.elements.parametersList.querySelector<HTMLInputElement>('[data-parameter-value]')!
    input.focus()
    const results = app.elements.resultsList.innerHTML
    const zoomCount = () => webView.rtc!.send.mock.calls.filter(([message]) =>
      String(message).includes('\"type\":\"zoom_to_fit\"'),
    ).length
    expect(zoomCount()).toBe(1)

    const pending = deferred()
    submit.mockImplementationOnce(() => pending.promise)
    file.setText('width = 50')
    await vi.advanceTimersByTimeAsync(1000)
    expect(app.state.execution).not.toBeNull()
    expect(app.state.parameterOverrideInput).toBeNull()
    for (const element of [
      app.elements.parametersShell, app.elements.parametersPanel, app.elements.resultsPanel,
      app.elements.edgesButton, app.elements.xrayButton, app.elements.selectionModeBodyButton,
    ]) expect(element.hidden).toBe(false)
    expect(app.elements.resultsList.innerHTML).toBe(results)
    expect(app.elements.parametersList.querySelector('[data-parameter-value]')).toBe(input)
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe('50')
    expect(zoomCount()).toBe(1)

    pending.resolve({ errors: [], variables: { width: { type: 'Number', value: 50 } } })
    await flushMicrotasks()
    expect(app.state.execution).toBeNull()
    expect(app.elements.parametersShell.hidden).toBe(false)
    expect(zoomCount()).toBe(1)

    app.elements.fileButton.click()
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(0)
    await flushMicrotasks()
    expect(zoomCount()).toBe(2)
  })

  it('cancels superseded parameter runs and ignores their late results and errors', async () => {
    const { storage } = createStorage()
    const initial = { errors: [], variables: { width: { type: 'Number', value: 42 } } }
    const submit = vi.fn(async (): Promise<unknown> => initial)
    const webView = createStubWebView(submit)
    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [
        createMutableFileHandle('main.kcl', 'width = 42\nenabled = true') as unknown as FileSystemFileHandle,
      ]),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)
    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)
    await flushMicrotasks()
    app.elements.parametersToggleButton.click()

    const runs = Array.from({ length: 4 }, () => deferred())
    const change = (name: string, value: number | boolean, index: number) => {
      submit.mockImplementationOnce(async () => {
        const result = await runs[index].promise
        if (index === 1) throw new DOMException('Cancelled', 'AbortError')
        return result
      })
      const input = app.elements.parametersList.querySelector<HTMLInputElement>(
        `[data-parameter-name="${name}"]:is([data-parameter-value], [data-parameter-checkbox])`,
      )!
      if (typeof value === 'boolean') input.checked = value
      else input.value = String(value)
      input.dispatchEvent(new Event('change', { bubbles: true }))
    }
    change('width', 100, 0)
    change('enabled', false, 1)
    expect(webView.rtc!.executor().cancel).toHaveBeenCalledTimes(1)
    const secondExecution = app.state.execution
    runs[0].resolve({ errors: [], variables: { stale: true } })
    await flushMicrotasks()
    expect(app.state.execution).toBe(secondExecution)
    expect(window.zooExecutorResult).toEqual(initial)

    change('width', 150, 2)
    const thirdExecution = app.state.execution
    runs[1].resolve({ errors: ['stale execution error'] })
    await flushMicrotasks()
    expect(app.state.execution).toBe(thirdExecution)
    expect(app.elements.kclError.hidden).toBe(true)
    submit.mockImplementationOnce(() => runs[3].promise)
    const reset = app.elements.parametersList.querySelector<HTMLButtonElement>(
      '[data-parameter-reset][data-parameter-name="width"]',
    )!
    expect(reset.disabled).toBe(false)
    reset.click()
    expect(webView.rtc!.executor().cancel).toHaveBeenCalledTimes(3)
    expect(submit).toHaveBeenLastCalledWith(new Map([
      ['main.kcl', 'width = 42\nenabled = false'],
    ]), { mainKclPathName: 'main.kcl' })
    expect(app.elements.parametersShell.hidden).toBe(false)
    const latest = { errors: [], variables: { latest: true } }
    runs[3].resolve(latest)
    await flushMicrotasks()
    expect(app.state.execution).toBeNull()
    expect(window.zooExecutorResult).toEqual(latest)
    runs[2].resolve({ errors: [], variables: { stale: true } })
    await flushMicrotasks()
    expect(window.zooExecutorResult).toEqual(latest)
    expect(app.elements.kclError.hidden).toBe(true)
  })

  it('keeps the scene UI and pane contents visible during parameter changes and resets', async () => {
    const { storage } = createStorage()
    const result = { errors: [], variables: { width: { type: 'Number', value: 42 } } }
    const submit = vi.fn(async () => result)
    const webView = createStubWebView(submit)
    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => [
        createMutableFileHandle('main.kcl', 'width = 42') as unknown as FileSystemFileHandle,
      ]),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)
    setToken(app.elements.tokenInput, 'api-token')
    app.elements.fileButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)
    await flushMicrotasks()
    app.elements.parametersToggleButton.click()
    app.elements.resultsToggleButton.click()
    app.elements.viewsToggleButton.click()
    app.elements.exportToggleButton.click()
    const valueInput = app.elements.parametersList.querySelector<HTMLInputElement>('[data-parameter-value]')!
    const slider = app.elements.parametersList.querySelector('[data-parameter-range]')
    const toggleCheck = app.elements.parametersToggleButton.querySelector('input')
    const bodyCheck = app.elements.selectionModeBodyButton.querySelector('input')
    const edgesIcon = app.elements.edgesButton.querySelector('svg')
    const exportOption = app.elements.exportOptions.querySelector('button')
    valueInput.focus()
    const resultsMarkup = app.elements.resultsList.innerHTML
    app.elements.parametersList.scrollTop = 24
    app.elements.resultsList.scrollTop = 18

    const expectVisible = () => {
      for (const element of [
        app.elements.parametersShell, app.elements.parametersPanel,
        app.elements.resultsPanel, app.elements.viewsPanel, app.elements.exportPopover,
        app.elements.edgesButton, app.elements.xrayButton, app.elements.noUiToggleButton,
        app.elements.selectionModeBodyButton, app.elements.selectionModeFeatureButton,
        app.elements.selectionUuidValue,
      ]) {
        expect(element.hidden).toBe(false)
      }
      expect(app.elements.parametersList.querySelector('[data-parameter-value]')).toBe(valueInput)
      expect(app.elements.parametersList.querySelector('[data-parameter-range]')).toBe(slider)
      expect(app.elements.parametersToggleButton.querySelector('input')).toBe(toggleCheck)
      expect(app.elements.selectionModeBodyButton.querySelector('input')).toBe(bodyCheck)
      expect(app.elements.edgesButton.querySelector('svg')).toBe(edgesIcon)
      expect(app.elements.exportOptions.querySelector('button')).toBe(exportOption)
      expect(document.activeElement).toBe(valueInput)
      expect(webView.rtc!.send.mock.calls.filter(([message]) =>
        String(message).includes('\"type\":\"zoom_to_fit\"'),
      )).toHaveLength(1)
      expect(app.elements.resultsList.innerHTML).toBe(resultsMarkup)
      expect(app.elements.parametersList.scrollTop).toBe(24)
      expect(app.elements.resultsList.scrollTop).toBe(18)
    }
    for (const reset of [false, true]) {
      const pending = deferred()
      submit.mockImplementationOnce(() => pending.promise as Promise<typeof result>)
      if (reset) {
        app.elements.parametersList.querySelector<HTMLButtonElement>('[data-parameter-reset]')!.click()
      } else {
        const input = app.elements.parametersList.querySelector<HTMLInputElement>('[data-parameter-value]')!
        input.value = '100'
        input.dispatchEvent(new Event('change', { bubbles: true }))
      }
      expect(app.state.execution).not.toBeNull()
      expectVisible()
      expect(app.elements.parametersList.querySelector<HTMLInputElement>('[data-parameter-value]')?.value)
        .toBe(reset ? '42' : '100')
      pending.resolve(result)
      await flushMicrotasks()
      expectVisible()
    }
  })

  it('resets changed numeric and boolean parameters independently to their loaded values', async () => {
    const { storage } = createStorage()
    const directoryHandle = createMutableDirectoryHandle('project', {
      'main.kcl': 'import "params.kcl"\nwidth = 42\nenabled = true',
      'params.kcl': 'height = 7',
    })
    const submit = vi.fn(async () => ({ errors: [], variables: {} }))
    const webView = createStubWebView(submit)
    const app = createApp(document.getElementById('app')!, {
      showDirectoryPicker: vi.fn(async () => directoryHandle as unknown as FileSystemDirectoryHandle),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)
    setToken(app.elements.tokenInput, 'api-token')
    app.elements.directoryButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)
    await flushMicrotasks()
    app.elements.parametersToggleButton.click()

    const control = (name: string) => app.elements.parametersList.querySelector<HTMLInputElement>(
      `[data-parameter-name="${name}"]:is([data-parameter-value], [data-parameter-checkbox])`,
    )!
    const reset = (name: string) => app.elements.parametersList.querySelector<HTMLButtonElement>(
      `[data-parameter-reset][data-parameter-name="${name}"]`,
    )
    const change = async (name: string, value: number | boolean) => {
      const input = control(name)
      if (typeof value === 'boolean') input.checked = value
      else input.value = String(value)
      input.dispatchEvent(new Event('change', { bubbles: true }))
      await flushMicrotasks()
    }

    expect(app.elements.parametersList.querySelector('[data-parameter-reset]')).toBeNull()
    await change('width', 100)
    await change('width', 120)
    await change('enabled', false)
    await change('height', 15)
    expect(reset('width')?.getAttribute('aria-label')).toBe('Reset width to 42')
    expect(reset('enabled')).not.toBeNull()
    expect(reset('height')?.dataset.parameterPath).toBe('params.kcl')

    reset('width')!.click()
    await flushMicrotasks()
    expect(control('width').value).toBe('42')
    expect(reset('width')).toBeNull()
    expect(control('enabled').checked).toBe(false)
    expect(control('height').value).toBe('15')
    expect(reset('enabled')).not.toBeNull()
    expect(reset('height')).not.toBeNull()

    reset('enabled')!.click()
    await flushMicrotasks()
    expect(control('enabled').checked).toBe(true)
    expect(reset('enabled')).toBeNull()
    await change('height', 7)
    expect(reset('height')).toBeNull()
    expect(submit).toHaveBeenLastCalledWith(new Map([
      ['main.kcl', 'import "params.kcl"\nwidth = 42\nenabled = true'],
      ['params.kcl', 'height = 7'],
    ]), { mainKclPathName: 'main.kcl' })

    await change('width', 50)
    expect(reset('width')).not.toBeNull()
    app.elements.directoryButton.click()
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(0)
    await flushMicrotasks()
    expect(control('width').value).toBe('42')
    expect(reset('width')).toBeNull()
  })

  it('shows Imports after native parameters with parameters grouped by file', async () => {
    const { storage } = createStorage()
    const directory = createMutableDirectoryHandle('project', {
      'main.kcl': 'import "lib.kcl"\nimport "params.kcl"\nzeta = 1\nenabled = true\nanswer = 42',
      'lib.kcl': 'zulu = 8\namount = 7',
      'params.kcl': 'radius = 9',
    })
    const submit = vi.fn(async () => undefined)
    const webView = createStubWebView(submit)
    const app = createApp(document.getElementById('app')!, {
      showDirectoryPicker: vi.fn(async () => directory as unknown as FileSystemDirectoryHandle),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)
    setToken(app.elements.tokenInput, 'api-token')
    app.elements.directoryButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await vi.advanceTimersByTimeAsync(0)
    await flushMicrotasks()
    app.elements.parametersToggleButton.click()

    const names = (element: Element) => [...element.querySelectorAll<HTMLElement>(
      '[data-parameter-range], [data-parameter-checkbox]',
    )].map(input => input.dataset.parameterName)
    const native = () => app.elements.parametersList.querySelector('[data-native-parameters]')!
    const imports = () => app.elements.parametersList.querySelector<HTMLDetailsElement>('[data-parameter-imports]')!
    expect(names(native())).toEqual(['zeta', 'enabled', 'answer'])
    expect(native().closest('details')).toBeNull()
    expect(app.elements.parametersList.querySelectorAll('details')).toHaveLength(3)
    expect(app.elements.parametersList.firstElementChild).toBe(native())
    expect(native().nextElementSibling).toBe(imports())
    const files = () => [...imports().querySelectorAll<HTMLDetailsElement>('[data-parameter-file]')]
    expect(files().map(file => file.dataset.parameterGroupPath)).toEqual(['lib.kcl', 'params.kcl'])
    expect(files().map(file => file.querySelector('summary .parameter-group-label')?.textContent)).toEqual(['lib.kcl', 'params.kcl'])
    expect(files().map(names)).toEqual([['zulu', 'amount'], ['radius']])
    expect(imports().querySelector('summary .parameter-group-label')?.textContent).toBe('Imports')
    expect(imports().querySelector('.parameter-group-count')).toBeNull()
    expect(names(imports())).toEqual(['zulu', 'amount', 'radius'])
    expect(imports().open).toBe(false)

    imports().open = true
    imports().dispatchEvent(new Event('toggle', { bubbles: true }))
    files()[0]!.open = true
    files()[0]!.dispatchEvent(new Event('toggle', { bubbles: true }))
    const amount = imports().querySelector<HTMLInputElement>('[data-parameter-value][data-parameter-name="amount"]')!
    amount.value = '12'
    amount.dispatchEvent(new Event('change', { bubbles: true }))
    await flushMicrotasks()
    expect(imports().open).toBe(true)
    expect(files()[0]!.open).toBe(true)
    expect(files()[1]!.open).toBe(false)
    expect((submit.mock.calls.at(-1)![0] as Map<string, string>).get('lib.kcl')).toBe('zulu = 8\namount = 12')
    const reset = imports().querySelector<HTMLButtonElement>('[data-parameter-reset]')!
    expect(reset.dataset.parameterPath).toBe('lib.kcl')
    reset.click()
    await flushMicrotasks()
    expect((submit.mock.calls.at(-1)![0] as Map<string, string>).get('lib.kcl')).toBe('zulu = 8\namount = 7')
    expect(imports().querySelector('[data-parameter-reset]')).toBeNull()
    app.elements.parametersToggleButton.click()
    app.elements.parametersToggleButton.click()
    expect(imports().open).toBe(true)

    app.elements.directoryFileSelect.value = 'lib.kcl'
    app.elements.directoryFileSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushMicrotasks()
    expect(names(native())).toEqual(['zulu', 'amount'])
    expect(names(imports())).toEqual(['zeta', 'enabled', 'answer', 'radius'])
  })

  it('shows an Imports section without a native section when only imports have parameters', async () => {
    const { storage } = createStorage()
    const submit = vi.fn(async () => ({
      errors: [],
      variables: {
        body: {
          type: 'Solid',
          value: {
            id: 'solid-1',
          },
        },
      },
    }))
    const webView = createStubWebView(submit)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    setToken(app.elements.tokenInput, 'api-token')
    await openAiInputPanel(app)

    app.elements.aiInputTextArea.value = 'import "params.kcl"\nimport "part.kcl"'
    app.elements.aiInputTextArea.dispatchEvent(new Event('input', { bubbles: true }))

    app.elements.aiInputAddButton.click()
    await flushMicrotasks()
    app.elements.aiInputPathInput.value = 'params.kcl'
    app.elements.aiInputPathInput.dispatchEvent(new Event('input', { bubbles: true }))
    app.elements.aiInputPathInput.dispatchEvent(new Event('change', { bubbles: true }))
    app.elements.aiInputTextArea.value = 'answer = 42\nenabled = true'
    app.elements.aiInputTextArea.dispatchEvent(new Event('input', { bubbles: true }))

    app.elements.aiInputAddButton.click()
    await flushMicrotasks()
    app.elements.aiInputPathInput.value = 'part.kcl'
    app.elements.aiInputPathInput.dispatchEvent(new Event('input', { bubbles: true }))
    app.elements.aiInputPathInput.dispatchEvent(new Event('change', { bubbles: true }))
    app.elements.aiInputTextArea.value = "profile = startSketchOn('XY')\nbody = cube()"
    app.elements.aiInputTextArea.dispatchEvent(new Event('input', { bubbles: true }))

    app.elements.aiInputContinueButton.click()
    await flushMicrotasks()
    webView.dispatchEvent(new Event('ready'))
    await flushMicrotasks()

    app.elements.parametersToggleButton.click()

    const groups = [
      ...app.elements.parametersList.querySelectorAll<HTMLDetailsElement>('[data-parameter-group]'),
    ]
    expect(groups).toHaveLength(2)
    expect(groups[0]?.querySelector('.parameter-group-label')?.textContent).toBe('Imports')
    expect(groups[1]?.querySelector('.parameter-group-label')?.textContent).toBe('params.kcl')
    expect(app.elements.parametersList.querySelector('[data-native-parameters]')).toBeNull()

    const paramsNames = [
      ...groups[0]!.querySelectorAll<HTMLElement>(
        '[data-parameter-range], [data-parameter-checkbox]',
      ),
    ].map(element => element.dataset.parameterName)
    expect(paramsNames).toEqual(['answer', 'enabled'])
  })

  it('does not start the web view when AI input changes before Execute is clicked', async () => {
    const { storage } = createStorage()
    const webView = createStubWebView(async () => undefined)

    const app = createApp(document.getElementById('app')!, {
      showOpenFilePicker: vi.fn(async () => []),
      showDirectoryPicker: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as typeof window.showDirectoryPicker,
      readClipboardText: vi.fn(async () => ''),
      createWebView: () => webView,
      measure: () => ({ width: 640, height: 360 }),
      storage,
    })
    mounted.push(app)

    const startAttempts = vi.fn()
    app.elements.startButton.addEventListener('click', startAttempts)

    setToken(app.elements.tokenInput, 'api-token')
    await openAiInputPanel(app)
    app.elements.aiInputTextArea.value = 'cube = 1'
    app.elements.aiInputTextArea.dispatchEvent(new Event('input', { bubbles: true }))
    await vi.advanceTimersByTimeAsync(300)
    await flushMicrotasks()

    expect(app.state.source).toBeNull()
    expect(app.state.executor).toBeNull()
    expect(app.state.execution).toBeNull()
    expect(startAttempts).not.toHaveBeenCalled()

    app.elements.aiInputTextArea.value = 'cube = 2'
    app.elements.aiInputTextArea.dispatchEvent(new Event('input', { bubbles: true }))
    expect(app.state.aiInputText).toBe('cube = 2')
    expect(app.state.executor).toBeNull()
    expect(app.state.source).toBeNull()
    await vi.advanceTimersByTimeAsync(301)
    await flushMicrotasks()

    expect(startAttempts).not.toHaveBeenCalled()

    app.elements.aiInputContinueButton.click()
    await flushMicrotasks()

    expect(app.state.source?.kind).toBe('ai-input')
    expect(startAttempts).toHaveBeenCalledTimes(1)
  })

  it('starts the web view from AI input in OAuth mode before an app token exists', async () => {
    const { storage } = createStorage()
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: vi.fn(() => null),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      },
    })
    const oauthClient = {
      token: undefined,
      oauth2: {
        getAccessToken: vi.fn(async () => undefined),
        fetchAuthorizationCode: vi.fn(),
      },
      getAccessToken: vi.fn(async () => undefined),
      authorize: vi.fn(async () => undefined),
      isReturningFromAuthServer: vi.fn(async () => false),
    }
    const webView = createStubWebView(async () => undefined)

    try {
      const app = createApp(document.getElementById('app')!, {
        showOpenFilePicker: vi.fn(async () => []),
        showDirectoryPicker: vi.fn(async () => {
          throw new DOMException('aborted', 'AbortError')
        }) as typeof window.showDirectoryPicker,
        readClipboardText: vi.fn(async () => ''),
        createClient: vi.fn(() => oauthClient),
        createWebView: () => webView,
        measure: () => ({ width: 640, height: 360 }),
        location: { hostname: 'viewer.zoo.dev', href: 'https://viewer.zoo.dev' },
        storage,
      })
      mounted.push(app)

      const startAttempts = vi.fn()
      app.elements.startButton.addEventListener('click', startAttempts)

      await openAiInputPanel(app)
      expect(app.elements.aiInputTokenInput.hidden).toBe(false)
      setToken(app.elements.aiInputTokenInput, 'api-token')
      app.elements.aiInputTextArea.value = 'cube = 1'
      app.elements.aiInputTextArea.dispatchEvent(new Event('input', { bubbles: true }))
      await vi.advanceTimersByTimeAsync(301)
      await flushMicrotasks()

      expect(app.state.source).toBeNull()
      expect(startAttempts).not.toHaveBeenCalled()

      app.elements.aiInputContinueButton.click()
      await flushMicrotasks()

      expect(app.state.source?.kind).toBe('ai-input')
      expect(startAttempts).toHaveBeenCalledTimes(1)
      await expect(oauthClient.oauth2.getAccessToken()).resolves.toEqual({
        token: { value: 'api-token' },
      })
      expect(oauthClient.getAccessToken).not.toHaveBeenCalled()
      expect(oauthClient.authorize).not.toHaveBeenCalled()
    } finally {
      if (originalLocalStorage) {
        Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
      }
    }
  })

})
