# Zoo Viewer

![Zoo Viewer logo](public/zoo-viewer-logo-256.png)

Zoo Viewer is a browser app for loading
[KCL](https://docs.zoo.dev/docs/kcl) projects, connecting them to the
[KittyCAD Engine API](https://zoo.dev/docs/developer-tools/api/modeling/open-a-websocket-which-accepts-modeling-commands?lang=typescript), and inspecting the rendered
model.

https://github.com/user-attachments/assets/695c3edf-2845-4fc4-995e-51fc1535849d

[![Zoo Viewer demo video. Click to play.](public/out.png)](public/output.mp4)

## Purpose

### Code CAD

The primary purpose of this application is to make Code CAD practical to
debug. A user can open a KCL file, project directory, or ZIP archive, edit source locally,
and see the Zoo-rendered model update when the source changes.

### AI CAD

The app is also designed for AI CAD workflows. Generated KCL can enter
through the AI input panel, remote fetch URLs, or the embedded `postMessage`
API.

### Embedding

`viewer` can be embedded via iframe (of course with the appropriate CORS
policies setup too).

### Debugging Facility

The viewer exposes enough runtime state to understand what happened during
execution. It helps debug Zoo Design Studio, the KittyCAD Engine API, and KCL
execution behavior.

Useful debugging surfaces include KCL execution errors, top-level values,
selected UUIDs, scene commands, views, exports, and raw executor results.

## Setup

Prerequisites:

- Node.js and npm.
- `make`, used by the npm scripts.
- A modern browser. Chrome and Edge get the best File System Access API
  experience; other browsers use file input fallbacks.
- A Zoo API token for local development, available from the
  [Zoo account developer tab](https://zoo.dev/account), to connect to the KittyCAD Engine API.

Install dependencies from the lockfile:

```sh
npm ci
```

## Run Locally

Start the development server:

```sh
npm run serve
```

The serve workflow builds the app, copies the required KCL WASM asset,
serves `public/`, watches `src/main.ts`, enables CORS for local embedding,
and listens at `http://127.0.0.1:3000`.

For local runs, paste a
[Zoo API token](https://docs.zoo.dev/docs/developer-tools) into the token
field before loading a source. The token is stored in `localStorage` as
`zoo-api-token` and is masked after entry.

## Build And Test

Create a production-style browser bundle:

```sh
npm run build
```

Run the jsdom test suite:

```sh
npm test
```

## Runtime Behavior

### Runtime Settings

Before initializing the app, the viewer fetches `/settings.json` from its
origin. Serve this optional file alongside the app to configure a deployment
without rebuilding:

```json
{
  "zooViewerConfig": {
    "apiBaseUrl": "https://api.zoo.dev",
    "webBaseUrl": "https://zoo.dev",
    "docsBaseUrl": "https://docs.zoo.dev",
    "oauthRedirectUrl": "https://viewer.zoo.dev",
    "oauthClientId": "1f68e219-54a0-4577-bbeb-baa55f4cfbe2"
  }
}
```

All fields are optional. Missing, invalid, or unavailable settings use the
existing defaults. Settings are requested without caching. Existing
`window.zooViewerConfig` values are also supported, with fetched settings
taking precedence.

To use API-token authentication, add `"apiToken": "your-token"` inside
`zooViewerConfig`. A configured token selects API-token authentication even
on hosted domains. A token saved in the browser's `localStorage` takes
precedence; the configured token is not automatically saved there.
Anyone who can access `/settings.json` can read and use its token.

### Authentication And Execution

The app mounts a `ZooWebView`, creates a Zoo API client pointed at the Zoo
API base URL documented in the [Zoo API reference](https://docs.zoo.dev/docs/developer-tools/api),
and executes selected [KCL](https://docs.zoo.dev/docs/kcl) through the web
view executor, eventually hitting the KittyCAD Engine API.

On `viewer.zoo.dev`, it uses OAuth with the configured viewer redirect URL.
On localhost-style hosts, it uses the explicit API token flow. OAuth at the time
of writing is not generally available to developers. Prefer the API token flow
for now.


### Source Inputs

Supported source inputs:

- Single `.kcl` file.
- Project directory with an active entry file selector.
- Project ZIP archive.
- Clipboard text.
- AI input panel with a small multi-file KCL editor.
- Remote file or archive loaded from `?fetch=<url>`.
- Embedded projects sent by `window.postMessage` as an object or JSON string:

```js
{ action: 'load', project: { 'main.kcl': '...' } }
```

Remote `fetch` URLs can point to a single KCL file or an archive. Archive
roots are normalized before rendering. If a remote request fails with a
browser fetch error, the UI explains the likely CORS issue.

### Embedding in a chat

Load `https://viewer.zoo.dev/?embed=mcp` in an iframe. On its load event, transfer one
`MessagePort` to its window with `{type: 'zoo-viewer/connect'}` and the exact viewer
origin. The viewer acknowledges with `connected`. When the user chooses **Sign in
with Zoo**, the port emits `{type: 'authorize', url}`. Open the Zoo authorization
URL through the chat host. After browser approval the user copies a one-time code
into the viewer. The viewer exchanges it for its own modeling grant using PKCE
and keeps the access token in memory for that frame.

On `{type: 'ready'}`, send `{action: 'load', project, entrypoint}` through the
port. Keep project keys relative, including paths to imported modules. Omit the
load message to let the user choose a local file, folder, or ZIP in the viewer.

### Live Reload

Live reload is intentionally simple. For file and directory sources, the app
polls the browser file system every second, compares the latest modification
time, and reruns KCL when the source changes.

This gives Code CAD a responsive edit-render loop without requiring a
separate watcher server or build pipeline.

### AI CAD PostMessage API

The embedded `postMessage` loader is an ad-hoc API for AI CAD hosts. A host
page can post a project map into the iframe, and the viewer treats it like a
browser directory source.

This keeps AI-generated KCL easy to preview without coupling the AI tool to
Zoo Viewer internals.

## Technical Architecture

### Main Components

This application combines browser APIs, Zoo APIs, KCL execution, and DOM
safety in one small app.

- Zoo authentication: local development creates a `zoo.Client` with a
  [Zoo API token](https://docs.zoo.dev/docs/developer-tools); hosted usage
  uses OAuth with the viewer redirect URL and `modeling` scope.
- Zoo rendering: `ZooWebView` owns the live modeling session and exposes the
  RTC executor once the web view is ready.
- KCL execution: the app submits either a single
  [KCL](https://docs.zoo.dev/docs/kcl) string or a `Map<string, string>`
  project to `executor.submit`.
- Modeling commands: after execution, the app sends RTC `modeling_cmd_req`
  and `modeling_cmd_batch_req` messages for `zoom_to_fit`, camera changes,
  selection filters, point selection, xray/edge state, and `export3d`.
- Selection inspection: clicking a body, face, or edge opens a scene popover
  with its UUID and a usable KCL selector while keeping the selection response
  available for tooling.
- Executor results and artifact graphs are kept on `window.zooExecutorResult`
  for external debugging tools.
- Browser integration: File System Access APIs support one-second live reload
  polling and the optional `websocket.pipe` bridge; regular file inputs
  provide a fallback for unsupported browsers.
- Safety layer: the centralized DOMPurify `innerHTML` setter sanitizes markup
  assigned by the app while preserving the existing rendering approach.

Command shapes can be explored in the
[Zoo API reference](https://api.zoo.dev).

### Single-File Structure

Most of the application currently lives in `src/main.ts`. That is intentional
for this application.

The viewer has many tightly coupled runtime workflows, and keeping them
together makes the full source-to-render path easy to inspect without jumping
between abstractions. The file shows browser inputs, Zoo client setup,
web-view lifecycle, executor calls, modeling commands, UI state, and result
handling in one place.

A future production cleanup could split out stable seams such as source
loading, RTC commands, selection handling, and panels. This version favors
end-to-end readability and minimal indirection while the workflows are still
evolving.

### Initial Rendering

The [Zoo API](https://api.zoo.dev) is used for more than initial rendering:
it drives authentication, WebRTC session creation, KCL execution, scene
queries, camera control, selection, snapshots, and export downloads.

Initial rendering uses the Zoo API in two layers. First, the app creates an
authenticated Zoo client and gives it to `ZooWebView`, which establishes the
live modeling session and owns the rendering surface.

Second, once the web view reports `ready`, the app takes the RTC executor
exposed by the web view and submits the selected KCL source with the correct
entrypoint. The Zoo engine compiles and executes that source, streams
modeling responses back through the session, and produces the scene shown in
the embedded viewer.

### App Control Vs WebView Delegation

The split between fine control and delegated behavior is intentional.

The app keeps fine control over product-specific behavior: choosing where KCL
comes from, normalizing single-file versus project inputs, selecting the
active project entrypoint, storing executor results, exposing selected entity
UUIDs, deciding when to run `zoom_to_fit`, requesting snapshots, and issuing
export or selection commands.

`ZooWebView` handles the specialized lower-level work that should not be
reimplemented in the app: authenticated WebRTC setup, engine lifecycle,
rendering, video/canvas presentation, executor access, and transport of
modeling commands and responses.

That combination makes the application both flexible and robust. The app can
build custom workflows around files, directories, remote projects, AI input,
source previews, and exports, while still delegating the hard CAD
execution and real-time rendering path to Zoo's maintained web-view stack.

### Mobile Gestures

Mobile gesture support is deliberately ad-hoc. The app listens for browser
touch events, interprets one finger as rotate and two fingers as pan plus
pinch zoom, then sends the equivalent Zoo camera modeling commands over the
RTC channel.

This is not a full gesture framework; it works because Zoo's command path is
fast enough for these small camera updates to feel interactive. That
responsiveness lets the app add a thin mobile control shim without owning the
renderer or rewriting the web-view input system.

### Architecture Diagrams

The sequence diagram shows the main message exchange between the user, app,
Zoo client, web-view, executor, and modeling engine. The runtime flow diagram
follows the actual source-to-render path in `src/main.ts`.

#### Message Flow Diagram

```mermaid
sequenceDiagram
  participant Human as Human / AI host
  participant App as Zoo Viewer app
  participant Client as Zoo client
  participant View as ZooWebView
  participant Exec as RTC executor
  participant Engine as Zoo modeling engine

  Human->>App: Pick source or post project map
  App->>App: loadPickedSource / associateSource
  App->>Client: Configure API token or OAuth token
  App->>View: startConnection mounts/starts web view
  View-->>App: ready event
  App->>Exec: Capture rtc.executor
  App->>Exec: executor.submit(input, mainKclPathName)
  Exec->>Engine: Execute KCL project
  Engine-->>Exec: Scene commands and executor result
  Exec-->>App: Artifact graph, values, errors
  App->>Exec: RTC commands for zoom, selection, snapshots, export
  Exec-->>App: Modeling responses and exported files
  App-->>Human: Rendered scene, diagnostics, selected UUIDs
```

#### Runtime Flow Diagram

```mermaid
flowchart TD
  Pick[User picks file, directory, clipboard, AI input, or remote URL]
  Post[AI host posts project map]
  Parse[embeddedProjectFromMessageData]
  Load[loadPickedSource]
  Assoc[associateSource]
  Start[startConnection clicks web-view start]
  Ready[handleReady stores rtc.executor]
  Scan[executeScannedSource scans source]
  Submit[executeInput calls executor.submit]
  Zoo[Zoo engine executes KCL]
  Result[Executor result and artifact graph]
  Commands[RTC modeling commands]
  UI[Rendered scene, panels, errors, selections]
  Poll[schedulePoll checks modified time every second]

  Pick --> Load
  Post --> Parse --> Load
  Load --> Assoc
  Assoc -->|no executor yet| Start
  Start --> Ready
  Assoc -->|executor already ready| Scan
  Ready -->|source executes immediately| Scan
  Scan --> Submit --> Zoo --> Result --> UI
  Result --> Commands --> UI
  Ready --> Poll
  UI --> Poll
  Poll -->|source changed| Scan
```

## App Workflows

### Loading And Editing

- Load and render: choose a file, project directory, ZIP archive, clipboard, remote source,
  embedded project, or AI input, then the app connects to the
  [KittyCAD Engine API](https://docs.zoo.dev/docs/developer-tools/api/modeling) and renders the result.
- Live reload: edit a file or directory project locally; the viewer polls
  once per second and rerenders when the source changes.
- AI CAD embedding: post a project map into the viewer to render generated
  projects through a tiny integration API.
- Directory projects: switch the active KCL file from the project selector;
  the app reruns the directory source with that entrypoint.

### Inspection And Debugging

- Parameters and results: after execution, open `Parameters` to adjust
  supported top-level values and `Results` to inspect returned values and
  structures.
- UUID inspection: click bodies, faces, or edges to show their UUID and KCL
  selector; click the UUID to copy it.
- Websocket bridge: directory projects may include `websocket.pipe`; when
  present, the app polls it, sends its contents over RTC, and writes
  responses back. If `errors.log` exists, bridge and execution errors are
  appended there.

### Viewing And Exporting

- Export: use `Export` to download STEP, STL, OBJ, PLY, GLB, glTF, or FBX
  from the current scene through Zoo modeling export commands.
- Scene controls: toggle edge visibility, xray mode and opacity, and
  photo/no-UI mode.
- Views: open the `Views` pane to choose Top, Front, Left, Right, Back, or
  Bottom orientation. KCL `view::named(...)` declarations from the latest
  execution populate the Named Views section and apply their camera and object
  visibility when selected.
- Mobile gestures: one-finger touch rotates; two-finger touch pans and
  pinch-zooms. This is an app-side shim that translates touches into Zoo
  camera commands, and it depends on the low latency of Zoo's RTC API to feel
  responsive.

## Security Mitigation

The DOM XSS mitigation in `SPECIFICATION.txt` is intentionally narrow.
`dompurify` is installed as a runtime dependency, and `src/main.ts` installs
a single centralized `innerHTML` setter hook before app rendering so assigned
markup is sanitized before insertion.

The broader DOM-building approach remains unchanged. When changing rendering
or sanitizer behavior, preserve existing UI behavior, keep the hook
browser-only, and rerun `npm test` and `npm run build`.
