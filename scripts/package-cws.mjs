import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const releaseDir = path.join(rootDir, 'release');

const FORBIDDEN_PATTERNS = [
  /(^|\/)\.git(\/|$)/,
  /(^|\/)node_modules(\/|$)/,
  /(^|\/)\.env(\.|$)/,
  /(^|\/)CHROMEWEBSTORE\.md$/i,
  /\.map$/i,
  /(^|\/)(tests|spikes|scripts)\//,
  /\.DS_Store$/,
];

async function main() {
  // 1. Fresh production build and manifest lint
  execFileSync(process.execPath, [path.join(rootDir, 'scripts/build-ext.mjs')], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  execFileSync(path.join(rootDir, 'node_modules/.bin/vitest'), ['run', 'tests/manifest'], {
    cwd: rootDir,
    stdio: 'inherit',
  });

  const manifest = JSON.parse(await readFile(path.join(distDir, 'manifest.json'), 'utf8'));
  await mkdir(releaseDir, { recursive: true });
  const zipPath = path.join(releaseDir, `langhire-local-copilot-v${manifest.version}.zip`);
  await rm(zipPath, { force: true });

  // 2. Pack strictly from dist/ using system zip
  execFileSync('zip', ['-r', '-q', zipPath, '.'], {
    cwd: distDir,
    stdio: 'inherit',
  });

  // 3. Audit every archive entry via unzip -Z1
  const entriesRaw = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' });
  const entries = entriesRaw.split(/\r?\n/).filter(Boolean);

  for (const entry of entries) {
    for (const pat of FORBIDDEN_PATTERNS) {
      if (pat.test(entry)) {
        await rm(zipPath, { force: true });
        throw new Error(`Forbidden entry detected in CWS ZIP: ${entry}`);
      }
    }
  }

  for (const required of [
    'manifest.json',
    'background/sw.js',
    'sidepanel/index.html',
    'sidepanel/main.js',
    'content/captureJob.js',
    'content/probeForm.js',
    'content/writeForm.js',
    'assets/starter_boards.json',
    'assets/pdf.worker.min.mjs',
    'icons/icon-16.png',
    'icons/icon-48.png',
    'icons/icon-128.png',
  ]) {
    if (!entries.includes(required)) {
      await rm(zipPath, { force: true });
      throw new Error(`Missing required file in CWS ZIP: ${required}`);
    }
  }

  console.log(`Packaged & audited CWS release (${entries.length} entries): ${zipPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
