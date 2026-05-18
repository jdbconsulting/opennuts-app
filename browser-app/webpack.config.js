/**
 * Custom webpack configuration for the OpenNuts browser-only frontend.
 *
 * We extend Theia's generated `gen-webpack.config.js` with:
 *
 *   - A CopyPlugin pattern that ships every WASM bundle staged in the
 *     OpenNuts extension's ``wasm/`` directory (``gmk_wasm.{js,wasm}``
 *     for the geometric kernel, ``schemlang_wasm.{js,wasm}`` for the
 *     SchemLang language server) next to the frontend bundle so they
 *     can be loaded at runtime via ``<script>`` injection.
 *
 *   - A passthrough rule for the emscripten glue scripts: they ship as
 *     classic UMD-style scripts that don't behave well when bundled by
 *     webpack (they rely on dynamic ``Function`` constructors and
 *     ``locateFile`` indirection), so we deliberately exclude every
 *     ``*_wasm.js`` from parsing and let webpack copy them through.
 *
 * Because we use the ``browser-only`` Theia target there is no Node
 * backend config to merge in (``gen-webpack.node.config.js`` is not
 * generated). Theia's dev server is launched via ``theia start``.
 */
// @ts-check
const path = require('path');
const CopyWebpackPlugin = require('copy-webpack-plugin');
const configs = require('./gen-webpack.config.js');

const frontend = configs[0];
const extensionWasmDir = path.resolve(__dirname, '..', 'OpenNuts', 'wasm');
const extensionStaticDir = path.resolve(__dirname, '..', 'OpenNuts', 'static');
const frontendOutDir = path.resolve(__dirname, 'lib', 'frontend');

frontend.plugins = frontend.plugins || [];
frontend.plugins.push(new CopyWebpackPlugin({
    patterns: [
        {
            from: extensionWasmDir,
            to: path.resolve(frontendOutDir, 'wasm'),
            // The stage-wasm script may not have run yet on a clean
            // checkout. Tolerate a missing directory and surface a
            // runtime warning instead of failing the build.
            noErrorOnMissing: true,
            globOptions: { ignore: ['**/.gitkeep'] },
        },
        {
            // Ship the runtime config (Auth0 ids, Lambda URL) and any
            // other small static assets next to the frontend bundle.
            // Operators can swap ``auth-config.json`` on the deployed
            // bucket without rebuilding the JS.
            from: extensionStaticDir,
            to: frontendOutDir,
            noErrorOnMissing: true,
        },
    ]
}));

frontend.module = frontend.module || { rules: [] };
frontend.module.noParse = (file) => /(?:^|[\\/])(?:gmk|schemlang)_wasm\.js$/.test(file);

module.exports = [
    frontend,
    ...configs.slice(1),
];
