# opennuts-app -- the OpenNuts IDE

A custom Eclipse Theia application that pairs the OpenNuts language with
the `opennuts-gmk` Geometric Modeling Kernel compiled to WebAssembly.
The IDE provides:

  - **OpenNuts editor**: Monaco editor with full syntax highlighting
    (keywords, primitives, operators, units, comments, strings, numbers)
    and live diagnostics powered by the kernel's parser.
  - **OpenNuts 3D Viewer**: a WebGL2 widget that tessellates every body
    declared in the active file and renders it with a basic headlight
    shader. The orbit camera is mouse-driven; the default mapping
    (MMB orbit, RMB pan, wheel zoom, with Ctrl / Shift modifiers for
    everything else) is configurable via the
    `opennuts.viewer.controls.preset` / `…bindings` settings -- see
    [UX](#ux) below for the full table and the supported presets.
  - **GmkService**: a frontend singleton wrapping the kernel's
    JSON-RPC API (parse, eval, tessellate, primitive constructors,
    validation, bbox).
  - **Theia Coder** (`@theia/ai-ide`): the upstream Theia AI chat panel
    and the `@Coder` autonomous coding agent, with OpenAI and Anthropic
    LLM providers bundled. See [Theia Coder + AI chat](#theia-coder--ai-chat)
    below for setup.
  - The kernel runs entirely in the browser as a WebAssembly module --
    no separate language server process is required.

The IDE is built against **Theia's browser-only target** (Theia 1.46+):
there is no Node backend at runtime. The Theia build emits a fully
static `lib/frontend/` directory that can be served by any HTTP server
(in dev: `theia start` spins up `http-server`; in prod: a plain
S3 + CloudFront pointer).

## Where files come from

The IDE deliberately treats authentication as an "additional storage
mount", not a gate. Anyone can use the IDE; signing in just adds new
folders to browse.

| Storage source                       | Requires sign-in | URI scheme           | Notes                                                                |
| ------------------------------------ | ---------------- | -------------------- | -------------------------------------------------------------------- |
| OPFS (Origin Private File System)    | no               | `file://`            | Theia's built-in browser-only filesystem (default scratch workspace) |
| Local disk via File System Access API| no               | `opennuts-local:/…`  | Open via "OpenNuts: Open Local Folder…"                              |
| opennuts-server cloud folders        | yes (Auth0)      | `opennuts-cloud:/…`  | Open via "OpenNuts: Open Cloud Folder…"                              |

You can mount any combination simultaneously; each appears in its
own section of the OpenNuts Explorer.

## OpenNuts Explorer (forked file navigator)

The default Theia `@theia/navigator` shows every workspace root as
a flat list. OpenNuts replaces that widget with a three-section
explorer so users always see *where their files live*, not just
*what's open*:

```
▾ BROWSER STORAGE           (always available; OPFS-backed)
  └── Browser Files (OPFS)  file:///  ← always present, lists every OPFS file

▾ LOCAL FOLDERS             (always available; needs no sign-in)
  ├── MyDesignProject       opennuts-local://<uuid>/  ← user-chosen folder
  └── + Open a folder from your computer…  (clickable; runs the FSA picker)

▾ CLOUD STORAGE             (sign in to reveal)
  ├── (anonymous) Sign in to access cloud storage
  ├── (signed in) my-folder    opennuts-cloud://<projectId>/
  └── + New cloud folder…
```

The widget is wired in via `OpenNuts-frontend-module`'s `rebind` of
the upstream `FileNavigatorWidget`, so the `files` view id, the
existing "Explorer" tab, command palette integration, and layout
migrations all continue to work unchanged -- the only difference
is that what Theia constructs for that view id is our subclass.

The model rebuilds the tree in response to:

 - `WorkspaceService.onWorkspaceChanged` (file:// roots opened/closed)
 - `LocalFileSystemProvider.onDidChangeMounts` (Open/Forget Local Folder)
 - `AuthService.onDidChangeState` (sign-in/out toggles cloud visibility
   and triggers a fresh project list fetch)
 - `opennuts.cloud.refreshProjects` command (manual reload)

### Cross-domain drag-and-drop

Because every section is rendered with the upstream
`FileNavigatorWidget` row layout (only the section headers and
placeholder rows are custom), the standard Theia drag handlers fire
for every file/folder node. Cross-scheme moves are handled by
`FileService.move`, which falls back to *copy-then-delete-source*
when source and target providers differ -- so dragging a file from
`file:///` into `opennuts-cloud:/…/` works the same way it would in
VS Code's multi-root explorer:

| direction                         | mechanism                                      |
|-----------------------------------|------------------------------------------------|
| within a section                  | provider's native `rename`                     |
| between two `file://` roots       | OPFS `rename`                                  |
| between two `opennuts-local://`s  | FSA copy-then-delete                           |
| between sections (any combo)      | `FileService.doMoveCopy` cross-provider copy   |
| dragging out of `opennuts-cloud://` | `S3 CopyObject` (server-side) + `DeleteObject` |

Right-click context menus on file/folder rows come for free from
the inherited widget (Open, Rename, Copy/Paste/Cut, Delete, Reveal,
etc.). Synthetic section/placeholder rows intentionally suppress
the context menu.

## Layout

```
opennuts-app/
├── OpenNuts/                              # the OpenNuts Theia extension
│   ├── package.json                       # @auth0/auth0-spa-js + Theia deps
│   ├── scripts/copy-wasm.js               # stages WASM from ../../opennuts-gmk/build-wasm/bin
│   ├── scripts/copy-styles.js             # copies CSS assets to lib/
│   ├── scripts/gen-icons.js               # rasterises PWA icons + favicon.ico from icon{,-maskable}.svg
│   ├── static/auth-config.json            # runtime Auth0 + Lambda config (swappable per deploy)
│   ├── static/index.html                  # entry-point template (overrides Theia's generated one)
│   ├── static/manifest.webmanifest        # PWA manifest (name, icons, theme, start_url, ...)
│   ├── static/sw.js                       # service worker (satisfies PWA install criteria)
│   ├── static/icon.svg                    # brand mark, transparent (rel="icon" + "any" PNGs)
│   ├── static/icon-maskable.svg           # brand mark, cyan-filled (maskable PNGs + iOS)
│   ├── static/icon-{192,512}.png          # PWA "any" icons (regenerated by gen-icons.js)
│   ├── static/icon-maskable-{192,512}.png # PWA "maskable" icons (regenerated by gen-icons.js)
│   ├── static/apple-touch-icon.png        # 180x180 iOS home-screen icon (regenerated by gen-icons.js)
│   ├── static/favicon.ico                 # multi-resolution browser tab icon (regenerated by gen-icons.js)
│   ├── src/
│   │   ├── common/gmk-protocol.ts         # shared kernel types
│   │   └── browser/
│   │       ├── OpenNuts-frontend-module.ts   # inversify bindings (top-level wiring)
│   │       ├── OpenNuts-contribution.ts      # hello-world stub
│   │       ├── auth/
│   │       │   ├── auth-config.ts            # runtime config loader
│   │       │   ├── auth-service.ts           # @auth0/auth0-spa-js wrapper
│   │       │   └── auth-status-bar-contribution.ts   # "$(account) name" status item
│   │       ├── local/
│   │       │   ├── local-fs-provider.ts      # FileSystemProvider over FSA API
│   │       │   ├── local-fs-store.ts         # IndexedDB persistence of directory handles
│   │       │   └── local-fs-contribution.ts  # "Open Local Folder…" command
│   │       ├── cloud/
│   │       │   ├── cloud-api-client.ts       # typed wrapper around opennuts-server REST
│   │       │   ├── cloud-fs-provider.ts      # FileSystemProvider over presigned S3 URLs
│   │       │   └── cloud-fs-contribution.ts  # "Open Cloud Project…" command
│   │       ├── explorer/                     # fork of @theia/navigator
│   │       │   ├── explorer-nodes.ts             # ExplorerRoot/Section/Placeholder node types
│   │       │   ├── opennuts-explorer-tree.ts     # extends FileNavigatorTree
│   │       │   ├── opennuts-explorer-model.ts    # synthesizes the 3-section root
│   │       │   ├── opennuts-explorer-widget.ts   # section header + placeholder rendering
│   │       │   ├── opennuts-explorer-container.ts# inversify child container factory
│   │       │   └── opennuts-explorer-contribution.ts # "Refresh Cloud Projects" command
│   │       ├── ai/                            # browser-side LanguageModel for Theia Coder
│   │       │   ├── cloud-llm-config.ts            # model catalog + preference schema
│   │       │   ├── cloud-streaming-iterator.ts    # OpenAI SDK events -> Theia stream parts
│   │       │   ├── cloud-openai-language-model.ts # LanguageModel via opennuts-server AI proxy
│   │       │   └── cloud-llm-contribution.ts      # registers models, tracks auth state
│   │       ├── kernel/
│   │       │   ├── wasm-loader.ts            # <script>-injects gmk_wasm.js
│   │       │   └── gmk-service.ts            # typed JSON-RPC client
│   │       ├── language/
│   │       │   └── opennuts-language-contribution.ts
│   │       ├── viewer/
│   │       │   ├── webgl-renderer.ts         # zero-dep WebGL2 renderer
│   │       │   ├── opennuts-viewer-widget.tsx
│   │       │   └── opennuts-viewer-contribution.ts
│   │       └── style/opennuts.css
│   └── wasm/                              # staged kernel artifacts (gitignored)
├── browser-app/                           # Theia browser-only entry-point
│   ├── package.json                       # "theia.target": "browser-only"
│   └── webpack.config.js                  # frontend-only; copies wasm/ + static/ at build
└── electron-app/                          # kept for reference; not actively maintained
```

## Theia Coder + AI chat

The browser bundle ships the upstream Theia AI stack so users get a
chat panel and the **Theia Coder** autonomous coding agent inside the
OpenNuts IDE. Because OpenNuts deploys as a static `browser-only`
bundle (no Theia Node backend), the upstream provider packages
(`@theia/ai-openai`, `@theia/ai-anthropic`, …) which keep their
`LanguageModel` implementations on the *backend* side are unusable.
Instead the OpenNuts extension ships its own browser-side
`LanguageModel` that routes through a streaming Lambda proxy in
`opennuts-server`. The OpenAI API key stays server-side; the user's
Auth0 access token is the only credential ever in the browser.

```
                  ┌──────────────────────────┐
                  │  OpenNuts/.../ai/        │
                  │  CloudLlmContribution    │   registers via
                  │   └─ CloudOpenAi-        │   LanguageModelRegistry
                  │      LanguageModel       │   for @theia/ai-ide
                  └────────────┬─────────────┘
                               │
                               │ openai-SDK fetch override:
                               │   set Authorization: Bearer <Auth0 JWT>
                               ▼
                  POST /v1/chat/completions
                  Lambda Function URL
                  (opennuts-server AiProxyFunction,
                   InvokeMode: RESPONSE_STREAM)
                               │
                               │ swap bearer for OPENAI_API_KEY
                               ▼
                       OpenAI HTTPS API
                               │
                               │ Server-Sent Events
                               ▼
                  AiProxyFunction pipes SSE bytes
                  straight back to the browser
                  (no buffering, no transform)
```

### Packages pulled in

| package                | role                                                        |
| ---------------------- | ----------------------------------------------------------- |
| `@theia/ai-ide`        | Bundles Coder, Orchestrator, Universal, Command, Architect  |

The `@theia/ai-ide` dependency transitively enables `@theia/ai-chat`,
`@theia/ai-chat-ui`, `@theia/ai-core`, `@theia/ai-mcp`, and
`@theia/ai-terminal`. None of the upstream `@theia/ai-<provider>`
packages are listed — the cloud LLM provider lives entirely inside
`OpenNuts/src/browser/ai/` and registers via the standard
`LanguageModelRegistry`.

The `OpenNuts` extension carries one extra direct dep, `openai` (the
official Node/Browser SDK), which is bundled into the browser
frontend (`dangerouslyAllowBrowser: true`) and pointed at our proxy.
The SDK gives us correct chat-completion message accumulation and
tool-call routing for free — Theia Coder uses `runTools` heavily.

### First-run setup

  1. **Deploy `opennuts-server` with an OpenAI key.** See
     `../opennuts-server/README.md`. The relevant deploy flag is:

     ```bash
     sam build && sam deploy \
       --parameter-overrides OpenAiApiKey=sk-proj-...
     ```

     SAM CLI emits two URLs: `ApiUrl` (the main API) and
     `AiProxyUrl` (the new streaming AI proxy).

  2. **Wire them into the IDE.** Paste both URLs into
     `OpenNuts/static/auth-config.json`:

     ```json
     {
       "auth0Domain":      "dev-xxxx.us.auth0.com",
       "auth0ClientId":    "...",
       "auth0Audience":    "https://api.opennuts.com",
       "apiBaseUrl":       "https://<api-url>.lambda-url.us-west-2.on.aws",
       "aiProxyBaseUrl":   "https://<proxy-url>.lambda-url.us-west-2.on.aws"
     }
     ```

     This file is copied verbatim into `browser-app/lib/frontend/`
     by the webpack `CopyPlugin` step. Operators can swap it on the
     deployed S3 bucket per-environment without rebuilding the JS.

  3. **Sign in to the IDE.** Click the account widget in the status
     bar and complete the Auth0 redirect. The cloud LLM models
     start as `unavailable` ("Sign in to OpenNuts to use AI chat")
     and switch to `ready` the moment `AuthService.state` becomes
     `authenticated`.

  4. **Use Coder.** Open the AI Chat view in the left side bar.
     The model selector lists `openai/<model>` for every entry in
     the `ai-features.openNuts.models` preference (defaults:
     `gpt-4o`, `gpt-4o-mini`, `gpt-4.1`, `gpt-4.1-mini`, `o3-mini`).
     Type `@Coder <your request>` to engage the autonomous coding
     agent.

  5. **Optional — pin Coder to a particular model.** Open the
     command palette → **AI: Open AI Configuration View** → Agents
     tab → Coder → set its `chat` purpose to your preferred model.
     The Configuration view is also where you customise prompts.

The OpenAI API key is **never** stored in the browser. Browser-side
preferences from the upstream `@theia/ai-openai` package
(`ai-features.openAiOfficial.openAiApiKey`, etc.) are not registered
in this build, and even if they were they'd be ignored — our
`CloudOpenAiLanguageModel` deliberately ignores anything labelled
`apiKey` and uses the Auth0 token instead.

### What Coder can and cannot do in `browser-only`

The OpenNuts IDE deploys with `theia.target: "browser-only"`, i.e.
there is no Node backend. Coder's autonomous-mode features that
*need* a backend therefore degrade gracefully:

  - **Shell Execution chip** — no `shellExecute` tool; Coder skips it.
  - **AppTester chip** — needs `puppeteer-core`; not available.
  - **`runLaunchConfiguration` tools** — no `@theia/debug` backend.
  - **MCP `stdio` servers** — only `http` / `sse` MCP servers can be
    contacted from the browser.

All other Coder features (workspace browsing via `FileService`,
changeset diff review, `changeSet_writeChangeToFile` /
`changeSet_replaceContentInFile`, context variables, prompt editing,
tool-call streaming) work unchanged.

### Adding more models, swapping providers

Models are driven by the `ai-features.openNuts.models` preference
(see `OpenNuts/src/browser/ai/cloud-llm-config.ts`). Add any model
your OpenAI account has access to without rebuilding — the proxy
is a transparent passthrough.

To add Anthropic / Google / Ollama later: add a parallel endpoint
to `opennuts-server/ai-proxy/handler.ts` (e.g.
`POST /v1/messages` for Anthropic), then add a second
`LanguageModel` class in `OpenNuts/src/browser/ai/` that converts
Theia messages into the new provider's shape and posts to that
endpoint. The `CloudLlmContribution` registers both classes and
`@theia/ai-ide`'s agents see all of them in one list.

## Auth0 + cloud configuration

Runtime configuration lives in
`OpenNuts/static/auth-config.json`. It is copied into
`browser-app/lib/frontend/auth-config.json` at build time and fetched
by `AuthService` on app startup. Operators can override per-environment
values by replacing the file on the deployed bucket -- no rebuild.

```json
{
  "auth0Domain":   "dev-xxxx.us.auth0.com",
  "auth0ClientId": "your-spa-client-id",
  "auth0Audience": "https://api.opennuts.com",
  "apiBaseUrl":    "https://<your-fn-url>.lambda-url.<region>.on.aws"
}
```

Auth0 setup in the tenant dashboard:

  1. Create a **Single Page Application** (Applications → Applications
     → Create). Note the `Client ID`.
  2. In the SPA settings, set:
     - **Allowed Callback URLs**: `http://localhost:3000, https://<your-cloudfront-domain>`
     - **Allowed Logout URLs**:   same as above
     - **Allowed Web Origins**:   same as above
     - **Application Type**:      Single Page Application
     - **Token Endpoint Authentication Method**: None
  3. Create an **API** (Applications → APIs → Create) with `Identifier`
     equal to the `auth0Audience` you used above.
  4. Open the API → Machine to Machine Applications, find the SPA, and
     toggle it Authorized (User-delegated access).

## Progressive Web App (installable IDE)

The browser bundle is a fully installable PWA. When served over HTTPS
(or from `localhost`) Chrome / Edge / Safari / iOS Safari all surface
an "Install OpenNuts" affordance after a few seconds of engagement;
once installed it launches as a standalone window without browser
chrome, gets its own taskbar / dock entry, and -- on Chrome OS,
Windows, macOS Sequoia and Android -- shows up in the OS app
launcher / share sheet / "Open with" menus.

What lives where:

| File                                  | Role                                                            |
| ------------------------------------- | --------------------------------------------------------------- |
| `OpenNuts/static/manifest.webmanifest`| name / icons / theme / display / start_url / scope              |
| `OpenNuts/static/sw.js`               | service worker -- pass-through `fetch` to satisfy install gate  |
| `OpenNuts/static/index.html`          | replaces Theia's generated template; links manifest, registers SW |
| `OpenNuts/static/icon.svg`            | vector source for "any" purpose icons + SVG favicon             |
| `OpenNuts/static/icon-maskable.svg`   | vector source for "maskable" icons + Apple touch icon           |
| `OpenNuts/static/icon-*.png`          | rasterised at build time by `scripts/gen-icons.js`              |
| `OpenNuts/static/favicon.ico`         | multi-resolution ICO (16/32/48) for legacy browsers             |

Build-time wiring:

  1. `npm run prebuild` (in `OpenNuts/`) re-runs `gen-icons.js`, which
     uses `sharp` (libvips + librsvg) to rasterise both SVGs into the
     PNG sizes Chrome and iOS look for and packs the favicon ICO. The
     PNGs are intentionally committed so a clean checkout doesn't need
     `sharp` to render the icon set.
  2. Theia's `FrontendGenerator` writes its stock `index.html` into
     `browser-app/src-gen/frontend/` and copies it to
     `browser-app/lib/frontend/`.
  3. The `CopyWebpackPlugin` pattern in `browser-app/webpack.config.js`
     (`force: true`) then stomps that file with the PWA-shaped
     `OpenNuts/static/index.html`, and copies every other static
     asset (manifest, SW, icons, `auth-config.json`) into
     `lib/frontend/` alongside the bundle.

The single source of truth for the brand mark is
`opennuts-web/src/components/Logo.jsx`. The two SVGs here are
hand-derived from that same `<path d="…"/>` so the IDE, the marketing
site, and the Auth0 login screen always look like the same product.

To regenerate icons after editing the SVG sources:

```bash
cd OpenNuts && npm run gen-icons
```

To re-verify the install flow against a built bundle:

  1. `npm run build:browser && npm run start:browser`
  2. Open `http://localhost:3000` in Chrome, open DevTools → Application
     → Manifest (no warnings) and → Service Workers (`./sw.js` is
     activated).
  3. After ~30 s of interaction an "Install OpenNuts" button appears
     in the omnibox.

## Prerequisites

  1. Node.js 20+ and npm.
  2. The kernel WASM must be built first (see `../opennuts-gmk/README.md`):

     ```bash
     source ~/emsdk/emsdk_env.sh
     emcmake cmake -S ../opennuts-gmk -B ../opennuts-gmk/build-wasm
     cmake --build ../opennuts-gmk/build-wasm
     ```

  3. (For the cloud-mount feature) Deploy `opennuts-server`:

     ```bash
     cd ../opennuts-server
     sam build && sam deploy --guided
     ```

     Then paste the resulting Function URL + your Auth0 ids into
     `OpenNuts/static/auth-config.json`.

## Build & run

```bash
npm install                     # installs all workspaces and rebuilds OpenNuts
npm run build:browser           # also runs OpenNuts's prebuild -> stage-wasm
npm run start:browser           # http-server on http://localhost:3000
```

## Hacking on the extension

```bash
npm run watch:browser           # watch the extension + the bundle
```

In another terminal start the server:

```bash
cd browser-app && npm start
```

Whenever you rebuild the C++ kernel, re-run the extension's stage step
to refresh the WASM:

```bash
cd OpenNuts && npm run stage-wasm
```

## Deploying the static bundle

`browser-app/lib/frontend/` is a complete static site. To deploy:

```bash
aws s3 sync browser-app/lib/frontend/ s3://<your-bucket>/ --delete
aws cloudfront create-invalidation --distribution-id <id> --paths '/*'
```

Whatever domain CloudFront serves at must be added to Auth0's
`Allowed Callback URLs` / `Allowed Web Origins` / `Allowed Logout URLs`.

## How it fits together

```
.opennuts file (Monaco model)
    │  onDidChangeContent
    ▼
OpenNutsLanguageContribution  ───► GmkService.parse(source)
    │                                     │
    │   diagnostics                       │  JSON-RPC over WASM
    ▼                                     ▼
monaco.setModelMarkers          window.createGmkModule
                                          │
                                          └──► gmk_session_dispatch (C)

OpenNutsViewerWidget
    │  onActiveEditorChanged + debounced onDidChangeContent
    ▼
GmkService.evalAndTessellate(source)
    │
    ▼
WebGLViewer.setMeshes([{name, mesh}, ...])
    │
    ▼
WebGL2 (Phong + orbit camera)


Cloud file open path:
  Open Cloud Project…
    │
    ▼
  AuthService.getAccessToken() ──► Authorization: Bearer <JWT>
    │
    ▼
  CloudApiClient.listProjects()  ──► opennuts-server /projects
    │
    ▼
  WorkspaceService.addRoot('opennuts-cloud:/<projectId>/')
    │
    ▼
  CloudFileSystemProvider.readdir / readFile / writeFile
    │           (calls /files, /files/presign-download, /files/presign-upload)
    │
    └──► S3 (presigned URLs; bytes never flow through Lambda)
```

## UX

UX goal is for the default behavior to be as common to as many users as possible. By mapping navigation tools to multiple mouse buttons and modifiers, we're able to effectively simultaneously match the UX of a wide variety of CAD program (pretty much everything except Autodesk products).




OpenNuts Default Behavior:

| Modifier | LMB | MMB | RMB | Wheel |
|---|---|---|---|---|
| none | Select | Orbit | Pan | Zoom |
| Ctrl |  | Pan | Zoom | Zoom |
| Shift |  | Pan | Orbit |  |
| Alt |  |  |  |  |
| Ctrl + Shift |  |  |  | Layer Swap |
| Alt + Shift |  |  |  |  |
| Alt + Ctrl |  |  |  |  |
| Alt + Ctrl + Shift |  |  |  |  |

Altium Designer (2D PCB):

| Modifier | LMB | MMB | RMB | Wheel |
|---|---|---|---|---|
| none |  |  | ✅ Pan | Pan (vertical) |
| Ctrl |  |  | ✅ Zoom | ✅ Zoom |
| Shift |  |  |  | Pan (horizontal) |
| Alt |  |  |  |  |
| Ctrl + Shift |  |  |  | ✅ Layer Swap |
| Alt + Shift |  |  |  |  |
| Alt + Ctrl |  |  |  |  |
| Alt + Ctrl + Shift |  |  |  |  |

Altium Designer (3D view):

| Modifier | LMB | MMB | RMB | Wheel |
|---|---|---|---|---|
| none |  | Zoom | ✅ Pan |  |
| Ctrl |  |  | ✅ Zoom | ✅ Zoom |
| Shift |  |  | ✅ Orbit |  |
| Alt |  |  |  |  |
| Ctrl + Shift |  |  |  | ✅ Layer Swap |
| Alt + Shift |  |  |  |  |
| Alt + Ctrl |  |  |  |  |
| Alt + Ctrl + Shift |  |  |  |  |

SolidWorks (default):

| Modifier | LMB | MMB | RMB | Wheel |
|---|---|---|---|---|
| none |  | ✅ Orbit |  | ✅ Zoom |
| Ctrl |  | ✅ Pan |  |  |
| Shift |  |  |  |  |
| Alt |  |  |  |  |
| Ctrl + Shift |  |  |  |  |
| Alt + Shift |  |  |  |  |
| Alt + Ctrl |  |  |  |  |
| Alt + Ctrl + Shift |  |  |  |  |

Pattern A (MMB-orbit):

| Modifier | LMB | MMB | RMB | Wheel |
|---|---|---|---|---|
| none |  | ✅ Orbit |  | ✅ Zoom |
| Ctrl |  | Dolly |  |  |
| Shift |  | ✅ Pan |  |  |
| Alt |  |  |  |  |
| Ctrl + Shift |  |  |  |  |
| Alt + Shift |  |  |  |  |
| Alt + Ctrl |  |  |  |  |
| Alt + Ctrl + Shift |  |  |  |  |

Pattern B (Autodesk-style; MMB-pan):

| Modifier | LMB | MMB | RMB | Wheel |
|---|---|---|---|---|
| none |  | Pan |  | ✅ Zoom |
| Ctrl |  |  |  |  |
| Shift |  | Orbit |  |  |
| Alt |  |  |  |  |
| Ctrl + Shift |  |  |  |  |
| Alt + Shift |  |  |  |  |
| Alt + Ctrl |  |  |  |  |
| Alt + Ctrl + Shift |  |  |  |  |

### Settings

Two preferences drive the 3D viewer's mouse + modifier dispatch:

| Setting                                 | Type          | Default              |
| --------------------------------------- | ------------- | -------------------- |
| `opennuts.viewer.controls.preset`       | enum string   | `opennuts-default`   |
| `opennuts.viewer.controls.bindings`     | string map    | `{}`                 |

`preset` selects one of the tables above:

| value               | matches table                |
| ------------------- | ---------------------------- |
| `opennuts-default`  | OpenNuts Default Behavior    |
| `altium-2d`         | Altium Designer (2D PCB)     |
| `altium-3d`         | Altium Designer (3D view)    |
| `solidworks`        | SolidWorks (default)         |
| `pattern-a`         | Pattern A (MMB-orbit)        |
| `pattern-b`         | Pattern B (Autodesk-style)   |
| `custom`            | ignore presets; use `bindings` alone |

`bindings` is a flat map that overrides individual cells of the
preset (or, with `preset = "custom"`, *is* the full table). Keys are
`[alt+][ctrl+][shift+](lmb|mmb|rmb|wheel)` -- modifiers always in
that order, all lowercase. Values are `orbit`, `pan`, `zoom`,
`select`, or `none`. Example: swap RMB and MMB while keeping the
OpenNuts preset otherwise intact:

```jsonc
{
    "opennuts.viewer.controls.preset": "opennuts-default",
    "opennuts.viewer.controls.bindings": {
        "mmb":      "pan",
        "rmb":      "orbit",
        "ctrl+mmb": "zoom",
        "ctrl+rmb": "pan"
    }
}
```

Notes / caveats for the 3D viewer specifically:

  - `select` on LMB is the OpenNuts default. A bare-LMB click
    selects the **object** under the cursor; `Alt`+LMB selects the
    **face** under the cursor instead. `Ctrl`+LMB toggles the
    clicked entity into / out of the current selection. `Shift`+LMB
    adds. A bare-LMB click on empty space clears the selection.
    Selections are visualised by a colour tint over the geometry
    plus a 1-pixel outline around the silhouette (the outline shows
    through occluding geometry; the tint does not).
  - An LMB *drag* with `select` bound is a no-op -- the drag never
    promotes to orbit/pan/zoom. Only releases within a few pixels
    of the press are treated as clicks.
  - Bindings that are meaningless in 3D fall through to `none`:
    the Altium 2D preset's wheel-pan and the Ctrl+Shift+Wheel
    layer-swap have no in-plane / no layer axis to map to.
  - `orbit`, `pan`, and `select` on `wheel` are accepted by the
    schema but dispatched as no-ops (the wheel only carries scalar
    magnitude; we can't infer a direction or a pick from it).

## Backlog

  - Per-key delete + rename on the cloud provider (needs a new server
    endpoint).
  - LabelProvider for `opennuts-cloud://` so the workspace navigator
    shows project names instead of UUIDs.
  - Public read-only `opennuts-public://` provider for shared OpenNuts
    content (no auth, hits a public S3 bucket directly).
  - Re-acquire-permission UX for `opennuts-local://` mounts after a
    browser session ends (currently the user just re-picks the folder).
