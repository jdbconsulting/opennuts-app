// Rasterise the PWA icon set from the brand-mark SVGs.
//
// Inputs (committed):
//   static/icon.svg            -- cyan hexagonal nut on transparent
//                                 background. The path is the Logomark
//                                 from ../../opennuts-web/src/components/
//                                 Logo.jsx so the IDE, the marketing
//                                 site and the Auth0 login screen all
//                                 share one vector. Used as rel="icon"
//                                 type="image/svg+xml" in index.html
//                                 and as the source for the "any"
//                                 purpose PNGs below.
//   static/icon-maskable.svg   -- 512x512 cyan canvas + white nut
//                                 scaled and recentred so the nut's
//                                 circumscribed circle has radius
//                                 ~160 px, comfortably inside the 40%
//                                 "safe circle" required by the W3C
//                                 maskable spec. Used for the maskable
//                                 PNGs and the Apple touch icon (iOS
//                                 dislikes transparent home-screen
//                                 icons). The scale(9.05) + translate
//                                 in the SVG land the original
//                                 40-viewBox hex on (256, 256) at the
//                                 chosen safe radius.
//
// Comments in the SVG source files themselves are kept short so the
// `<svg>` root sits within libvips's format-sniff window (~1 KB);
// otherwise sharp/librsvg reports "unsupported image format".
//
// Outputs (regenerated, gitignored when generated locally):
//   static/icon-192.png             192x192, transparent          purpose: any
//   static/icon-512.png             512x512, transparent          purpose: any
//   static/icon-maskable-192.png    192x192, cyan-filled          purpose: maskable
//   static/icon-maskable-512.png    512x512, cyan-filled          purpose: maskable
//   static/apple-touch-icon.png     180x180, cyan-filled          rel="apple-touch-icon"
//   static/favicon.ico              multi-resolution 16/32/48     rel="icon"
//
// The PNG output sizes are the ones Chrome's PWA install gate scans for
// (192 and 512 are the documented minimums) plus iOS's home-screen size
// (180). The "any" + "maskable" pair lets Android compose either a flat
// transparent icon or an OS-shaped one without showing transparent
// corners through the mask.
//
// Usage:
//   node scripts/gen-icons.js          # one-shot regeneration
//
// Re-run whenever icon{,-maskable}.svg changes. The script is wired
// into ``npm run prebuild`` so a fresh ``theia build`` always picks up
// any edits.

const fs    = require('fs');
const path  = require('path');
const sharp = require('sharp');

const staticDir = path.resolve(__dirname, '..', 'static');
const iconSvg          = fs.readFileSync(path.join(staticDir, 'icon.svg'));
const iconMaskableSvg  = fs.readFileSync(path.join(staticDir, 'icon-maskable.svg'));

async function renderPng(svgBuffer, size, outFile) {
    await sharp(svgBuffer, { density: Math.round((size / 40) * 96) })
        .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .png({ compressionLevel: 9 })
        .toFile(path.join(staticDir, outFile));
    console.log(`[gen-icons] wrote ${outFile} (${size}x${size})`);
}

// .ico is a packaged container of one BMP/PNG per resolution. ImageMagick
// writes it natively; sharp does not. We hand-pack a minimal ICO with
// three embedded PNGs (16/32/48) -- the smallest container the major
// browsers all read.
function packIco(pngs) {
    // Reference: https://en.wikipedia.org/wiki/ICO_(file_format)
    const header = Buffer.alloc(6);
    header.writeUInt16LE(0, 0);            // reserved
    header.writeUInt16LE(1, 2);            // type: 1 = icon
    header.writeUInt16LE(pngs.length, 4);  // image count

    const dirEntries = [];
    const imageBuffers = [];
    let offset = 6 + 16 * pngs.length;
    for (const { size, data } of pngs) {
        const entry = Buffer.alloc(16);
        entry.writeUInt8(size === 256 ? 0 : size, 0);  // width  (0 means 256)
        entry.writeUInt8(size === 256 ? 0 : size, 1);  // height (0 means 256)
        entry.writeUInt8(0, 2);                        // colour palette count
        entry.writeUInt8(0, 3);                        // reserved
        entry.writeUInt16LE(1, 4);                     // colour planes
        entry.writeUInt16LE(32, 6);                    // bits per pixel
        entry.writeUInt32LE(data.length, 8);           // image data size
        entry.writeUInt32LE(offset, 12);               // image data offset
        dirEntries.push(entry);
        imageBuffers.push(data);
        offset += data.length;
    }
    return Buffer.concat([header, ...dirEntries, ...imageBuffers]);
}

async function renderIco() {
    const sizes = [16, 32, 48];
    const pngs = await Promise.all(
        sizes.map(async size => ({
            size,
            data: await sharp(iconSvg, { density: Math.round((size / 40) * 96) })
                .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
                .png({ compressionLevel: 9 })
                .toBuffer(),
        })),
    );
    const ico = packIco(pngs);
    fs.writeFileSync(path.join(staticDir, 'favicon.ico'), ico);
    console.log(`[gen-icons] wrote favicon.ico (${sizes.join(', ')})`);
}

(async () => {
    await renderPng(iconSvg,         192, 'icon-192.png');
    await renderPng(iconSvg,         512, 'icon-512.png');
    await renderPng(iconMaskableSvg, 192, 'icon-maskable-192.png');
    await renderPng(iconMaskableSvg, 512, 'icon-maskable-512.png');
    await renderPng(iconMaskableSvg, 180, 'apple-touch-icon.png');
    await renderIco();
})().catch(err => {
    console.error('[gen-icons] failed:', err);
    process.exitCode = 1;
});
