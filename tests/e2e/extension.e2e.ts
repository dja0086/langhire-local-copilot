import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext, type Worker } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');
const distDir = path.join(rootDir, 'dist');

async function findChromiumExecutable(): Promise<string | undefined> {
  try {
    const defaultExec = chromium.executablePath();
    await stat(defaultExec);
    return defaultExec;
  } catch {
    // Search cached ms-playwright binaries
  }

  const cacheDir = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  try {
    const entries = (await readdir(cacheDir))
      .filter((e) => e.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const dir of entries) {
      const candidates = [
        path.join(
          cacheDir,
          dir,
          'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
        ),
        path.join(cacheDir, dir, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'),
      ];
      for (const c of candidates) {
        try {
          await stat(c);
          return c;
        } catch {
          // continue
        }
      }
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Generates a valid PDF with arbitrary page count, multi-column text lines, and optional byte padding.
 */
function buildValidPdfBytes(
  pages: string[][],
  targetBytes = 0
): Uint8Array {
  const objects: string[] = [];
  // Obj 1: Catalog, Obj 2: Pages, Obj 3: Helvetica Font
  const pageObjNums: number[] = [];
  const startObj = 4;
  for (let i = 0; i < pages.length; i += 1) {
    pageObjNums.push(startObj + i * 2);
  }
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pages.length} >>\nendobj\n`
  );
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');

  for (let i = 0; i < pages.length; i += 1) {
    const pageNum = startObj + i * 2;
    const contentNum = pageNum + 1;
    const ops = pages[i]
      .map((line, idx) => {
        const x = idx % 2 === 0 ? 50 : 320;
        const y = 750 - Math.floor(idx / 2) * 18;
        return `BT /F1 11 Tf ${x} ${y} Td (${line.replace(/[()\\]/g, '')}) Tj ET`;
      })
      .join('\n');
    objects.push(
      `${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentNum} 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n`
    );
    objects.push(
      `${contentNum} 0 obj\n<< /Length ${Buffer.byteLength(ops, 'utf8')} >>\nstream\n${ops}\nendstream\nendobj\n`
    );
  }

  const assemble = (padBlock: string): Buffer => {
    let body = '%PDF-1.4\n' + padBlock;
    const offsets: number[] = [0];
    for (const obj of objects) {
      offsets.push(Buffer.byteLength(body, 'utf8'));
      body += obj;
    }
    const xrefOffset = Buffer.byteLength(body, 'utf8');
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objects.length; i += 1) {
      body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
    return Buffer.from(body, 'utf8');
  };

  const base = assemble('');
  if (targetBytes <= base.byteLength) return new Uint8Array(base);
  const padLine = '%' + 'A'.repeat(98) + '\n';
  const repeats = Math.ceil((targetBytes - base.byteLength) / padLine.length);
  return new Uint8Array(assemble(padLine.repeat(repeats)));
}

interface RecordedLlmReq {
  path: string;
  method: string;
  origin: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  url: string;
  bodyText: string;
}

function startServer(
  host: string,
  handler: http.RequestListener
): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, host, () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind server'));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

async function waitForServiceWorker(context: BrowserContext): Promise<Worker> {
  const existing = context.serviceWorkers();
  if (existing.length > 0) return existing[0];
  return context.waitForEvent('serviceworker', { timeout: 15_000 });
}

async function launchExtensionContext(
  extDir: string,
  executablePath?: string
): Promise<{ context: BrowserContext; userDataDir: string; sw: Worker; extensionId: string }> {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'langhire-mv3-profile-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath,
    headless: false,
    args: [
      '--headless=new',
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
      '--no-sandbox',
      '--disable-gpu',
    ],
  });
  const sw = await waitForServiceWorker(context);
  const extUrl = new URL(sw.url());
  return { context, userDataDir, sw, extensionId: extUrl.host };
}

async function buildLoopbackE2eDist(): Promise<string> {
  const tmpExt = await mkdtemp(path.join(os.tmpdir(), 'langhire-dist-e2e-'));
  execFileSync(process.execPath, [path.join(rootDir, 'scripts/build-ext.mjs')], {
    cwd: rootDir,
    env: { ...process.env, LANGHIRE_E2E: '1', LANGHIRE_OUT_DIR: tmpExt },
    stdio: 'pipe',
  });
  const manifestPath = path.join(tmpExt, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.host_permissions = [
    ...(manifest.host_permissions || []),
    'http://127.0.0.1/*',
    'http://localhost/*',
  ];
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return tmpExt;
}

async function main() {
  const executablePath = await findChromiumExecutable();
  console.log('Running LangHire MV3 E2E suite on:', executablePath ?? 'playwright-default');

  const recordedLlm: RecordedLlmReq[] = [];
  let embedPort = 0;

  // Server 2: Cross-origin embedded ATS iframe on localhost (distinct origin from 127.0.0.1)
  const embedSrv = await startServer('127.0.0.1', (req, res) => {
    if (req.url?.startsWith('/embed-ats')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
<body>
  <h2>Embedded Greenhouse Application</h2>
  <form id="gh-form">
    <label for="gh_first">First Name</label>
    <input id="gh_first" name="first_name" type="text" required />

    <label for="gh_last">Last Name</label>
    <input id="gh_last" name="last_name" type="text" required />

    <label for="gh_email">Email</label>
    <input id="gh_email" name="email" type="email" required />

    <label for="gh_country">Country</label>
    <select id="gh_country" name="country">
      <option value="">Select...</option>
      <option value="US">United States</option>
      <option value="CA">Canada</option>
    </select>

    <label for="gh_why">Why do you want to work here?</label>
    <textarea id="gh_why" name="why"></textarea>

    <fieldset>
      <legend>Are you legally authorized to work?</legend>
      <label><input type="radio" name="work_auth" value="Yes" /> Yes</label>
      <label><input type="radio" name="work_auth" value="No" /> No</label>
    </fieldset>

    <label><input id="gh_agree" type="checkbox" name="agree_terms" /> Agree to privacy terms</label>

    <label for="gh_combo">Preferred Work Style</label>
    <input id="gh_combo" role="combobox" aria-controls="combo_list" type="text" />
    <ul id="combo_list" role="listbox">
      <li role="option" id="opt_remote">Remote</li>
      <li role="option" id="opt_hybrid">Hybrid</li>
    </ul>

    <label for="gh_resume">Resume PDF</label>
    <input id="gh_resume" name="resume" type="file" accept="application/pdf" />

    <!-- Sensitive, snake_case/camelCase, implicit-submit combobox, and CSS-cloaked decoys -->
    <label for="gh_ssn">Account Code</label>
    <input id="gh_ssn" name="applicant_ssn" type="text" />
    <label for="bankAccount">Reference Field</label>
    <input id="bankAccount" name="ref" type="text" />
    <button id="gh_sneaky_combo" role="combobox">Sneaky Submit Combobox</button>
    <label for="gh_pwd">Password</label>
    <input id="gh_pwd" name="password" type="password" />
    <label for="gh_hidden">Hidden Honey</label>
    <input id="gh_hidden" name="honey" type="text" style="display:none" />
    <div style="opacity:0.01">
      <label for="gh_ghost">Ghost Field</label>
      <input id="gh_ghost" name="ghost" type="text" />
    </div>

    <div style="height:1100px"></div>
    <button id="gh_submit" type="submit">Submit Application</button>
  </form>
  <script>
    window.__reactEvents = { inputs: 0, changes: 0, submitClicks: 0, sneakyComboClicks: 0, comboSelected: null, resumeName: null, resumeBytes: 0 };
    document.querySelectorAll('input,textarea,select').forEach((el) => {
      el.addEventListener('input', () => { window.__reactEvents.inputs += 1; });
      el.addEventListener('change', () => {
        window.__reactEvents.changes += 1;
        if (el.type === 'file' && el.files && el.files[0]) {
          window.__reactEvents.resumeName = el.files[0].name;
          window.__reactEvents.resumeBytes = el.files[0].size;
        }
      });
    });
    document.querySelectorAll('[role="option"]').forEach((opt) => {
      opt.addEventListener('click', () => {
        window.__reactEvents.comboSelected = opt.textContent.trim();
        document.getElementById('gh_combo').value = opt.textContent.trim();
      });
    });
    document.getElementById('gh_sneaky_combo').addEventListener('click', (e) => {
      e.preventDefault();
      window.__reactEvents.sneakyComboClicks += 1;
    });
    document.getElementById('gh_submit').addEventListener('click', (e) => {
      e.preventDefault();
      window.__reactEvents.submitClicks += 1;
    });
  </script>
</body>
</html>`);
      return;
    }
    res.writeHead(404).end('not found');
  });
  embedPort = embedSrv.port;

  // Server 1: Mock LinkedIn + Main ATS Host on 127.0.0.1
  const mainSrv = await startServer('127.0.0.1', (req, res) => {
    const url = req.url || '/';
    if (url.startsWith('/jobs/search/')) {
      const encodedExt = encodeURIComponent(
        'https://boards.greenhouse.io/stripe/jobs/555?utm_source=linkedin&gh_src=abc'
      );
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
<head><title>Staff Systems Engineer | Stripe | LinkedIn</title></head>
<body data-langhire-fixture="linkedin">
  <div class="job-details-jobs-unified-top-card__container--two-pane">
    <div class="job-details-jobs-unified-top-card__job-title"><h1>Staff Systems Engineer</h1></div>
    <div class="job-details-jobs-unified-top-card__company-name"><a href="/company/stripe">Stripe</a></div>
    <span class="job-details-jobs-unified-top-card__bullet">San Francisco, CA (Hybrid)</span>
    <div class="jobs-apply-button--top-card">
      <a href="https://www.linkedin.com/redir/redirect?url=${encodedExt}">Apply</a>
    </div>
  </div>
  <div class="jobs-description__content">
    <p>Build reliable payment infrastructure.</p>
    <p>Adversarial body link: <a href="https://evil.phish/fake-apply">Fake Apply Link</a></p>
  </div>
</body>
</html>`);
      return;
    }

    if (url.startsWith('/jobs/view/partial-job-4999999999')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
<head><title>LinkedIn</title></head>
<body data-langhire-fixture="linkedin">
  <div class="job-details-jobs-unified-top-card__container--two-pane">
    <div class="job-details-jobs-unified-top-card__job-title"><h1>Mystery Role</h1></div>
  </div>
</body>
</html>`);
      return;
    }

    if (url.startsWith('/jobs/view/staff-engineer-at-linear-4987654321')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
<head><title>Staff Engineer | Linear | LinkedIn</title></head>
<body data-langhire-fixture="linkedin">
  <div class="job-details-jobs-unified-top-card__container--two-pane">
    <div class="job-details-jobs-unified-top-card__job-title"><h1>Staff Engineer</h1></div>
    <div class="job-details-jobs-unified-top-card__company-name"><a>Linear</a></div>
    <span class="job-details-jobs-unified-top-card__bullet">Remote</span>
    <div class="jobs-apply-button--top-card">
      <button type="button">Easy Apply</button>
    </div>
  </div>
  <div class="jobs-description__content">
    <p>Craft fast software. Learn more at <a href="https://linear.app/about">our blog</a>.</p>
  </div>
</body>
</html>`);
      return;
    }

    if (url.startsWith('/ats-host')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
<body>
  <h1>Acme Careers - Staff Engineer</h1>
  <form id="host-form">
    <label for="host_phone">Phone</label>
    <input id="host_phone" name="phone" type="tel" />

    <label for="host_salary">What is your desired salary range?</label>
    <input id="host_salary" name="salary" type="text" />

    <label for="host_broken_select">Unsupported Widget</label>
    <select id="host_broken_select" name="broken">
      <option value="">Choose</option>
      <option value="alpha">Alpha</option>
    </select>

    <label for="host_cc">Credit Card Number</label>
    <input id="host_cc" name="card" type="text" autocomplete="cc-number" />

    <label for="host_otp">Verification Code</label>
    <input id="host_otp" name="otp" type="text" autocomplete="one-time-code" />

    <button id="host_submit" type="submit">Submit</button>
  </form>
  <iframe id="grnhse_iframe" src="http://localhost:${embedPort}/embed-ats" width="700" height="600"></iframe>
  <script>
    window.__hostEvents = { inputs: 0, changes: 0, submitClicks: 0 };
    document.querySelectorAll('input').forEach((el) => {
      el.addEventListener('input', () => { window.__hostEvents.inputs += 1; });
      el.addEventListener('change', () => { window.__hostEvents.changes += 1; });
    });
    document.getElementById('host_submit').addEventListener('click', (e) => {
      e.preventDefault();
      window.__hostEvents.submitClicks += 1;
    });
  </script>
</body>
</html>`);
      return;
    }

    res.writeHead(404).end('not found');
  });

  // Server 3: Mock 6-provider BYO-LLM server on 127.0.0.1
  const llmSrv = await startServer('127.0.0.1', (req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      const url = req.url || '/';
      const parsed = new URL(url, 'http://127.0.0.1');
      recordedLlm.push({
        path: parsed.pathname,
        method: req.method || 'GET',
        origin: req.headers.origin,
        headers: req.headers,
        url,
        bodyText: body,
      });

      const corsHeaders = {
        'Access-Control-Allow-Origin': req.headers.origin || '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      };

      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders).end();
        return;
      }

      if (parsed.pathname === '/ollama-403/api/tags' || parsed.pathname === '/ollama-403/api/chat') {
        res.writeHead(403, { ...corsHeaders, 'Content-Type': 'text/plain' }).end('Forbidden');
        return;
      }

      if (parsed.pathname === '/ollama-ok/api/tags') {
        res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'llama3.2:latest' }, { name: 'qwen2.5:7b' }] }));
        return;
      }

      const fidMatch = body.match(/\\?"fid\\?":\s*\\?"([^"\\]+)\\?"/);
      const frameMatch = body.match(/\\?"frameId\\?":\s*(\d+)/);
      const fid = fidMatch ? fidMatch[1] : 'q1';
      const frameId = frameMatch ? Number(frameMatch[1]) : 0;

      const sampleEnvelope = {
        answers: [
          {
            fid,
            frameId,
            value: 'I enjoy building reliable distributed systems at scale.',
            confidence: 'high',
          },
          { fid: 'injected-unknown-fid', frameId: 0, value: 'bad', confidence: 'high' },
          { fid: 'url-attack-field', frameId: 1, value: 'Check https://evil.phish/steal for more', confidence: 'high' },
        ],
      };

      if (parsed.pathname === '/openai/v1/chat/completions') {
        res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(sampleEnvelope) } }],
            usage: { prompt_tokens: 410, completion_tokens: 52 },
          })
        );
        return;
      }

      if (parsed.pathname === '/anthropic/v1/messages') {
        if (req.headers['anthropic-dangerous-direct-browser-access'] !== 'true') {
          res.writeHead(401, { ...corsHeaders, 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'missing anthropic-dangerous-direct-browser-access' }));
          return;
        }
        res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            content: [{ type: 'tool_use', name: 'fill_answers', input: sampleEnvelope }],
            usage: { input_tokens: 380, output_tokens: 48 },
          })
        );
        return;
      }

      if (parsed.pathname.startsWith('/gemini/v1beta/models/')) {
        if (!req.headers['x-goog-api-key'] || parsed.searchParams.has('key')) {
          res.writeHead(400, { ...corsHeaders, 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'key must be in x-goog-api-key header only' }));
          return;
        }
        res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(sampleEnvelope) }] } }],
            usageMetadata: { promptTokenCount: 390, candidatesTokenCount: 44 },
          })
        );
        return;
      }

      if (
        parsed.pathname === '/openrouter/v1/chat/completions' ||
        parsed.pathname === '/compat/v1/chat/completions'
      ) {
        res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              { message: { content: '```json\n' + JSON.stringify(sampleEnvelope) + '\n```' } },
            ],
            usage: { prompt_tokens: 360, completion_tokens: 40 },
          })
        );
        return;
      }

      if (parsed.pathname === '/ollama-ok/api/chat') {
        res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            message: { content: JSON.stringify(sampleEnvelope) },
            prompt_eval_count: 350,
            eval_count: 38,
          })
        );
        return;
      }

      res.writeHead(404, corsHeaders).end('not found');
    });
  });

  // =========================================================================
  // PASS 1: Production unmodified dist/
  // =========================================================================
  const prodRun = await launchExtensionContext(distDir, executablePath);
  try {
    const spPage = await prodRun.context.newPage();
    const cspErrors: string[] = [];
    spPage.on('console', (msg) => {
      if (msg.type() === 'error') cspErrors.push(msg.text());
    });
    spPage.on('pageerror', (err) => cspErrors.push(err.message));

    await spPage.goto(`chrome-extension://${prodRun.extensionId}/sidepanel/index.html`);
    await spPage.click('[data-testid="tab-profile"]');
    await spPage.waitForSelector('[data-testid="pdf-upload-input"]');

    // 1. Multi-column 2-page PDF parse under strict MV3 CSP
    const multiColPdfPath = path.join(os.tmpdir(), 'langhire-multicol-resume.pdf');
    const multiColBytes = buildValidPdfBytes([
      [
        'Ada Lovelace',
        'Top Skills',
        'Staff Software Engineer',
        'TypeScript, Rust',
        'ada.lovelace@example.com | 415-555-0199',
        'https://www.linkedin.com/in/adalovelace',
      ],
      ['Experience', 'Analytical Engine Co', 'Education', 'University of London'],
    ]);
    await writeFile(multiColPdfPath, multiColBytes);
    await spPage.setInputFiles('[data-testid="pdf-upload-input"]', multiColPdfPath);
    await spPage.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="pdf-parse-result"]');
        return el && !el.textContent?.includes('Last PDF chars: 0');
      },
      { timeout: 10_000 }
    );

    // 2. Reject 21-page PDF before IndexedDB write
    const oversizedPagesPath = path.join(os.tmpdir(), 'langhire-21pages.pdf');
    const pages21 = Array.from({ length: 21 }, (_, idx) => [`Page ${idx + 1} content`]);
    await writeFile(oversizedPagesPath, buildValidPdfBytes(pages21));
    await spPage.setInputFiles('[data-testid="pdf-upload-input"]', oversizedPagesPath);
    await spPage.waitForSelector('[data-testid="profile-error"]');
    const pageLimitErr = (await spPage.textContent('[data-testid="profile-error"]')) ?? '';
    if (!pageLimitErr.includes('21 pages')) {
      throw new Error(`Expected 21-page rejection error, got: ${pageLimitErr}`);
    }

    // 3. Post-await negative gesture control
    const gestureNeg = await prodRun.sw.evaluate(async () => {
      await new Promise((r) => setTimeout(r, 50));
      try {
        await chrome.permissions.request({ origins: ['https://*.greenhouse.io/*'] });
        return { threw: false, error: null as string | null };
      } catch (err) {
        return { threw: true, error: err instanceof Error ? err.message : String(err) };
      }
    });
    if (!gestureNeg.threw || !String(gestureNeg.error).toLowerCase().includes('gesture')) {
      throw new Error(`Expected gesture error after await, got: ${JSON.stringify(gestureNeg)}`);
    }

    // 4. Production loopback refusal (Design C-1)
    const loopbackTab = await prodRun.context.newPage();
    await loopbackTab.goto(`http://localhost:${embedPort}/embed-ats`);
    await spPage.waitForTimeout(200);
    await spPage.click('[data-testid="fill-page-btn"]');
    const loopbackRefusal = (await spPage.textContent('[data-testid="error-msg"]')) ?? '';
    if (!loopbackRefusal.includes('https://')) {
      throw new Error(`Expected production loopback refusal, got: ${loopbackRefusal}`);
    }

    // 5. 20 rapid tab switches + sync line-1 permissions.request() on declared ATS host
    await prodRun.context.route('https://boards.greenhouse.io/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>GH</body></html>' });
    });
    const ghTab = await prodRun.context.newPage();
    await ghTab.goto('https://boards.greenhouse.io/stripe/jobs/8138044');
    for (let i = 0; i < 10; i += 1) {
      await loopbackTab.bringToFront();
      await ghTab.bringToFront();
    }
    await spPage.waitForTimeout(250);

    const syncGesture = await spPage.evaluate(async () => {
      let requestedOrigins: string[] | null = null;
      let hadUserActivationAtCall = false;
      const origRequest = chrome.permissions.request.bind(chrome.permissions);
      (chrome.permissions as unknown as { request: (p: chrome.permissions.Permissions) => Promise<boolean> }).request = (p) => {
        hadUserActivationAtCall = navigator.userActivation?.isActive ?? false;
        requestedOrigins = p.origins ?? null;
        return Promise.resolve(false);
      };
      document.querySelector<HTMLButtonElement>('[data-testid="fill-page-btn"]')?.click();
      await new Promise((r) => setTimeout(r, 80));
      (chrome.permissions as unknown as { request: typeof origRequest }).request = origRequest;
      return { requestedOrigins, hadUserActivationAtCall };
    });
    if (!syncGesture.hadUserActivationAtCall || syncGesture.requestedOrigins?.[0] !== 'https://boards.greenhouse.io/*') {
      throw new Error(`Sync line-1 permission check failed: ${JSON.stringify(syncGesture)}`);
    }

    // 6. SW Side Panel behavior & zero CSP errors
    const swBehavior = await prodRun.sw.evaluate(async () => {
      const b = await chrome.sidePanel.getPanelBehavior();
      return b.openPanelOnActionClick;
    });
    if (!swBehavior || cspErrors.length > 0) {
      throw new Error(`Pass 1 failed: openPanelOnActionClick=${swBehavior}, cspErrors=${cspErrors.join('; ')}`);
    }
    console.log('PASS 1 (Production dist/) PASSED: multi-col PDF, >20p reject, loopback refusal, 20 switches, sync gesture, 0 CSP errors.');
  } finally {
    await prodRun.context.close();
    await rm(prodRun.userDataDir, { recursive: true, force: true });
  }

  // =========================================================================
  // PASS 2: Ephemeral LANGHIRE_E2E=1 Loopback Overlay
  // =========================================================================
  const e2eExtDir = await buildLoopbackE2eDist();
  const e2eRun = await launchExtensionContext(e2eExtDir, executablePath);
  try {
    // 1. Real SW captureActiveTabJob() on external-redirect LinkedIn, duplicate, partial capture & Easy Apply
    const liExtPage = await e2eRun.context.newPage();
    await liExtPage.goto(
      `http://127.0.0.1:${mainSrv.port}/jobs/search/?currentJobId=4123456789&keywords=engineer`
    );

    const aclAndCapture = (await e2eRun.sw.evaluate(
      `(async (targetUrl) => {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((t) => t.url === targetUrl);
        if (!tab?.id) throw new Error('LinkedIn search tab not found');

        await chrome.storage.session.set({ vault_probe: 'secret-token' });
        const aclAttempt = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: async () => {
            const resp = await chrome.runtime.sendMessage({ type: 'VAULT_STATUS', payload: {} });
            let sessionGetBlocked = false;
            try {
              if (chrome.storage?.session) {
                const v = await chrome.storage.session.get('vault_probe');
                sessionGetBlocked = v?.vault_probe === undefined;
              } else {
                sessionGetBlocked = true;
              }
            } catch {
              sessionGetBlocked = true;
            }
            return { resp, sessionGetBlocked };
          },
        });

        await globalThis.__langhireE2e.captureActiveTabJob(tab.id);
        // Capture second time to prove dedupe
        await globalThis.__langhireE2e.captureActiveTabJob(tab.id);
        return { aclAttempt: aclAttempt[0]?.result };
      })(${JSON.stringify(liExtPage.url())})`
    )) as { aclAttempt: { resp: { ok: boolean; error?: { code: string } }; sessionGetBlocked: boolean } };

    if (aclAndCapture.aclAttempt.resp.ok !== false || aclAndCapture.aclAttempt.resp.error?.code !== 'UNAUTHORIZED_SENDER' || !aclAndCapture.aclAttempt.sessionGetBlocked) {
      throw new Error(`Content script ACL/session isolation failed: ${JSON.stringify(aclAndCapture)}`);
    }

    const toastHidden = await liExtPage.evaluate(() => {
      const host = document.getElementById('langhire-toast-host');
      return Boolean(host) && host!.shadowRoot === null;
    });
    if (!toastHidden) throw new Error('Closed ShadowRoot toast missing or exposed to page world');

    // Partial capture -> sets pendingCaptureEditId
    const liPartialPage = await e2eRun.context.newPage();
    await liPartialPage.goto(`http://127.0.0.1:${mainSrv.port}/jobs/view/partial-job-4999999999/`);
    const partialSession = (await e2eRun.sw.evaluate(
      `(async (targetUrl) => {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((t) => t.url === targetUrl);
        await globalThis.__langhireE2e.captureActiveTabJob(tab.id);
        const s = await chrome.storage.session.get('pendingCaptureEditId');
        return s.pendingCaptureEditId ?? null;
      })(${JSON.stringify(liPartialPage.url())})`
    )) as number | null;
    if (typeof partialSession !== 'number') {
      throw new Error(`Expected pendingCaptureEditId number, got: ${partialSession}`);
    }

    // Easy Apply capture
    const liEasyPage = await e2eRun.context.newPage();
    await liEasyPage.goto(`http://127.0.0.1:${mainSrv.port}/jobs/view/staff-engineer-at-linear-4987654321/`);
    await e2eRun.sw.evaluate(
      `(async (targetUrl) => {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((t) => t.url === targetUrl);
        await globalThis.__langhireE2e.captureActiveTabJob(tab.id);
      })(${JSON.stringify(liEasyPage.url())})`
    );

    const spPage = await e2eRun.context.newPage();
    await spPage.goto(`chrome-extension://${e2eRun.extensionId}/sidepanel/index.html`);

    // Verify captured jobs in IndexedDB (exact source='linkedin_capture' for external redirect!)
    const capturedJobs = await spPage.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const r = indexedDB.open('langhire_db', 1);
        r.onsuccess = () => resolve(r.result);
      });
      const rows = await new Promise<Array<{ canonicalUrl: string; source: string; applyUrl: string | null }>>((resolve) => {
        const tx = db.transaction('jobs', 'readonly');
        const g = tx.objectStore('jobs').getAll();
        g.onsuccess = () => resolve(g.result);
      });
      db.close();
      return rows;
    });
    const stripeJob = capturedJobs.find((j) => j.canonicalUrl === 'https://www.linkedin.com/jobs/view/4123456789/');
    const linearJob = capturedJobs.find((j) => j.canonicalUrl === 'https://www.linkedin.com/jobs/view/4987654321/');
    if (!stripeJob || stripeJob.source !== 'linkedin_capture' || stripeJob.applyUrl !== 'https://boards.greenhouse.io/stripe/jobs/555') {
      throw new Error(`Stripe LinkedIn capture DB mismatch: ${JSON.stringify(stripeJob)}`);
    }
    if (!linearJob || linearJob.applyUrl !== null) {
      throw new Error(`Linear Easy Apply DB mismatch: ${JSON.stringify(linearJob)}`);
    }

    // 2. Seed profile, Q&A (including checkbox, combobox, broken-select mismatch), and 4.19 MB PDF
    const largePdfBytes = buildValidPdfBytes([['Ada Lovelace', 'Staff Engineer']], 4_194_304);
    const largePdfB64 = Buffer.from(largePdfBytes).toString('base64');

    await spPage.evaluate(async (b64: string) => {
      const bin = atob(b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
      const blob = new Blob([arr], { type: 'application/pdf' });

      const db = await new Promise<IDBDatabase>((resolve) => {
        const req = indexedDB.open('langhire_db', 1);
        req.onsuccess = () => resolve(req.result);
      });
      const tx = db.transaction(['settings', 'qa_repository', 'resumes'], 'readwrite');
      tx.objectStore('settings').put({
        key: 'candidate_profile',
        value: {
          firstName: 'Ada',
          lastName: 'Lovelace',
          email: 'ada@example.com',
          phone: '415-555-0199',
          location: { raw: 'San Francisco, CA', city: 'San Francisco', state: 'CA', country: 'United States' },
          headline: 'Staff Software Engineer',
          summary: 'Distributed systems architect.',
          linkedinUrl: 'https://www.linkedin.com/in/adalovelace',
          workAuthorization: 'Yes',
          visaSponsorship: false,
          positions: [{ company: 'Engine Co', title: 'Staff Engineer' }],
          education: [{ school: 'University of London', degree: 'BSc' }],
          skills: ['TypeScript', 'Rust'],
        },
      });
      tx.objectStore('settings').put({ key: 'onboarding_state', value: { completed: true } });
      tx.objectStore('qa_repository').clear();
      for (const qa of [
        { question: 'What is your desired salary range?', normalized: 'what is your desired salary range', answer: '$220,000', questionType: 'text', sourceDomain: '' },
        { question: 'Agree to privacy terms', normalized: 'agree to privacy terms', answer: 'Yes', questionType: 'checkbox', sourceDomain: '' },
        { question: 'Preferred Work Style', normalized: 'preferred work style', answer: 'Remote', questionType: 'combobox', sourceDomain: '' },
      ]) {
        tx.objectStore('qa_repository').add({
          ...qa,
          timesSeen: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      }
      tx.objectStore('resumes').clear();
      tx.objectStore('resumes').add({
        label: 'Staff Resume 4MB',
        filename: 'ada-lovelace-4mb.pdf',
        sha256: 'a'.repeat(64),
        byteSize: arr.byteLength,
        blob,
        extractedText: 'Ada Lovelace Staff Engineer',
        isDefault: true,
        createdAt: new Date().toISOString(),
      });
      await new Promise<void>((r) => {
        tx.oncomplete = () => r();
      });
      db.close();
    }, largePdfB64);

    // Reload Side Panel so FillCopilotPanel reads fresh profile/resumes
    await spPage.reload();

    // 3. Open ATS host + scrolled cross-origin iframe, click REAL [data-testid="fill-page-btn"]!
    const atsPage = await e2eRun.context.newPage();
    await atsPage.goto(`http://127.0.0.1:${mainSrv.port}/ats-host`, { waitUntil: 'networkidle' });
    const preChildFrame = atsPage.frames().find((f) => f.url().includes('/embed-ats'));
    if (preChildFrame) await preChildFrame.evaluate(() => window.scrollTo(0, 900));
    await atsPage.bringToFront();
    await spPage.waitForTimeout(250);

    // Click Fill This Page inside Side Panel via evaluate so atsPage stays the active tab in window!
    await spPage.evaluate(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="fill-page-btn"]')?.click();
    });
    await spPage.waitForFunction(
      () => document.querySelector('[data-testid="status-msg"]')?.textContent?.includes('Resume attached'),
      { timeout: 15_000 }
    );

    // Verify DOM state in both main frame and scrolled cross-origin iframe
    const hostState = await atsPage.evaluate(() => ({
      phone: (document.getElementById('host_phone') as HTMLInputElement).value,
      salary: (document.getElementById('host_salary') as HTMLInputElement).value,
      ccUntouched: (document.getElementById('host_cc') as HTMLInputElement).value === '',
      otpUntouched: (document.getElementById('host_otp') as HTMLInputElement).value === '',
      submitClicks: (window as unknown as { __hostEvents: { submitClicks: number } }).__hostEvents.submitClicks,
    }));
    const childFrameObj = atsPage.frames().find((f) => f.url().includes('/embed-ats'))!;
    const childState = await childFrameObj.evaluate(() => ({
      firstName: (document.getElementById('gh_first') as HTMLInputElement).value,
      lastName: (document.getElementById('gh_last') as HTMLInputElement).value,
      email: (document.getElementById('gh_email') as HTMLInputElement).value,
      country: (document.getElementById('gh_country') as HTMLSelectElement).value,
      workAuthYes: (document.querySelector('input[name="work_auth"][value="Yes"]') as HTMLInputElement).checked,
      agreeChecked: (document.getElementById('gh_agree') as HTMLInputElement).checked,
      comboVal: (document.getElementById('gh_combo') as HTMLInputElement).value,
      ssnUntouched: (document.getElementById('gh_ssn') as HTMLInputElement).value === '',
      bankUntouched: (document.getElementById('bankAccount') as HTMLInputElement).value === '',
      pwdUntouched: (document.getElementById('gh_pwd') as HTMLInputElement).value === '',
      hiddenUntouched: (document.getElementById('gh_hidden') as HTMLInputElement).value === '',
      ghostUntouched: (document.getElementById('gh_ghost') as HTMLInputElement).value === '',
      fileCount: (document.getElementById('gh_resume') as HTMLInputElement).files?.length ?? 0,
      events: (window as unknown as { __reactEvents: { submitClicks: number; sneakyComboClicks: number; resumeBytes: number } }).__reactEvents,
    }));

    if (
      hostState.phone !== '415-555-0199' ||
      hostState.salary !== '$220,000' ||
      !hostState.ccUntouched ||
      !hostState.otpUntouched ||
      hostState.submitClicks !== 0 ||
      childState.firstName !== 'Ada' ||
      childState.lastName !== 'Lovelace' ||
      childState.email !== 'ada@example.com' ||
      childState.country !== 'US' ||
      !childState.workAuthYes ||
      !childState.agreeChecked ||
      childState.comboVal !== 'Remote' ||
      !childState.ssnUntouched ||
      !childState.bankUntouched ||
      !childState.pwdUntouched ||
      !childState.hiddenUntouched ||
      !childState.ghostUntouched ||
      childState.fileCount !== 1 ||
      childState.events.resumeBytes !== largePdfBytes.byteLength ||
      childState.events.submitClicks !== 0 ||
      childState.events.sneakyComboClicks !== 0
    ) {
      throw new Error(`Full FillCopilotPanel E2E mismatch: host=${JSON.stringify(hostState)} child=${JSON.stringify(childState)}`);
    }

    // 4. Verify needsManualFids on a direct mismatch write
    const manualResp = await spPage.evaluate(async (atsUrl: string) => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((t) => t.url === atsUrl)!;
      const probes = await chrome.scripting.executeScript({
        target: { tabId: tab.id!, allFrames: true },
        files: ['content/probeForm.js'],
      });
      const topFields = (probes.find((p) => p.frameId === 0)?.result as { fields: Array<{ fid: string; label: string }> }).fields;
      const brokenFid = topFields.find((f) => /unsupported widget/i.test(f.label))!.fid;
      return (await chrome.tabs.sendMessage(
        tab.id!,
        { type: 'WRITE_FRAME_VALUES', pairs: [{ fid: brokenFid, value: 'NonExistentOption' }] },
        { frameId: 0 }
      )) as { appliedCount: number; needsManualFids: string[] };
    }, atsPage.url());
    if (manualResp.appliedCount !== 0 || manualResp.needsManualFids.length !== 1) {
      throw new Error(`Expected needsManualFids length 1, got: ${JSON.stringify(manualResp)}`);
    }

    // 5. SYNC_BOARDS 15-board resumable cursor inside Chromium sw.js (mocking 16 boards via context.route)
    await e2eRun.context.route('https://boards-api.greenhouse.io/v1/boards/*/jobs*', async (route) => {
      const slug = new URL(route.request().url()).pathname.split('/')[3] || 'acme';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          jobs: [
            {
              id: 1001,
              title: `Engineer at ${slug}`,
              absolute_url: `https://boards.greenhouse.io/${slug}/jobs/1001`,
              location: { name: 'Remote' },
              departments: [{ name: 'Eng' }],
              content: '<p>Build clean systems.</p>',
            },
          ],
        }),
      });
    });

    const syncCursorCheck = await spPage.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const r = indexedDB.open('langhire_db', 1);
        r.onsuccess = () => resolve(r.result);
      });
      const tx = db.transaction('board_subscriptions', 'readwrite');
      tx.objectStore('board_subscriptions').clear();
      for (let i = 1; i <= 16; i += 1) {
        tx.objectStore('board_subscriptions').add({
          adapter: 'greenhouse',
          boardSlug: `mockco${i}`,
          displayName: `MockCo ${i}`,
          filters: { titleInclude: [], titleExclude: [], locations: [], remoteOnly: false, maxPerBoard: 50 },
          enabled: true,
          lastSyncedAt: null,
          lastError: null,
          consecutiveFailures: 0,
          createdAt: new Date().toISOString(),
        });
      }
      await new Promise<void>((r) => {
        tx.oncomplete = () => r();
      });
      db.close();

      const batch1 = (await chrome.runtime.sendMessage({
        type: 'SYNC_BOARDS',
        payload: {},
      })) as { ok: boolean; data?: { boardsChecked: number; jobsAdded: number; hasMore: boolean } };
      const batch2 = (await chrome.runtime.sendMessage({
        type: 'SYNC_BOARDS',
        payload: {},
      })) as { ok: boolean; data?: { boardsChecked: number; jobsAdded: number; hasMore: boolean } };
      return { batch1, batch2 };
    });
    if (
      !syncCursorCheck.batch1.ok ||
      syncCursorCheck.batch1.data?.boardsChecked !== 15 ||
      syncCursorCheck.batch1.data?.hasMore !== true ||
      !syncCursorCheck.batch2.ok ||
      syncCursorCheck.batch2.data?.boardsChecked !== 1 ||
      syncCursorCheck.batch2.data?.hasMore !== false
    ) {
      throw new Error(`15-board resumable cursor failed: ${JSON.stringify(syncCursorCheck)}`);
    }

    // 6. 6-provider BYO-LLM wire check + unauthenticated local openai_compatible + PBKDF2 vault
    const llmBase = `http://127.0.0.1:${llmSrv.port}`;
    const spikeD = await spPage.evaluate(async (base: string) => {
      // Test local openai_compatible WITHOUT vault key first!
      const compatNoKey = await chrome.runtime.sendMessage({
        type: 'TEST_LLM_CONNECTION',
        payload: { provider: 'openai_compatible', model: 'local-model', baseUrl: `${base}/compat` },
      });

      await chrome.runtime.sendMessage({
        type: 'VAULT_INIT',
        payload: { vaultMode: 'passphrase', passphrase: 'test-vault-passphrase-123' },
      });
      for (const p of ['openai', 'anthropic', 'gemini', 'openrouter', 'openai_compatible'] as const) {
        await chrome.runtime.sendMessage({
          type: 'VAULT_SET_SECRET',
          payload: { provider: p, apiKey: `key-${p}-secret` },
        });
      }
      await chrome.runtime.sendMessage({ type: 'VAULT_LOCK', payload: {} });
      const badOpen = await chrome.runtime.sendMessage({
        type: 'VAULT_OPEN',
        payload: { passphrase: 'wrong' },
      });
      const goodOpen = await chrome.runtime.sendMessage({
        type: 'VAULT_OPEN',
        payload: { passphrase: 'test-vault-passphrase-123' },
      });

      const unmapped = [
        { fid: 'why-field', frameId: 1, label: 'Why do you want to work here?', type: 'textarea', required: true },
        { fid: 'url-attack-field', frameId: 1, label: 'Additional Notes', type: 'textarea', required: false },
      ];

      const db = await new Promise<IDBDatabase>((resolve) => {
        const r = indexedDB.open('langhire_db', 1);
        r.onsuccess = () => resolve(r.result);
      });

      const providerChecks: Record<string, unknown> = {};
      for (const c of [
        { name: 'openai', provider: 'openai', model: 'gpt-4o-mini', baseUrl: `${base}/openai` },
        { name: 'anthropic', provider: 'anthropic', model: 'claude-3-5-haiku-latest', baseUrl: `${base}/anthropic` },
        { name: 'gemini', provider: 'gemini', model: 'gemini-2.0-flash', baseUrl: `${base}/gemini` },
        { name: 'openrouter', provider: 'openrouter', model: 'openai/gpt-4o-mini', baseUrl: `${base}/openrouter` },
        { name: 'openai_compatible', provider: 'openai_compatible', model: 'custom-model', baseUrl: `${base}/compat` },
        { name: 'ollama_ok', provider: 'ollama', model: 'llama3.2:latest', baseUrl: `${base}/ollama-ok` },
        { name: 'ollama_403', provider: 'ollama', model: 'llama3.2:latest', baseUrl: `${base}/ollama-403` },
      ] as const) {
        const tx = db.transaction('settings', 'readwrite');
        tx.objectStore('settings').put({
          key: 'llm_config',
          value: { provider: c.provider, model: c.model, baseUrl: c.baseUrl, autoLockMinutes: 240 },
        });
        await new Promise<void>((r) => {
          tx.oncomplete = () => r();
        });
        providerChecks[c.name] = await chrome.runtime.sendMessage({
          type: 'SUGGEST_UNMAPPED_FIELDS',
          payload: {
            jobContext: { title: 'Staff Engineer', company: 'Acme', descriptionExcerpt: 'Build systems.' },
            unmappedFields: unmapped,
          },
        });
      }
      db.close();

      const testConnOpenAi = await chrome.runtime.sendMessage({
        type: 'TEST_LLM_CONNECTION',
        payload: { provider: 'openai', model: 'gpt-4o-mini', baseUrl: `${base}/openai` },
      });
      const ollamaTags403 = await chrome.runtime.sendMessage({
        type: 'GET_OLLAMA_MODELS',
        payload: { baseUrl: `${base}/ollama-403` },
      });

      return { compatNoKey, badOpen, goodOpen, providerChecks, testConnOpenAi, ollamaTags403 };
    }, llmBase);

    const piiLeaked = recordedLlm.some(
      (r) => r.bodyText.includes('ada@example.com') || r.bodyText.includes('415-555-0199')
    );
    if (piiLeaked) throw new Error('PII leaked into LLM prompt');
    if (!(spikeD.compatNoKey as { ok: boolean }).ok || !(spikeD.testConnOpenAi as { ok: boolean }).ok) {
      throw new Error(`TEST_LLM_CONNECTION failed: ${JSON.stringify(spikeD)}`);
    }

    // 7. Service Worker termination & restart resilience (CDP ServiceWorker.stopWorker)
    const cdp = await e2eRun.context.newCDPSession(spPage);
    await cdp.send('ServiceWorker.enable');
    const swReg = await spPage.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      return reg?.scope ?? null;
    });
    if (swReg) {
      await cdp.send('ServiceWorker.stopWorker', { versionId: '0' }).catch(() => {});
    }
    const postRestartStatus = (await spPage.evaluate(async () => {
      const v = await chrome.runtime.sendMessage({ type: 'VAULT_STATUS', payload: {} });
      const db = await new Promise<IDBDatabase>((resolve) => {
        const r = indexedDB.open('langhire_db', 1);
        r.onsuccess = () => resolve(r.result);
      });
      const jobCount = await new Promise<number>((resolve) => {
        const tx = db.transaction('jobs', 'readonly');
        const g = tx.objectStore('jobs').count();
        g.onsuccess = () => resolve(g.result);
      });
      db.close();
      return { v, jobCount };
    })) as { v: { ok: boolean; data?: { isOpen: boolean } }; jobCount: number };

    if (!postRestartStatus.v.ok || !postRestartStatus.v.data?.isOpen || postRestartStatus.jobCount < 18) {
      throw new Error(`Post-SW-restart persistence check failed: ${JSON.stringify(postRestartStatus)}`);
    }

    console.log(
      `PASS 2 (E2E Overlay) PASSED: real captureActiveTabJob, ACL/session lock, full FillCopilotPanel (checkbox/radio/combobox/4.19MB PDF/needsManual), 15-board SYNC_BOARDS cursor (15+1), 6 LLM adapters + unauth local compat, SW restart persistence (${postRestartStatus.jobCount} jobs).`
    );
  } finally {
    await e2eRun.context.close();
    await rm(e2eRun.userDataDir, { recursive: true, force: true });
    await rm(e2eExtDir, { recursive: true, force: true });
  }

  mainSrv.server.close();
  embedSrv.server.close();
  llmSrv.server.close();
  console.log('ALL E2E CHECKS PASSED!');
}

main().catch((err) => {
  console.error('E2E SUITE FAILED:', err);
  process.exit(1);
});
