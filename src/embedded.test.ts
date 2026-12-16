import { afterEach, expect, it, vi } from 'vitest'
import { showEmbedCallback, signInToEmbed } from './embedded'

afterEach(() => { vi.unstubAllGlobals(); document.body.replaceChildren() })

it('binds browser approval to the originating frame and exchanges the code directly with Zoo', async () => {
  const postMessage = vi.fn()
  const fetch = vi.fn(async () => Response.json({ access_token: 'test-modeling-token' }))
  vi.stubGlobal('fetch', fetch)
  const root = document.createElement('main')
  const result = signInToEmbed(root, { postMessage } as unknown as MessagePort, {})
  await vi.waitFor(() => expect(root.querySelector('form')).not.toBeNull())
  root.querySelector('button')!.click()
  const url = new URL(postMessage.mock.calls[0]![0].url)
  expect(url.origin + url.pathname).toBe('https://api.zoo.dev/oauth2/authorize')
  expect(url.searchParams.get('scope')).toBe('modeling')
  const input = root.querySelector('input')!
  input.value = 'wrong-state:code'
  root.querySelector('form')!.requestSubmit()
  expect(fetch).not.toHaveBeenCalled()

  const callback = new URL('https://viewer.zoo.dev/')
  callback.searchParams.set('state', url.searchParams.get('state')!)
  callback.searchParams.set('code', 'approved-code')
  const page = document.createElement('main')
  expect(showEmbedCallback(page, callback)).toBe(true)
  input.value = page.querySelector('input')!.value
  root.querySelector('form')!.requestSubmit()
  expect(await result).toBe('test-modeling-token')
  const [endpoint, init] = (fetch.mock.calls as unknown as [URL, RequestInit][])[0]!
  expect(endpoint.href).toBe('https://api.zoo.dev/oauth2/token')
  const form = init.body as URLSearchParams
  expect(form.get('code')).toBe('approved-code')
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(form.get('code_verifier')!))
  expect(Buffer.from(digest).toString('base64url')).toBe(url.searchParams.get('code_challenge'))
  expect(postMessage).toHaveBeenCalledTimes(1)
})
