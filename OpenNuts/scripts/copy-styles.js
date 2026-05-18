// Copy non-TypeScript assets that live in src/ into the lib/ output tree
// so that the compiled bundle can import them by relative path. The
// extension's frontend module imports its CSS via
// ``import './style/opennuts.css'``; tsc does not emit non-.ts files, so
// we shadow it manually.
//
// Usage:
//   node scripts/copy-styles.js          # one-shot copy
//   node scripts/copy-styles.js --watch  # initial copy, then re-copy on
//                                          every src-tree change

const fs   = require('fs');
const path = require('path');

const extRoot = path.resolve(__dirname, '..');
const srcRoot = path.join(extRoot, 'src');
const libRoot = path.join(extRoot, 'lib');

const EXTENSIONS = new Set(['.css']);
const WATCH = process.argv.includes('--watch');

function copyOne(srcFile) {
    if (!EXTENSIONS.has(path.extname(srcFile))) return false;
    const rel = path.relative(srcRoot, srcFile);
    const dst = path.join(libRoot, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(srcFile, dst);
    return true;
}

function walk(dir, onFile) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full, onFile); continue; }
        onFile(full);
    }
}

let copied = 0;
walk(srcRoot, full => { if (copyOne(full)) copied += 1; });
if (copied > 0) console.log(`[copy-styles] copied ${copied} asset(s) to lib/`);

if (WATCH) {
    console.log('[copy-styles] watching ' + srcRoot + ' for asset changes');
    // Recursive fs.watch is supported on macOS and Windows; on Linux we
    // fall back to a simple per-directory watcher so the dev loop still
    // works inside WSL. Either way we pass the change events through a
    // small debounce because editors often emit multiple events per save.
    const dirty = new Set();
    let timer;
    const flush = () => {
        const files = [...dirty];
        dirty.clear();
        timer = undefined;
        let hits = 0;
        for (const f of files) {
            try { if (copyOne(f)) hits += 1; } catch { /* ignore */ }
        }
        if (hits > 0) console.log(`[copy-styles] re-copied ${hits} asset(s)`);
    };
    const schedule = (file) => {
        dirty.add(file);
        if (!timer) timer = setTimeout(flush, 75);
    };
    try {
        fs.watch(srcRoot, { recursive: true }, (_evt, name) => {
            if (!name) return;
            schedule(path.join(srcRoot, name));
        });
    } catch {
        // Recursive watch unsupported -- iterate.
        const watched = new Set();
        const watchDir = (d) => {
            if (watched.has(d)) return;
            watched.add(d);
            try {
                fs.watch(d, (_evt, name) => {
                    if (!name) return;
                    const full = path.join(d, name);
                    try {
                        const st = fs.statSync(full);
                        if (st.isDirectory()) watchDir(full);
                        else schedule(full);
                    } catch { schedule(full); }
                });
            } catch { /* ignore */ }
        };
        walk(srcRoot, (full) => {
            // Watch the directory containing every file we care about.
            watchDir(path.dirname(full));
        });
    }
}
