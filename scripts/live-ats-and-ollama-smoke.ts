import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext, type Worker } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

async function findChromiumExecutable(): Promise<string | undefined> {
  try {
    const defaultExec = chromium.executablePath();
    await stat(defaultExec);
    return defaultExec;
  } catch {
    // search cache
  }
  const cacheDir = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  const entries = (await readdir(cacheDir))
    .filter((e) => e.startsWith('chromium-'))
    .sort()
    .reverse();
  for (const dir of entries) {
    const p = path.join(
      cacheDir,
      dir,
      'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
    );
    try {
      await stat(p);
      return p;
    } catch {
      // continue
    }
  }
  return undefined;
}

function buildDummyResumePdf(): Uint8Array {
  const ops = 'BT /F1 12 Tf 50 750 Td (Ada Lovelace - Staff Software Engineer - ada.test@example.com) Tj ET';
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(ops, 'utf8')} >>\nstream\n${ops}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const o of objects) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += o;
  }
  const xref = Buffer.byteLength(body, 'utf8');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(body, 'utf8'));
}

interface LiveTarget {
  name: string;
  platform: string;
  url: string;
}

async function resolveLiveTargets(): Promise<LiveTarget[]> {
  const targets: LiveTarget[] = [];

  // 1. Standard Greenhouse (Adyen)
  try {
    const res = await fetch('https://boards-api.greenhouse.io/v1/boards/adyen/jobs');
    const data = (await res.json()) as { jobs?: Array<{ id: number; absolute_url: string }> };
    const job = data.jobs?.find((j) => j.absolute_url?.includes('greenhouse.io'));
    if (job) {
      targets.push({ name: 'Standard Greenhouse (Adyen)', platform: 'greenhouse', url: job.absolute_url });
    }
  } catch (err) {
    console.warn('Could not fetch Adyen GH job:', err);
  }

  // 2. Custom-domain Greenhouse /embed/job_app fallback (Stripe)
  try {
    const res = await fetch('https://boards-api.greenhouse.io/v1/boards/stripe/jobs');
    const data = (await res.json()) as { jobs?: Array<{ id: number; absolute_url: string }> };
    const job = data.jobs?.[0];
    if (job) {
      targets.push({
        name: 'Custom-Domain Greenhouse Embed (Stripe)',
        platform: 'greenhouse_embed',
        url: `https://job-boards.greenhouse.io/embed/job_app?for=stripe&token=${job.id}`,
      });
    }
  } catch (err) {
    console.warn('Could not fetch Stripe GH job:', err);
  }

  // 3. Lever (Palantir)
  try {
    const res = await fetch('https://api.lever.co/v0/postings/palantir?mode=json&limit=3');
    const data = (await res.json()) as Array<{ applyUrl?: string; hostedUrl?: string }>;
    const job = data?.[0];
    if (job?.applyUrl) {
      targets.push({ name: 'Lever (Palantir)', platform: 'lever', url: job.applyUrl });
    }
  } catch (err) {
    console.warn('Could not fetch Palantir Lever job:', err);
  }

  // 4. Ashby (Linear or 1Password)
  try {
    const res = await fetch('https://api.ashbyhq.com/posting-api/job-board/1password');
    const data = (await res.json()) as { jobs?: Array<{ applyUrl?: string; jobUrl?: string }> };
    const job = data.jobs?.[0];
    if (job?.applyUrl) {
      targets.push({ name: 'Ashby (1Password)', platform: 'ashby', url: job.applyUrl });
    }
  } catch (err) {
    console.warn('Could not fetch 1Password Ashby job:', err);
  }

  // 5. Public Workday career board (NVIDIA public Workday listing)
  targets.push({
    name: 'Workday (NVIDIA Public Board)',
    platform: 'workday',
    url: 'https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite',
  });

  return targets;
}

async function buildSmokeOverlayDist(): Promise<string> {
  // Ensure fresh production dist/ first
  execFileSync(process.execPath, [path.join(rootDir, 'scripts/build-ext.mjs')], {
    cwd: rootDir,
    stdio: 'pipe',
  });
  const tmpExt = await mkdtemp(path.join(os.tmpdir(), 'langhire-live-smoke-'));
  await cp(distDir, tmpExt, { recursive: true });
  const manifestPath = path.join(tmpExt, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  // Grant declared 6-ATS + local Ollama origins in automated smoke overlay only (Playwright cannot click Chrome permission bubbles)
  manifest.host_permissions = [
    ...(manifest.host_permissions || []),
    'https://*.greenhouse.io/*',
    'https://*.lever.co/*',
    'https://*.ashbyhq.com/*',
    'https://*.myworkdayjobs.com/*',
    'https://*.icims.com/*',
    'https://*.smartrecruiters.com/*',
    'http://127.0.0.1/*',
    'http://localhost/*',
  ];
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return tmpExt;
}

async function waitForServiceWorker(context: BrowserContext): Promise<Worker> {
  const existing = context.serviceWorkers();
  if (existing.length > 0) return existing[0];
  return context.waitForEvent('serviceworker', { timeout: 15_000 });
}

async function main() {
  const executablePath = await findChromiumExecutable();
  const targets = await resolveLiveTargets();
  console.log('Resolved live ATS targets:', targets);

  const smokeExtDir = await buildSmokeOverlayDist();
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'langhire-live-profile-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath,
    headless: false,
    args: [
      '--headless=new',
      `--disable-extensions-except=${smokeExtDir}`,
      `--load-extension=${smokeExtDir}`,
      '--no-sandbox',
      '--disable-gpu',
    ],
  });

  const results: Record<string, unknown> = {
    executedAt: new Date().toISOString(),
    atsSmokes: [],
    ollamaLive: null,
  };

  try {
    const sw = await waitForServiceWorker(context);
    const extId = new URL(sw.url()).host;

    const spPage = await context.newPage();
    await spPage.goto(`chrome-extension://${extId}/sidepanel/index.html`);

    // Seed dummy candidate profile & small dummy resume PDF (never submitted!)
    const pdfB64 = Buffer.from(buildDummyResumePdf()).toString('base64');
    await spPage.evaluate(async (b64: string) => {
      const bin = atob(b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
      const blob = new Blob([arr], { type: 'application/pdf' });
      const db = await new Promise<IDBDatabase>((resolve) => {
        const r = indexedDB.open('langhire_db', 1);
        r.onsuccess = () => resolve(r.result);
      });
      const tx = db.transaction(['settings', 'resumes'], 'readwrite');
      tx.objectStore('settings').put({
        key: 'candidate_profile',
        value: {
          firstName: 'Ada',
          lastName: 'Lovelace',
          email: 'ada.test@example.com',
          phone: '415-555-0199',
          location: { raw: 'San Francisco, CA', city: 'San Francisco', state: 'CA', country: 'United States' },
          headline: 'Staff Software Engineer',
          summary: 'Distributed systems engineer.',
          linkedinUrl: 'https://www.linkedin.com/in/example-candidate',
          githubUrl: 'https://github.com/example-candidate',
          workAuthorization: 'Yes',
          visaSponsorship: false,
          positions: [],
          education: [],
          skills: ['TypeScript'],
        },
      });
      tx.objectStore('settings').put({ key: 'onboarding_state', value: { completed: true } });
      tx.objectStore('resumes').clear();
      tx.objectStore('resumes').add({
        label: 'Smoke Resume',
        filename: 'ada-lovelace-smoke.pdf',
        sha256: 'b'.repeat(64),
        byteSize: arr.byteLength,
        blob,
        extractedText: 'Ada Lovelace',
        isDefault: true,
        createdAt: new Date().toISOString(),
      });
      await new Promise<void>((r) => {
        tx.oncomplete = () => r();
      });
      db.close();
    }, pdfB64);

    await spPage.reload();

    // --- 1. Live Local Ollama Wire Check (from real SW!) ---
    results.ollamaLive = await spPage.evaluate(async () => {
      const tags = await chrome.runtime.sendMessage({
        type: 'GET_OLLAMA_MODELS',
        payload: { baseUrl: 'http://127.0.0.1:11434' },
      });
      let testConn: unknown = null;
      if (tags?.ok && Array.isArray(tags.data?.models) && tags.data.models.length > 0) {
        testConn = await chrome.runtime.sendMessage({
          type: 'TEST_LLM_CONNECTION',
          payload: {
            provider: 'ollama',
            model: tags.data.models[0],
            baseUrl: 'http://127.0.0.1:11434',
          },
        });
      }
      return { tags, testConn };
    });
    console.log('Live Ollama SW check:', JSON.stringify(results.ollamaLive));

    // --- 2. Live Public ATS Smokes (ZERO Submit Clicks, ZERO CAPTCHA Bypass) ---
    const atsSmokes: Array<Record<string, unknown>> = [];

    for (const target of targets) {
      const entry: Record<string, unknown> = {
        name: target.name,
        platform: target.platform,
        url: target.url,
      };
      const page = await context.newPage();
      try {
        await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 25_000 });
        await page.waitForTimeout(3500);

        // If Workday job list page, click first job link -> check if Apply requires Sign In (do NOT sign in or create account)
        if (target.platform === 'workday') {
          const firstJobLink = page.locator('a[data-automation-id="jobTitle"]').first();
          if ((await firstJobLink.count()) > 0) {
            await firstJobLink.click();
            await page.waitForTimeout(2500);
            const applyBtn = page.locator('a[data-automation-id="adventureButton"]').first();
            if ((await applyBtn.count()) > 0) {
              await applyBtn.click();
              await page.waitForTimeout(2000);
              const manualBtn = page.locator('a[data-automation-id="applyManually"]').first();
              if ((await manualBtn.count()) > 0) {
                await manualBtn.click();
                await page.waitForTimeout(3000);
              }
            }
          }
          entry.finalUrl = page.url();
        }

        // Check for CAPTCHA / bot gate / login wall — NEVER bypass
        const gateInfo = await page.evaluate(() => {
          const text = (document.body?.innerText || '').toLowerCase();
          const hasCaptcha = Boolean(
            document.querySelector(
              'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .cf-turnstile, .g-recaptcha'
            )
          );
          const hasSignInWall =
            document.querySelectorAll('input[type="password"]').length > 0 &&
            /sign in|create account|log in/i.test(text) &&
            document.querySelectorAll('input[type="file"]').length === 0;
          return {
            title: document.title,
            hasCaptchaWidget: hasCaptcha,
            hasSignInWall,
            fileInputCount: document.querySelectorAll('input[type="file"]').length,
            inputCount: document.querySelectorAll('input,textarea,select').length,
          };
        });
        entry.pageInspection = gateInfo;

        if (gateInfo.hasSignInWall) {
          entry.outcome = 'STOPPED_AT_AUTH_WALL';
          entry.note = 'Workday requires candidate Sign In / Create Account before application form renders; stopped without creating an account.';
          atsSmokes.push(entry);
          await page.close();
          continue;
        }

        // Bring ATS page to front, click real [data-testid="fill-page-btn"] inside Side Panel (NEVER clicks Submit!)
        await page.bringToFront();
        await spPage.waitForTimeout(300);

        // Capture probed fields summary & invoke real FillCopilotPanel button
        const probeSummary = await spPage.evaluate(async (tabUrl: string) => {
          const tabs = await chrome.tabs.query({});
          const tab = tabs.find((t) => t.url === tabUrl);
          if (!tab?.id) return { error: 'tab_not_found' };
          const probes = await chrome.scripting.executeScript({
            target: { tabId: tab.id, allFrames: true },
            files: ['content/probeForm.js'],
          });
          return probes.map((p) => ({
            frameId: p.frameId,
            eligible: (p.result as { eligible?: boolean })?.eligible,
            hasFileInput: (p.result as { hasFileInput?: boolean })?.hasFileInput,
            fieldCount: ((p.result as { fields?: unknown[] })?.fields ?? []).length,
            sampleLabels: ((p.result as { fields?: Array<{ label: string }> })?.fields ?? [])
              .slice(0, 8)
              .map((f) => f.label),
          }));
        }, page.url());
        entry.probeSummary = probeSummary;

        // Click real Fill This Page button inside Side Panel
        await spPage.evaluate(() => {
          document.querySelector<HTMLButtonElement>('[data-testid="fill-page-btn"]')?.click();
        });
        await spPage.waitForTimeout(2500);

        const { panelStatus, panelError } = await spPage.evaluate(() => ({
          panelStatus: document.querySelector('[data-testid="status-msg"]')?.textContent?.trim() ?? '',
          panelError: document.querySelector('[data-testid="error-msg"]')?.textContent?.trim() ?? '',
        }));

        // Read back filled non-sensitive values & attached file across all frames on the live ATS page
        const frameReadbacks = [];
        for (const frame of page.frames()) {
          try {
            const rb = await frame.evaluate(() => {
              const filled = Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input,textarea'))
                .filter((el) => el.type !== 'password' && el.type !== 'hidden' && el.type !== 'file' && el.value.trim().length > 0)
                .map((el) => ({ name: el.name || el.id || el.type, value: el.value.slice(0, 40) }));
              const files = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]'))
                .map((el) => ({ name: el.name || el.id, attachedName: el.files?.[0]?.name ?? null, size: el.files?.[0]?.size ?? 0 }));
              return { url: location.hostname, filledCount: filled.length, filled: filled.slice(0, 8), files };
            });
            if (rb.filledCount > 0 || rb.files.length > 0) frameReadbacks.push(rb);
          } catch {
            // cross-origin detached frame
          }
        }

        entry.panelStatus = panelStatus;
        entry.panelError = panelError;
        entry.frameReadbacks = frameReadbacks;
        entry.submitted = false;
        entry.outcome =
          frameReadbacks.some((r) => r.filledCount > 0) ? 'FILLED_WITHOUT_SUBMIT' : 'NO_FIELDS_FILLED';
      } catch (err) {
        entry.outcome = 'ERROR';
        entry.error = err instanceof Error ? err.message : String(err);
      } finally {
        await page.close();
      }
      atsSmokes.push(entry);
      console.log(`Live smoke [${target.name}]:`, JSON.stringify(entry));
    }

    results.atsSmokes = atsSmokes;
  } finally {
    await context.close();
    await rm(userDataDir, { recursive: true, force: true });
    await rm(smokeExtDir, { recursive: true, force: true });
  }

  await mkdir(path.join(rootDir, 'spikes/evidence'), { recursive: true });
  await writeFile(
    path.join(rootDir, 'spikes/evidence/live-smoke-raw.json'),
    JSON.stringify(results, null, 2),
    'utf8'
  );
  console.log('Saved live smoke evidence to spikes/evidence/live-smoke-raw.json');
}

main().catch((err) => {
  console.error('LIVE SMOKE FAILED:', err);
  process.exit(1);
});
