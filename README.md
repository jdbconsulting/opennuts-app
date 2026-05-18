# opennuts-app -- the OpenNuts IDE

A custom Eclipse Theia application that pairs the OpenNuts language with
the `opennuts-core` Geometric Modeling Kernel compiled to WebAssembly.
The IDE provides:

  - **OpenNuts editor**: Monaco editor with full syntax highlighting
    (keywords, primitives, operators, units, comments, strings, numbers)
    and live diagnostics powered by the kernel's parser.
  - **OpenNuts 3D Viewer**: a WebGL2 widget that tessellates every body
    declared in the active file and renders it with Phong + hemispheric
    ambient shading. The orbit camera is mouse-driven: left-drag to
    rotate, shift-/middle-drag to pan, wheel to zoom.
  - **GmkService**: a frontend singleton wrapping the kernel's
    JSON-RPC API (parse, eval, tessellate, primitive constructors,
    validation, bbox).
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
│   ├── scripts/copy-wasm.js               # stages WASM from ../../opennuts-core/build-wasm/bin
│   ├── scripts/copy-styles.js             # copies CSS assets to lib/
│   ├── static/auth-config.json            # runtime Auth0 + Lambda config (swappable per deploy)
│   ├── static/favicon.ico                 # browser tab icon (served at /favicon.ico)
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

## Prerequisites

  1. Node.js 20+ and npm.
  2. The kernel WASM must be built first (see `../opennuts-core/README.md`):

     ```bash
     source ~/emsdk/emsdk_env.sh
     emcmake cmake -S ../opennuts-core -B ../opennuts-core/build-wasm
     cmake --build ../opennuts-core/build-wasm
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

## Backlog

  - Per-key delete + rename on the cloud provider (needs a new server
    endpoint).
  - LabelProvider for `opennuts-cloud://` so the workspace navigator
    shows project names instead of UUIDs.
  - Public read-only `opennuts-public://` provider for shared OpenNuts
    content (no auth, hits a public S3 bucket directly).
  - Re-acquire-permission UX for `opennuts-local://` mounts after a
    browser session ends (currently the user just re-picks the folder).
