import { createRequire } from 'node:module';
import { cp, mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const wrangler = createRequire(require.resolve('wrangler/package.json'));
const { build } = wrangler('esbuild');
const root = fileURLToPath(new URL('..', import.meta.url));
const output = new URL('../dist/worker/', import.meta.url);
const web = new URL('../web/item-worker/', import.meta.url);
const asset = name => readFile(new URL(name, web), 'utf8');
const options = { absWorkingDir: root, bundle: true, platform: 'browser', target: 'es2022', legalComments: 'eof' };

const [html, css, app] = await Promise.all([
  asset('index.html'),
  asset('items.css'),
  build({ ...options, entryPoints: ['web/item-worker/app.js'], format: 'iife', write: false }),
]);
const inline = (tag, content) => '<' + tag + '>' + content.replace(new RegExp('</' + tag, 'gi'), '<\\/' + tag) + '</' + tag + '>';
const itemAppHtml = html
  .replace('<link rel="stylesheet" href="/items.css">', () => inline('style', css))
  .replace('<script type="module" src="/browser.js"></script>', '');
const scriptAtEnd = itemAppHtml.replace('</body>', () => inline('script', app.outputFiles[0].text) + '</body>');
await mkdir(output, { recursive: true });
await build({
  ...options,
  stdin: {
    contents: `
      import { createItemWorker as create } from './lib/server/worker/entry.ts';
      const itemAppHtml = ${JSON.stringify(scriptAtEnd)};
      export const createItemWorker = options => create({ ...options, itemAppHtml });
      export default createItemWorker();
    `,
    sourcefile: 'item-worker-build.mjs',
    resolveDir: root,
  },
  outfile: fileURLToPath(new URL('index.mjs', output)),
  format: 'esm',
  conditions: ['workerd', 'worker'],
});
const assets = new URL('assets/', output);
await mkdir(assets, { recursive: true });
await Promise.all([
  ...['index.html', 'browser.js', 'items.css'].map(name => cp(new URL(name, web), new URL(name, assets))),
  build({ ...options, entryPoints: ['web/item-worker/items.js'], format: 'esm', outfile: fileURLToPath(new URL('items.js', assets)) }),
]);
