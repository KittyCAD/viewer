// Transport for Zoo Viewer when a host cannot open OAuth inside its iframe.
import { OAuth2AuthCodePKCE } from '@kittycad/oauth2-auth-code-pkce'
import type { ZooViewerConfig } from './settings'

export const defaultViewerClientId = '1f68e219-54a0-4577-bbeb-baa55f4cfbe2'
export const defaultViewerRedirect = 'https://viewer.zoo.dev'

const statePrefix = 'viewer-embed.'
export const embeddedView = () =>
  window.parent !== window && new URLSearchParams(location.search).get('embed') === 'mcp'

// A host supplies a port to this exact viewer origin after its frame loads.
// Install the listener before waiting for settings, authentication, or a first paint.
export function connectEmbed(): Promise<MessagePort> {
  return new Promise(resolve => {
    const accept = (event: MessageEvent) => {
      if (event.source !== window.parent || event.data?.type !== 'zoo-viewer/connect' || event.ports.length !== 1) return
      window.removeEventListener('message', accept)
      const port = event.ports[0]!
      port.postMessage({ type: 'connected' })
      resolve(port)
    }
    window.addEventListener('message', accept)
  })
}

export function showEmbedCallback(root: HTMLElement, url: URL): boolean {
  const state = url.searchParams.get('state')
  if (window.parent !== window || !state?.startsWith(statePrefix)) return false
  const code = url.searchParams.get('code')
  history.replaceState(null, '', url.pathname)
  if (!code) {
    root.textContent = 'Zoo sign-in did not finish. Return to the viewer in your chat and try again.'
    return true
  }
  root.innerHTML = `<main class="embed-auth"><label>Paste this one-time code into Zoo Viewer in your chat.
    <input readonly aria-label="Viewer sign-in code"></label><button type="button">Copy code</button></main>`
  const input = root.querySelector('input')!
  input.value = state + ':' + code
  const button = root.querySelector('button')!
  button.onclick = async () => {
    try { await navigator.clipboard.writeText(input.value); button.textContent = 'Copied' }
    catch { input.select() }
  }
  return true
}

export async function signInToEmbed(root: HTMLElement, port: MessagePort, config: ZooViewerConfig): Promise<string> {
  const api = config.apiBaseUrl || 'https://api.zoo.dev'
  const clientId = config.oauthClientId || defaultViewerClientId
  const redirect = config.oauthRedirectUrl || defaultViewerRedirect
  const state = statePrefix + crypto.randomUUID()
  const { codeVerifier, codeChallenge } = await OAuth2AuthCodePKCE.generatePKCECodes()
  const authorize = new URL('/oauth2/authorize', api)
  authorize.search = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirect, scope: 'modeling',
    state, code_challenge: codeChallenge, code_challenge_method: 'S256',
  }).toString()

  root.innerHTML = `<form class="embed-auth">
    <h1>Sign in to Zoo Viewer</h1>
    <button type="button">Sign in with Zoo</button>
    <label>One-time code from your browser <input required autocomplete="off" spellcheck="false"></label>
    <button type="submit">Continue</button><p role="status"></p></form>`
  const form = root.querySelector('form')!
  form.querySelector('button')!.onclick = () => port.postMessage({ type: 'authorize', url: authorize.href })
  const input = form.querySelector('input')!
  const submit = form.querySelector<HTMLButtonElement>('[type=submit]')!
  const status = form.querySelector('[role=status]')!
  return new Promise(resolve => {
    form.onsubmit = async event => {
      event.preventDefault()
      const [returnedState, code, extra] = input.value.trim().split(':')
      if (returnedState !== state || !code || extra !== undefined) {
        status.textContent = 'Use the code from the sign-in you started in this viewer.'
        return
      }
      if (submit.disabled) return
      submit.disabled = true
      try {
        const response = await fetch(new URL('/oauth2/token', api), {
          method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
          body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId,
            redirect_uri: redirect, code, code_verifier: codeVerifier }),
        })
        if (!response.ok) throw new Error()
        const { access_token } = await response.json()
        if (typeof access_token !== 'string' || !access_token) throw new Error()
        input.value = ''
        resolve(access_token)
      } catch {
        status.textContent = 'Sign in with Zoo again to get a new code.'
        submit.disabled = false
      }
    }
  })
}
