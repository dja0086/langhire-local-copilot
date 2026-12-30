import * as esbuild from 'esbuild';
import { cp, mkdir, readFile, stat } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const isE2eBuild = process.env.LANGHIRE_E2E === '1';
const outDir = process.env.LANGHIRE_OUT_DIR
  ? path.resolve(process.env.LANGHIRE_OUT_DIR)
  : path.join(rootDir, 'dist');

async function copyIfExists(src, dest) {
  try {
    await stat(src);
    await mkdir(path.dirname(dest), { recursive: true });
    await cp(src, dest, { recursive: true });
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
}

async function main() {
  await mkdir(path.join(outDir, 'background'), { recursive: true });
  await mkdir(path.join(outDir, 'sidepanel'), { recursive: true });
  await mkdir(path.join(outDir, 'content'), { recursive: true });
  await mkdir(path.join(outDir, 'assets'), { recursive: true });

  const commonDefine = {
    'process.env.NODE_ENV': '"production"',
    __LANGHIRE_E2E__: isE2eBuild ? 'true' : 'false',
  };

  // 1. Service Worker (ESM) — pure JS, zero DOMParser/DOMPurify
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src/background/sw.ts')],
    outfile: path.join(outDir, 'background/sw.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome116',
    sourcemap: false,
    minify: false,
    define: commonDefine,
  });

  // 2. Side Panel React App (ESM)
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src/sidepanel/main.tsx')],
    outfile: path.join(outDir, 'sidepanel/main.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome116',
    sourcemap: false,
    minify: false,
    define: commonDefine,
  });

  // 3. Content Scripts (IIFE — injected via chrome.scripting.executeScript)
  // Return-value scripts invoke default export as the final top-level expression.
  const returnValueScripts = ['captureJob.ts', 'probeForm.ts'];
  for (const file of returnValueScripts) {
    const outName = file.replace(/\.ts$/, '.js');
    await esbuild.build({
      entryPoints: [path.join(rootDir, 'src/content', file)],
      outfile: path.join(outDir, 'content', outName),
      bundle: true,
      format: 'iife',
      globalName: '__langhireEntry',
      footer: { js: '__langhireEntry.default();' },
      platform: 'browser',
      target: 'chrome116',
      sourcemap: false,
      minify: false,
      define: commonDefine,
    });
  }

  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src/content/writeForm.ts')],
    outfile: path.join(outDir, 'content/writeForm.js'),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome116',
    sourcemap: false,
    minify: false,
    define: commonDefine,
  });

  // 4. Static assets: manifest.json, icons, sidepanel HTML, starter_boards.json, pdfjs worker
  await cp(path.join(rootDir, 'public/manifest.json'), path.join(outDir, 'manifest.json'));
  await copyIfExists(path.join(rootDir, 'public/icons'), path.join(outDir, 'icons'));
  await cp(path.join(rootDir, 'src/sidepanel/index.html'), path.join(outDir, 'sidepanel/index.html'));

  const catalogSrc = path.join(rootDir, 'assets/starter_boards.json');
  const catalogRaw = await readFile(catalogSrc, 'utf8');
  const catalogParsed = JSON.parse(catalogRaw);
  if (!Array.isArray(catalogParsed?.boards) || catalogParsed.boards.length < 250) {
    throw new Error(`assets/starter_boards.json must contain >= 250 verified boards`);
  }
  const catalogGzip = gzipSync(Buffer.from(catalogRaw, 'utf8')).byteLength;
  if (catalogGzip >= 30_720) {
    throw new Error(`assets/starter_boards.json gzip size ${catalogGzip} exceeds 30 KB limit`);
  }
  await cp(catalogSrc, path.join(outDir, 'assets/starter_boards.json'));

  const pdfWorkerSrc = path.join(rootDir, 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs');
  await cp(pdfWorkerSrc, path.join(outDir, 'assets/pdf.worker.min.mjs'));

  const manifestRaw = await readFile(path.join(outDir, 'manifest.json'), 'utf8');
  JSON.parse(manifestRaw);

  console.log(`Built MV3 extension to ${path.relative(rootDir, outDir) || outDir} (e2e=${isE2eBuild})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
