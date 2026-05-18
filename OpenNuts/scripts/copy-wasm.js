// copy-wasm.js -- ensures the most recent WASM builds of every kernel /
// language server we ship are staged inside the OpenNuts extension before
// tsc runs. The Theia webpack configuration in browser-app/electron-app
// then picks up the staged artifacts and emits them next to the frontend
// bundle.
//
// Usage: node scripts/copy-wasm.js
//
// Currently we stage two WASM bundles:
//
//   - opennuts-core ``gmk_wasm.{js,wasm}``        (geometric modeling kernel)
//   - schemlang     ``schemlang_wasm.{js,wasm}``  (schematic DSL parser / LSP)
//
// Each bundle lives in a sibling workspace's ``build-wasm/bin`` directory.
// The script never fails if the artifacts are missing -- a friendly
// message is printed instead -- because the extension also has to compile
// in CI environments where the WASM hasn't been (re)built yet.

const fs   = require('fs');
const path = require('path');

const extRoot    = path.resolve(__dirname, '..');
const wasmOutDir = path.join(extRoot, 'wasm');
// extRoot = opennutscore/opennuts-app/OpenNuts
// .. = opennutscore/opennuts-app
// ../.. = opennutscore
const repoRoot   = path.resolve(extRoot, '..', '..');

if (!fs.existsSync(wasmOutDir)) fs.mkdirSync(wasmOutDir, { recursive: true });

/** @type {Array<{ label: string; buildDir: string; files: string[] }>} */
const bundles = [
    {
        label:    'opennuts-core',
        buildDir: path.join(repoRoot, 'opennuts-core', 'build-wasm', 'bin'),
        files:    ['gmk_wasm.js', 'gmk_wasm.wasm'],
    },
    {
        label:    'schemlang',
        buildDir: path.join(repoRoot, 'schemlang', 'build-wasm', 'bin'),
        files:    ['schemlang_wasm.js', 'schemlang_wasm.wasm'],
    },
];

let totalCopied = 0;
const totalMissing = [];

for (const bundle of bundles) {
    let copied = 0;
    const missing = [];
    for (const f of bundle.files) {
        const src = path.join(bundle.buildDir, f);
        const dst = path.join(wasmOutDir, f);
        if (!fs.existsSync(src)) { missing.push(src); continue; }
        fs.copyFileSync(src, dst);
        copied += 1;
    }
    if (missing.length > 0) {
        totalMissing.push({ bundle, missing });
    } else {
        console.log(`[copy-wasm] staged ${bundle.label}: ${copied} artifact(s) -> ${wasmOutDir}`);
    }
    totalCopied += copied;
}

if (totalMissing.length > 0) {
    console.warn('[copy-wasm] some WASM artifacts are missing -- the matching');
    console.warn('[copy-wasm] viewer/language will be inert until they are built.');
    for (const { bundle, missing } of totalMissing) {
        console.warn(`[copy-wasm] ${bundle.label}:`);
        for (const m of missing) console.warn('[copy-wasm]   ' + m);
    }
    console.warn('[copy-wasm] Build with:');
    console.warn('[copy-wasm]   source ~/emsdk/emsdk_env.sh');
    console.warn('[copy-wasm]   emcmake cmake -S opennuts-core -B opennuts-core/build-wasm');
    console.warn('[copy-wasm]   cmake --build opennuts-core/build-wasm');
    console.warn('[copy-wasm]   emcmake cmake -S schemlang     -B schemlang/build-wasm');
    console.warn('[copy-wasm]   cmake --build schemlang/build-wasm');
}

if (totalCopied === 0 && totalMissing.length === 0) {
    console.log('[copy-wasm] nothing to do');
}
