import { createRequire } from 'node:module';
import { cp, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const wrangler = createRequire(require.resolve('wrangler/package.json'));
const { build } = wrangler('esbuild');
const root = fileURLToPath(new URL('..', import.meta.url));
const output = new URL('../dist/worker/', import.meta.url);
await mkdir(output, { recursive: true });
await build({
  absWorkingDir: root,
  entryPoints: ['lib/server/worker/entry.ts'],
  outfile: fileURLToPath(new URL('index.mjs', output)),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  conditions: ['workerd', 'worker'],
  legalComments: 'eof',
});
await cp(new URL('../web/item-worker/', import.meta.url), new URL('assets/', output), { recursive: true });
