import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as buildSite } from 'vite';

const require = createRequire(import.meta.url);
const wrangler = createRequire(require.resolve('wrangler/package.json'));
const { build } = wrangler('esbuild');
const root = fileURLToPath(new URL('..', import.meta.url));
const web = fileURLToPath(new URL('../web/', import.meta.url));
const output = fileURLToPath(new URL('../dist/worker/', import.meta.url));
const assets = fileURLToPath(new URL('../dist/worker/assets/', import.meta.url));

function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${args.join(' ')} failed.`);
}

// The widget client bundle is generated before lib/widget.ts is compiled.
run(['scripts/generate-widget-client.mjs']);
await rm(output, { recursive: true, force: true });
await mkdir(assets, { recursive: true });
await buildSite({
  configFile: false,
  root: web,
  logLevel: 'warn',
  build: {
    outDir: assets,
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: { index: join(web, 'index.html'), authReturn: join(web, 'auth-return.html') },
    },
  },
});
run(['--import', './scripts/testing/register-loader.mjs', 'scripts/build-spa-widget.mjs', assets]);
await build({
  absWorkingDir: root,
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  legalComments: 'eof',
  stdin: {
    contents: `
      import { createItemWorker as create } from './lib/server/worker/entry.ts';
      import { widgetHtml } from './lib/widget.ts';
      export const createItemWorker = options => create({ ...options, itemAppHtml: widgetHtml });
      export default createItemWorker();
    `,
    sourcefile: 'item-worker-build.mjs',
    resolveDir: root,
  },
  outfile: join(output, 'index.mjs'),
  format: 'esm',
  conditions: ['workerd', 'worker'],
});
