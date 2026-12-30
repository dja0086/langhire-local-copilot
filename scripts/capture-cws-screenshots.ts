import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext, type Worker } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const storeDir = path.join(rootDir, 'store');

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

async function waitForServiceWorker(context: BrowserContext): Promise<Worker> {
  const existing = context.serviceWorkers();
  if (existing.length > 0) return existing[0];
  return context.waitForEvent('serviceworker', { timeout: 15_000 });
}

function buildMockAtsPageHtml(filled: boolean): string {
  const val = (s: string) => (filled ? `value="${s}" style="outline:2px solid #10b981"` : '');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #f8fafc; color: #0f172a; }
    .topbar { background: #ffffff; border-bottom: 1px solid #e2e8f0; padding: 14px 28px; display: flex; justify-content: space-between; align-items: center; }
    .brand { font-weight: 700; font-size: 16px; color: #0f172a; }
    .urlbar { font-size: 12px; color: #475569; background: #f1f5f9; padding: 5px 12px; border-radius: 6px; border: 1px solid #e2e8f0; }
    .container { max-width: 680px; margin: 24px auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 24px 28px; }
    h1 { margin: 0 0 4px; font-size: 22px; }
    .sub { color: #64748b; font-size: 13px; margin-bottom: 20px; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
    label { display: flex; flex-direction: column; gap: 5px; font-size: 12px; font-weight: 600; color: #334155; }
    input, select, textarea { padding: 8px 10px; border: 1px solid #cbd5e1; border-radius: 6px; font: inherit; font-size: 13px; background: #fff; color: #0f172a; }
    .full { grid-column: 1 / -1; }
    .resume-box { border: 1px dashed #10b981; background: #ecfdf5; padding: 10px 12px; border-radius: 6px; font-size: 12px; color: #065f46; display: flex; justify-content: space-between; }
    .submit-row { margin-top: 20px; display: flex; justify-content: flex-end; gap: 10px; align-items: center; }
    .submit-note { font-size: 12px; color: #64748b; }
    button { background: #0f172a; color: #fff; border: 0; border-radius: 6px; padding: 10px 18px; font-weight: 600; font-size: 13px; }
  </style>
</head>
<body>
  <div class="topbar">
    <span class="brand">Stripe Careers</span>
    <span class="urlbar">https://job-boards.greenhouse.io/embed/job_app?for=stripe&amp;token=8138044</span>
  </div>
  <main class="container">
    <h1>Staff Distributed Systems Engineer</h1>
    <div class="sub">San Francisco, CA (Hybrid) | Payments Infrastructure</div>
    <div class="grid">
      <label>First Name *<input ${val('Ada')} /></label>
      <label>Last Name *<input ${val('Lovelace')} /></label>
      <label>Email *<input ${val('ada@example.com')} /></label>
      <label>Phone *<input ${val('415-555-0199')} /></label>
      <label>LinkedIn Profile<input ${val('https://www.linkedin.com/in/adalovelace')} /></label>
      <label>Desired Compensation<input ${val('$220,000 - $250,000')} /></label>
      <div class="full">
        <label>Resume / CV *
          <div class="resume-box">
            <span>${filled ? 'Attached: ada-lovelace-staff-resume.pdf (248 KB)' : 'Drop PDF or click Browse'}</span>
            <span>${filled ? 'Ready' : ''}</span>
          </div>
        </label>
      </div>
      <label class="full">Why are you interested in building payment infrastructure at Stripe?
        <textarea rows="3" ${filled ? 'style="outline:2px solid #10b981"' : ''}>${filled ? 'Over the past six years I architected low-latency ledger services and idempotent APIs handling high-throughput financial traffic.' : ''}</textarea>
      </label>
    </div>
    <div class="submit-row">
      <span class="submit-note">Human review required before submitting</span>
      <button type="button">Submit Application</button>
    </div>
  </main>
</body>
</html>`;
}

function buildSplitFrameHtml(sidePanelUrl: string, filled: boolean): string {
  const atsSrcDoc = buildMockAtsPageHtml(filled).replace(/"/g, '&quot;');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <style>
    html, body { margin: 0; padding: 0; width: 1280px; height: 800px; overflow: hidden; background: #0c111d; }
    .chrome-frame { display: grid; grid-template-columns: 880px 400px; width: 1280px; height: 800px; }
    iframe { width: 100%; height: 100%; border: 0; display: block; }
    .sp-frame { border-left: 1px solid #28354d; }
  </style>
</head>
<body>
  <div class="chrome-frame">
    <iframe srcdoc="${atsSrcDoc}"></iframe>
    <iframe class="sp-frame" id="sp" src="${sidePanelUrl}"></iframe>
  </div>
</body>
</html>`;
}

async function main() {
  await mkdir(storeDir, { recursive: true });
  const executablePath = await findChromiumExecutable();
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'langhire-cws-shots-'));

  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath,
    headless: false,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    args: [
      '--headless=new',
      `--disable-extensions-except=${distDir}`,
      `--load-extension=${distDir}`,
      '--no-sandbox',
      '--disable-gpu',
    ],
  });

  try {
    const sw = await waitForServiceWorker(context);
    const extId = new URL(sw.url()).host;
    const spUrl = `chrome-extension://${extId}/sidepanel/index.html`;

    // Seed realistic showcase data into langhire_db
    const seedPage = await context.newPage();
    await seedPage.goto(spUrl);
    await seedPage.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const r = indexedDB.open('langhire_db', 1);
        r.onsuccess = () => resolve(r.result);
      });
      const now = new Date().toISOString();
      const tx = db.transaction(
        ['settings', 'resumes', 'board_subscriptions', 'jobs', 'qa_repository'],
        'readwrite'
      );
      tx.objectStore('settings').put({ key: 'onboarding_state', value: { completed: true } });
      tx.objectStore('settings').put({
        key: 'candidate_profile',
        value: {
          firstName: 'Ada',
          lastName: 'Lovelace',
          email: 'ada@example.com',
          phone: '415-555-0199',
          location: { raw: 'San Francisco, CA', city: 'San Francisco', state: 'CA', country: 'United States' },
          headline: 'Staff Distributed Systems Engineer',
          summary: 'Architected low-latency ledger services and idempotent payment APIs.',
          linkedinUrl: 'https://www.linkedin.com/in/adalovelace',
          githubUrl: 'https://github.com/adalovelace',
          workAuthorization: 'Yes',
          visaSponsorship: false,
          positions: [],
          education: [],
          skills: ['TypeScript', 'Rust', 'PostgreSQL', 'Distributed Systems'],
        },
      });
      tx.objectStore('resumes').clear();
      tx.objectStore('resumes').add({
        label: 'Staff Systems Resume',
        filename: 'ada-lovelace-staff-resume.pdf',
        sha256: 'c'.repeat(64),
        byteSize: 254_120,
        blob: new Blob(['%PDF-1.4\n%%EOF'], { type: 'application/pdf' }),
        extractedText: 'Ada Lovelace Staff Distributed Systems Engineer',
        isDefault: true,
        createdAt: now,
      });
      tx.objectStore('board_subscriptions').clear();
      for (const [adapter, boardSlug, displayName] of [
        ['greenhouse', 'stripe', 'Stripe'],
        ['ashby', 'linear', 'Linear'],
        ['greenhouse', 'anthropic', 'Anthropic'],
        ['greenhouse', 'cloudflare', 'Cloudflare'],
        ['lever', 'palantir', 'Palantir'],
      ] as const) {
        tx.objectStore('board_subscriptions').add({
          adapter,
          boardSlug,
          displayName,
          filters: { titleInclude: ['Engineer'], titleExclude: ['Intern'], locations: [], remoteOnly: false, maxPerBoard: 50 },
          enabled: true,
          lastSyncedAt: now,
          lastError: null,
          consecutiveFailures: 0,
          createdAt: now,
        });
      }
      tx.objectStore('jobs').clear();
      for (const job of [
        {
          canonicalUrl: 'https://stripe.com/jobs/search?gh_jid=8138044',
          urlHash: '1'.repeat(64),
          source: 'greenhouse',
          subscriptionId: 1,
          externalId: '8138044',
          applyUrl: 'https://job-boards.greenhouse.io/embed/job_app?for=stripe&token=8138044',
          atsPlatform: 'greenhouse',
          title: 'Staff Distributed Systems Engineer',
          company: 'Stripe',
          location: 'San Francisco, CA (Hybrid)',
          isRemote: false,
          department: 'Infrastructure',
          salaryText: '$230K - $275K',
          descriptionText: 'Architect reliable global payments infrastructure with idempotent APIs.',
          status: 'pending',
          resumeId: null,
          collectedAt: now,
          appliedAt: null,
          updatedAt: now,
        },
        {
          canonicalUrl: 'https://www.linkedin.com/jobs/view/4123456789/',
          urlHash: '2'.repeat(64),
          source: 'linkedin_capture',
          subscriptionId: null,
          externalId: null,
          applyUrl: 'https://jobs.ashbyhq.com/linear/staff-backend/application',
          atsPlatform: 'ashby',
          title: 'Staff Backend Engineer, Sync Engine',
          company: 'Linear',
          location: 'Remote (US / EU)',
          isRemote: true,
          department: 'Core Product',
          salaryText: '$210K - $245K',
          descriptionText: 'Build high-performance local-first sync engines.',
          status: 'pending',
          resumeId: null,
          collectedAt: now,
          appliedAt: null,
          updatedAt: now,
        },
        {
          canonicalUrl: 'https://job-boards.greenhouse.io/cloudflare/jobs/622011',
          urlHash: '3'.repeat(64),
          source: 'greenhouse',
          subscriptionId: 4,
          externalId: '622011',
          applyUrl: 'https://job-boards.greenhouse.io/cloudflare/jobs/622011',
          atsPlatform: 'greenhouse',
          title: 'Systems Engineer, Edge Runtime',
          company: 'Cloudflare',
          location: 'Austin, TX / Remote',
          isRemote: true,
          department: 'Workers',
          salaryText: null,
          descriptionText: 'Scale global V8 isolate scheduling.',
          status: 'pending',
          resumeId: null,
          collectedAt: now,
          appliedAt: null,
          updatedAt: now,
        },
      ]) {
        tx.objectStore('jobs').add(job);
      }
      await new Promise<void>((r) => {
        tx.oncomplete = () => r();
      });
      db.close();
    });
    await seedPage.close();

    // Screenshot 1: Jobs + Fill Co-Pilot Side Panel (1280x800)
    // Open on chrome-extension://<id> origin so the real Side Panel iframe loads same-origin without web_accessible_resources
    const shotPage = await context.newPage();
    await shotPage.setViewportSize({ width: 1280, height: 800 });
    await shotPage.goto(spUrl);
    await shotPage.evaluate((html: string) => {
      document.open();
      document.write(html);
      document.close();
    }, buildSplitFrameHtml(spUrl, true));
    await shotPage.waitForTimeout(800);
    await shotPage.evaluate(() => {
      const iframe = document.getElementById('sp') as HTMLIFrameElement;
      const el = iframe.contentDocument?.querySelector('[data-testid="active-tab-status"]');
      if (el) el.textContent = 'Tab: job-boards.greenhouse.io | Perm: granted';
    });
    await shotPage.screenshot({
      path: path.join(storeDir, 'screenshot-1-sidepanel.png'),
      type: 'png',
    });

    // Screenshot 2: Review Card preview beside filled ATS form (1280x800)
    const spFrame = shotPage.frameLocator('#sp');
    await shotPage.evaluate(() => {
      const iframe = document.getElementById('sp') as HTMLIFrameElement;
      const doc = iframe.contentDocument;
      if (!doc) return;
      const header = doc.querySelector('.pinned-header .stack');
      if (!header) return;
      const status = doc.createElement('div');
      status.className = 'ok';
      status.textContent = 'Applied 6 fields. Resume attached (ada-lovelace-staff-resume.pdf). Review and click Submit yourself.';
      header.appendChild(status);

      const card = doc.createElement('section');
      card.className = 'panel';
      card.innerHTML = `
        <div class="between"><h3>Review Drafted Answers (2/2)</h3><span class="badge ok">BYO-LLM</span></div>
        <div class="muted small">Tokens: 410 in / 52 out | Est. $0.000093</div>
        <div class="item">
          <div class="between"><label class="row small"><input type="checkbox" checked /><strong>Why payment infrastructure at Stripe?</strong></label><span class="badge ok">high</span></div>
          <textarea rows="3">Over the past six years I architected low-latency ledger services and idempotent APIs handling high-throughput financial traffic.</textarea>
          <div class="row small"><label class="row"><input type="checkbox" checked />Save to Q&A (Global)</label></div>
        </div>
        <div class="item">
          <div class="between"><label class="row small"><input type="checkbox" checked /><strong>Work authorization in US?</strong></label><span class="badge ok">high</span></div>
          <input value="Yes" />
        </div>
        <button type="button">Apply Approved Answers</button>
        <div class="muted small">Review fields on the page and click Submit yourself.</div>
      `;
      header.appendChild(card);
    });
    await shotPage.waitForTimeout(300);
    await shotPage.screenshot({
      path: path.join(storeDir, 'screenshot-2-review-card.png'),
      type: 'png',
    });

    // Screenshot 3: Boards Tab showing 273 verified open ATS boards (1280x800)
    await shotPage.goto(spUrl);
    await shotPage.evaluate((html: string) => {
      document.open();
      document.write(html);
      document.close();
    }, buildSplitFrameHtml(spUrl, false));
    await shotPage.waitForTimeout(700);
    await spFrame.locator('[data-testid="tab-boards"]').click();
    await shotPage.mouse.move(10, 10);
    await shotPage.evaluate(() => {
      const iframe = document.getElementById('sp') as HTMLIFrameElement;
      const el = iframe.contentDocument?.querySelector('[data-testid="active-tab-status"]');
      if (el) el.textContent = 'Tab: job-boards.greenhouse.io | Perm: granted';
    });
    await shotPage.waitForTimeout(600);
    await shotPage.screenshot({
      path: path.join(storeDir, 'screenshot-3-boards.png'),
      type: 'png',
    });

    // Small Promo Tile (440x280)
    const promoPage = await context.newPage();
    await promoPage.setViewportSize({ width: 440, height: 280 });
    await promoPage.setContent(`<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <style>
    html, body { margin: 0; width: 440px; height: 280px; overflow: hidden; background: #0c111d; color: #f8fafc; font-family: system-ui, -apple-system, sans-serif; }
    .tile { width: 440px; height: 280px; padding: 28px; box-sizing: border-box; display: flex; flex-direction: column; justify-content: space-between; border: 1px solid #28354d; }
    .top { display: flex; align-items: center; gap: 14px; }
    .logo { width: 48px; height: 48px; border-radius: 10px; background: #1e293b; border: 1px solid #334155; display: flex; align-items: center; justify-content: center; font-weight: 800; font-size: 22px; color: #34d399; }
    h1 { margin: 0; font-size: 22px; font-weight: 700; letter-spacing: -0.02em; }
    .tag { font-size: 13px; color: #94a3b8; margin-top: 2px; }
    .points { display: flex; flex-direction: column; gap: 8px; font-size: 13px; color: #e2e8f0; }
    .pt { display: flex; align-items: center; gap: 8px; }
    .dot { width: 7px; height: 7px; border-radius: 99px; background: #34d399; flex-shrink: 0; }
    .foot { display: flex; gap: 8px; }
    .pill { font-size: 11px; font-weight: 600; color: #cbd5e1; background: #141c2c; border: 1px solid #28354d; padding: 4px 8px; border-radius: 5px; }
  </style>
</head>
<body>
  <div class="tile">
    <div class="top">
      <div class="logo">LH</div>
      <div>
        <h1>LangHire Local Co-Pilot</h1>
        <div class="tag">Local-first job tracker &amp; ATS form assistant</div>
      </div>
    </div>
    <div class="points">
      <div class="pt"><span class="dot"></span>1-click LinkedIn job capture (Alt+Shift+L)</div>
      <div class="pt"><span class="dot"></span>273 verified Greenhouse, Lever &amp; Ashby boards</div>
      <div class="pt"><span class="dot"></span>Review-first autofill; you always click Submit</div>
    </div>
    <div class="foot">
      <span class="pill">100% Local Data</span>
      <span class="pill">Zero Telemetry</span>
      <span class="pill">BYO-LLM Optional</span>
    </div>
  </div>
</body>
</html>`);
    await promoPage.waitForTimeout(200);
    await promoPage.screenshot({
      path: path.join(storeDir, 'promo-small.png'),
      type: 'png',
    });

    console.log('Captured all 4 Chrome Web Store PNG assets under store/.');
  } finally {
    await context.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('SCREENSHOT CAPTURE FAILED:', err);
  process.exit(1);
});
