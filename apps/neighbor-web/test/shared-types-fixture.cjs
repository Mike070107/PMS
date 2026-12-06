// Run the same TypeScript exports as the browser inside CommonJS source fixtures.
const { createRequire } = require('node:module');
const { runInNewContext } = require('node:vm');
const esbuild = createRequire(require.resolve('vite'))('esbuild');
const bundle = esbuild.buildSync({
  entryPoints: [require.resolve('@pms/shared-types')],
  bundle: true, platform: 'node', format: 'cjs', write: false,
});
runInNewContext(bundle.outputFiles[0].text, {module, exports, require, Intl});
