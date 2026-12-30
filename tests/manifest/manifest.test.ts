import { describe, expect, it } from 'vitest';
import { readFile, stat } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');
const distDir = path.join(rootDir, 'dist');

function readPngDimensions(buf: Buffer): { width: number; height: number } {
  const sig = buf.subarray(0, 8);
  const expectedSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!sig.equals(expectedSig)) {
    throw new Error('Invalid PNG signature');
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

describe('MV3 manifest, icons, CSP and Service Worker bundle invariants', () => {
  it('has valid MV3 manifest with exact locked permissions and commands', async () => {
    const raw = await readFile(path.join(distDir, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(raw);

    expect(manifest.manifest_version).toBe(3);
    expect(manifest.minimum_chrome_version).toBe('116');
    expect(manifest.action).toEqual({});
    expect(manifest.side_panel?.default_path).toBe('sidepanel/index.html');
    expect(manifest.background).toEqual({
      service_worker: 'background/sw.js',
      type: 'module',
    });
    expect(manifest.content_security_policy?.extension_pages).toBe(
      "script-src 'self'; object-src 'self'"
    );

    // Non-reserved command name
    expect(manifest.commands?.['save-job']).toBeDefined();
    for (const cmd of Object.keys(manifest.commands ?? {})) {
      expect(cmd.startsWith('_execute_')).toBe(false);
    }

    // Strict host_permissions: ONLY the 3 read-only ATS JSON APIs
    expect(manifest.host_permissions).toEqual([
      'https://boards-api.greenhouse.io/*',
      'https://api.lever.co/*',
      'https://api.ashbyhq.com/*',
    ]);

    // Stage 1 narrow optional_host_permissions (no broad https://*/*)
    expect(manifest.optional_host_permissions).not.toContain('https://*/*');
    expect(manifest.optional_host_permissions).not.toContain('<all_urls>');
    expect(manifest.optional_host_permissions).toContain('https://*.greenhouse.io/*');
    expect(manifest.optional_host_permissions).toContain('https://api.anthropic.com/*');
  });

  it('includes real PNG icon files at exact 16x16, 48x48, and 128x128 dimensions', async () => {
    for (const size of [16, 48, 128]) {
      const iconPath = path.join(distDir, `icons/icon-${size}.png`);
      const buf = await readFile(iconPath);
      const dims = readPngDimensions(buf);
      expect(dims).toEqual({ width: size, height: size });
    }
  });

  it('bundles local pdfjs-dist worker under dist/assets/pdf.worker.min.mjs', async () => {
    const info = await stat(path.join(distDir, 'assets/pdf.worker.min.mjs'));
    expect(info.size).toBeGreaterThan(100_000);
  });

  it('Service Worker bundle contains zero DOMParser/DOMPurify/TRUSTED_AND_UNTRUSTED_CONTEXTS and enforces TRUSTED_CONTEXTS + openPanelOnActionClick', async () => {
    const sw = await readFile(path.join(distDir, 'background/sw.js'), 'utf8');
    expect(sw).not.toContain('DOMParser');
    expect(sw).not.toContain('DOMPurify');
    expect(sw).not.toContain('TRUSTED_AND_UNTRUSTED_CONTEXTS');
    expect(sw).not.toContain('openPanelOnActionIconClick');
    expect(sw).toContain('TRUSTED_CONTEXTS');
    expect(sw).toContain('openPanelOnActionClick');
  });

  it('contains zero analytics, telemetry, Sentry, GitHub PAT, or li_at cookie code in dist bundles', async () => {
    const files = [
      'background/sw.js',
      'sidepanel/main.js',
      'content/captureJob.js',
      'content/probeForm.js',
      'content/writeForm.js',
    ];
    for (const rel of files) {
      const content = await readFile(path.join(distDir, rel), 'utf8');
      expect(content).not.toContain('googletagmanager');
      expect(content).not.toContain('google-analytics.com');
      expect(content).not.toContain('cdn-cgi/rum');
      expect(content).not.toContain('VITE_SENTRY_DSN');
      expect(content).not.toContain('GITHUB_TOKEN');
      expect(content).not.toContain('li_at');
    }
  });

  it('bundles verified starter_boards.json (>= 250 boards, < 30 KB gzipped)', async () => {
    const raw = await readFile(path.join(distDir, 'assets/starter_boards.json'), 'utf8');
    const parsed = JSON.parse(raw) as { boards?: unknown[] };
    expect(Array.isArray(parsed.boards)).toBe(true);
    expect(parsed.boards!.length).toBeGreaterThanOrEqual(250);
    const gzBytes = gzipSync(Buffer.from(raw, 'utf8')).byteLength;
    expect(gzBytes).toBeLessThan(30_720);
  });

  it('strips E2E fixture spoofing and loopback form-fill flags from production dist/ content scripts', async () => {
    const captureJs = await readFile(path.join(distDir, 'content/captureJob.js'), 'utf8');
    const probeJs = await readFile(path.join(distDir, 'content/probeForm.js'), 'utf8');
    const mainJs = await readFile(path.join(distDir, 'sidepanel/main.js'), 'utf8');

    expect(captureJs).not.toContain('data-langhire-fixture');
    expect(probeJs).not.toContain('127.0.0.1');
    expect(mainJs).not.toContain('Custom origin preview');
  });
});
