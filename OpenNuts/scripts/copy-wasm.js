// copy-wasm.js -- ensures the most recent WASM builds of every kernel /
// language server we ship are staged inside the OpenNuts extension before
// tsc runs. The Theia webpack configuration in browser-app/electron-app
// then picks up the staged artifacts and emits them next to the frontend
// bundle.
//
// Usage:
//   node scripts/copy-wasm.js            # one-shot stage
//   node scripts/copy-wasm.js --watch    # initial stage, then re-stage on
//                                          every change to a sibling
//                                          ``build-wasm/bin`` directory.
//                                          The webpack ``CopyPlugin`` in
//                                          --watch mode then re-emits the
//                                          file next to the frontend
//                                          bundle automatically.
//
// Currently we stage two WASM bundles:
//
//   - opennuts-gmk       ``gmk_wasm.{js,wasm}``       (geometric modeling kernel)
//   - opennuts-schemlang ``schemlang_wasm.{js,wasm}`` (schematic DSL parser / LSP)
//
// Each bundle lives in a sibling workspace's ``build-wasm/bin`` directory.
// The script never fails if the artifacts are missing -- a friendly
// message is printed instead -- because the extension also has to compile
// in CI environments where the WASM hasn't been (re)built yet.

const fs   = require('fs');
const path = require('path');

const extRoot    = path.resolve(__dirname, '..');
const wasmOutDir = path.join(extRoot, 'wasm');
// extRoot = opennuts/opennuts-app/OpenNuts
// .. = opennuts/opennuts-app
// ../.. = opennuts (the umbrella superproject root)
const repoRoot   = path.resolve(extRoot, '..', '..');
const WATCH      = process.argv.includes('--watch');

if (!fs.existsSync(wasmOutDir)) fs.mkdirSync(wasmOutDir, { recursive: true });

/** @type {Array<{ label: string; buildDir: string; files: string[] }>} */
const bundles = [
    {
        label:    'opennuts-gmk',
        buildDir: path.join(repoRoot, 'opennuts-gmk', 'build-wasm', 'bin'),
        files:    ['gmk_wasm.js', 'gmk_wasm.wasm'],
    },
    {
        label:    'opennuts-schemlang',
        buildDir: path.join(repoRoot, 'opennuts-schemlang', 'build-wasm', 'bin'),
        files:    ['schemlang_wasm.js', 'schemlang_wasm.wasm'],
    },
];

/** Copy one bundle file if the source exists and has changed.
 *  Returns 'copied', 'unchanged', or 'missing'. */
function stageFile(bundle, file) {
    const src = path.join(bundle.buildDir, file);
    const dst = path.join(wasmOutDir, file);
    if (!fs.existsSync(src)) return 'missing';
    try {
        const ss = fs.statSync(src);
        const ds = fs.existsSync(dst) ? fs.statSync(dst) : null;
        if (ds && ds.size === ss.size && ds.mtimeMs >= ss.mtimeMs) {
            return 'unchanged';
        }
    } catch { /* fall through and copy */ }
    fs.copyFileSync(src, dst);
    // Pin mtime to the source so subsequent "unchanged" checks are stable.
    try { fs.utimesSync(dst, new Date(), fs.statSync(src).mtime); } catch { /* ignore */ }
    return 'copied';
}

/** Run a full stage pass. When ``announce`` is true, log a per-bundle
 *  status line for every bundle (used at startup); otherwise log only
 *  the deltas (used by --watch). */
function stageAll(announce) {
    let totalCopied = 0;
    const totalMissing = [];
    for (const bundle of bundles) {
        let copied = 0;
        const missing = [];
        for (const f of bundle.files) {
            const r = stageFile(bundle, f);
            if (r === 'copied')  { copied += 1; totalCopied += 1; }
            if (r === 'missing') missing.push(path.join(bundle.buildDir, f));
        }
        if (missing.length > 0) {
            totalMissing.push({ bundle, missing });
        } else if (announce) {
            const tag = copied > 0 ? 'staged' : 'up to date';
            console.log(`[copy-wasm] ${tag} ${bundle.label}: ${bundle.files.length} artifact(s) -> ${wasmOutDir}`);
        } else if (copied > 0) {
            console.log(`[copy-wasm] re-staged ${bundle.label}: ${copied} updated artifact(s)`);
        }
    }
    if (announce && totalMissing.length > 0) {
        console.warn('[copy-wasm] some WASM artifacts are missing -- the matching');
        console.warn('[copy-wasm] viewer/language will be inert until they are built.');
        for (const { bundle, missing } of totalMissing) {
            console.warn(`[copy-wasm] ${bundle.label}:`);
            for (const m of missing) console.warn('[copy-wasm]   ' + m);
        }
        console.warn('[copy-wasm] Build with:');
        console.warn('[copy-wasm]   source ~/emsdk/emsdk_env.sh');
        console.warn('[copy-wasm]   emcmake cmake -S opennuts-gmk -B opennuts-gmk/build-wasm');
        console.warn('[copy-wasm]   cmake --build opennuts-gmk/build-wasm');
        console.warn('[copy-wasm]   emcmake cmake -S opennuts-schemlang -B opennuts-schemlang/build-wasm');
        console.warn('[copy-wasm]   cmake --build opennuts-schemlang/build-wasm');
    }
    return totalCopied;
}

stageAll(true);

if (WATCH) {
    // Re-stage on any change inside a sibling build-wasm/bin tree. We
    // debounce because emscripten writes the .js and .wasm at slightly
    // different moments and editors/build systems often emit a flurry
    // of events per save.
    let timer;
    const schedule = () => {
        if (timer) return;
        timer = setTimeout(() => { timer = undefined; stageAll(false); }, 150);
    };
    for (const bundle of bundles) {
        if (!fs.existsSync(bundle.buildDir)) {
            console.warn(`[copy-wasm] watch: ${bundle.buildDir} does not exist yet -- it will be picked up after the first build.`);
            // Poll its parent so we notice when emscripten first creates it.
            const parent = path.dirname(bundle.buildDir);
            if (fs.existsSync(parent)) {
                try {
                    fs.watch(parent, { persistent: true }, () => schedule());
                } catch { /* ignore */ }
            }
            continue;
        }
        try {
            fs.watch(bundle.buildDir, { persistent: true }, (_evt, name) => {
                if (!name) { schedule(); return; }
                if (bundle.files.includes(name)) schedule();
            });
            console.log(`[copy-wasm] watching ${bundle.buildDir}`);
        } catch (err) {
            console.warn(`[copy-wasm] could not watch ${bundle.buildDir}: ${err.message}`);
        }
    }
}
