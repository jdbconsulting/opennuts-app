/**
 * Mirror of browser-app/webpack.config.js for the electron target. The
 * generated configs (gen-webpack.config.js etc.) only exist after the
 * first ``theia rebuild:electron`` has run, so this file is guarded
 * against the missing-config case.
 *
 * See ../browser-app/webpack.config.js for the rationale behind each
 * customisation.
 */
// @ts-check
const path = require('path');
const fs   = require('fs');
const CopyWebpackPlugin = require('copy-webpack-plugin');

const genConfigPath     = path.resolve(__dirname, 'gen-webpack.config.js');
const genNodeConfigPath = path.resolve(__dirname, 'gen-webpack.node.config.js');

if (!fs.existsSync(genConfigPath) || !fs.existsSync(genNodeConfigPath)) {
    // Theia hasn't generated its webpack configs yet. Tell whoever is
    // running webpack to bootstrap them first.
    throw new Error(
        'Generated webpack configs are missing. Run `npm run rebuild` once ' +
        'to let Theia produce gen-webpack.config.js + gen-webpack.node.config.js.'
    );
}

const configs    = require('./gen-webpack.config.js');
const nodeConfig = require('./gen-webpack.node.config.js');

const frontend = configs[0];
const extensionWasmDir = path.resolve(__dirname, '..', 'OpenNuts', 'wasm');

frontend.plugins = frontend.plugins || [];
frontend.plugins.push(new CopyWebpackPlugin({
    patterns: [
        {
            from: extensionWasmDir,
            to: path.resolve(__dirname, 'lib', 'frontend', 'wasm'),
            noErrorOnMissing: true,
            globOptions: { ignore: ['**/.gitkeep'] },
        }
    ]
}));

frontend.module = frontend.module || { rules: [] };
frontend.module.noParse = (file) => /(?:^|[\\/])(?:gmk|schemlang)_wasm\.js$/.test(file);

module.exports = [
    frontend,
    ...configs.slice(1),
    nodeConfig.config,
];
