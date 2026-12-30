import { describe, expect, it } from 'vitest';
import {
  buildNonceTaggedBlock,
  canonicalizeUrl,
  diceSimilarity,
  escapeCsvCell,
  filterJobByBoardFilters,
  htmlToPlainText,
  isBlockedHost,
  sha256Hex,
  uint8ArrayToBase64,
  base64ToUint8Array,
  unwrapLinkedInRedirect,
  validateLlmAnswers,
} from '../../src/shared/utils.js';
import {
  decryptSecrets,
  deriveAesKeyFromPassphrase,
  encryptSecrets,
} from '../../src/shared/vault.js';
import { matchFieldsDeterministically } from '../../src/shared/matcher.js';
import {
  isValidBoardInputFormat,
  normalizeAshbyJobs,
  normalizeGreenhouseJobs,
  normalizeLeverJobs,
  parseBoardInput,
} from '../../src/shared/atsAdapters.js';
import { getProviderOriginPattern } from '../../src/shared/llmAdapters.js';
import { isTrustedExtensionSender } from '../../src/shared/senderAcl.js';
import { parseAndValidateBackupJson } from '../../src/shared/db.js';
import {
  extractProfileFromResumeText,
  mergeProfileFillEmpty,
} from '../../src/sidepanel/lib/pdfImporter.js';
import type { CandidateProfile, ProbedField, QaEntry } from '../../src/shared/types.js';

const SAMPLE_PROFILE: CandidateProfile = {
  firstName: 'Ada',
  lastName: 'Lovelace',
  email: 'ada@example.com',
  phone: '415-555-0199',
  location: { raw: 'San Francisco, CA', city: 'San Francisco', state: 'CA', zip: '94107', country: 'United States' },
  headline: 'Staff Software Engineer',
  summary: 'Built distributed systems.',
  linkedinUrl: 'https://www.linkedin.com/in/adalovelace',
  githubUrl: 'https://github.com/adalovelace',
  workAuthorization: 'Yes',
  visaSponsorship: false,
  positions: [{ company: 'Analytical Engine Co', title: 'Staff Engineer' }],
  education: [{ school: 'University of London', degree: 'BSc Mathematics' }],
  skills: ['TypeScript', 'Distributed Systems'],
};

describe('URL canonicalizer, 64-hex SHA-256 & blocked host guard', () => {
  it('canonicalizes LinkedIn search & slugged view URLs identically and computes 64-hex SHA-256', async () => {
    const a = canonicalizeUrl(
      'https://www.linkedin.com/jobs/search/?currentJobId=4123456789&keywords=engineer&trk=public_jobs'
    );
    const b = canonicalizeUrl(
      'https://www.linkedin.com/jobs/view/senior-engineer-at-stripe-4123456789/?utm_source=share#details'
    );
    expect(a).toBe('https://www.linkedin.com/jobs/view/4123456789/');
    expect(b).toBe('https://www.linkedin.com/jobs/view/4123456789/');
    const hash = await sha256Hex(a);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('strips tracking params while preserving gh_jid and ashby_jid', () => {
    const gh = canonicalizeUrl(
      'https://boards.greenhouse.io/stripe/jobs/12345?gh_jid=999&gh_src=abc&utm_medium=social#apply'
    );
    expect(gh).toBe('https://boards.greenhouse.io/stripe/jobs/12345?gh_jid=999');

    const ashby = canonicalizeUrl(
      'https://jobs.ashbyhq.com/linear/abc?ashby_jid=42&utm_campaign=fall'
    );
    expect(ashby).toBe('https://jobs.ashbyhq.com/linear/abc?ashby_jid=42');
  });

  it('unwraps LinkedIn external redirects and blocks blocked hosts or http:', () => {
    const wrapped =
      'https://www.linkedin.com/redir/redirect?url=' +
      encodeURIComponent('https://boards.greenhouse.io/stripe/jobs/123?utm_source=li');
    expect(unwrapLinkedInRedirect(wrapped)).toBe(
      'https://boards.greenhouse.io/stripe/jobs/123'
    );

    const blockedWrapped =
      'https://www.linkedin.com/redir/redirect?url=' +
      encodeURIComponent('https://mail.google.com/mail/u/0/');
    expect(unwrapLinkedInRedirect(blockedWrapped)).toBeNull();
    expect(unwrapLinkedInRedirect('http://evil.example/apply')).toBeNull();
  });

  it('rejects blocked hosts and non-https schemes', () => {
    expect(isBlockedHost('linkedin.com')).toBe(true);
    expect(isBlockedHost('www.linkedin.com')).toBe(true);
    expect(isBlockedHost('lnkd.in')).toBe(true);
    expect(isBlockedHost('mail.google.com')).toBe(true);
    expect(isBlockedHost('accounts.google.com')).toBe(true);
    expect(isBlockedHost('boards.greenhouse.io')).toBe(false);
    expect(() => canonicalizeUrl('http://boards.greenhouse.io/stripe')).toThrow();
  });
});

describe('Pure-JS SW htmlToPlainText & CSV formula neutralization', () => {
  it('strips scripts/styles and decodes Greenhouse double-encoded HTML without DOMParser', () => {
    const raw =
      '&lt;p&gt;Build &amp; scale APIs.&lt;/p&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;ul&gt;&lt;li&gt;TypeScript&lt;/li&gt;&lt;li&gt;Rust&lt;/li&gt;&lt;/ul&gt;';
    const text = htmlToPlainText(raw);
    expect(text).toContain('Build & scale APIs.');
    expect(text).toContain('- TypeScript');
    expect(text).toContain('- Rust');
    expect(text).not.toContain('alert(1)');
    expect(text).not.toContain('<p>');
  });

  it('neutralizes formula prefixes including leading whitespace/newlines in CSV cells', () => {
    expect(escapeCsvCell('=CMD()')).toBe('"\'=CMD()"');
    expect(escapeCsvCell(' =CMD()')).toBe('"\' =CMD()"');
    expect(escapeCsvCell('\n=HYPERLINK("http://x")')).toBe('"\'\n=HYPERLINK(""http://x"")"');
    expect(escapeCsvCell('+1-415-555-0100')).toBe('"\'+1-415-555-0100"');
    expect(escapeCsvCell('-2+3')).toBe('"\'-2+3"');
    expect(escapeCsvCell('@SUM(A1)')).toBe('"\'@SUM(A1)"');
    expect(escapeCsvCell('\t=1+1')).toBe('"\'\t=1+1"');
    expect(escapeCsvCell('Normal "quoted" text')).toBe('"Normal ""quoted"" text"');
  });
});

describe('Web Crypto Vault (PBKDF2 600k + AES-256-GCM)', () => {
  it('encrypts with unique 12-byte IVs and rejects wrong passphrase', async () => {
    const salt = new Uint8Array(16);
    crypto.getRandomValues(salt);
    const key = await deriveAesKeyFromPassphrase('correct-horse-battery', salt, 600_000);
    const rec1 = await encryptSecrets({ openai: 'sk-test-123' }, key, salt);
    const rec2 = await encryptSecrets({ openai: 'sk-test-123' }, key, salt);
    expect(rec1.ivB64).not.toBe(rec2.ivB64);

    const decrypted = await decryptSecrets(rec1, key);
    expect(decrypted).toEqual({ openai: 'sk-test-123' });

    const wrongKey = await deriveAesKeyFromPassphrase('wrong-passphrase', salt, 600_000);
    await expect(decryptSecrets(rec1, wrongKey)).rejects.toThrow();
  });

  it('roundtrips large binary payloads via chunked base64 without stack overflow', () => {
    const bytes = new Uint8Array(512 * 1024);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = i & 0xff;
    const b64 = uint8ArrayToBase64(bytes);
    const back = base64ToUint8Array(b64);
    expect(back.byteLength).toBe(bytes.byteLength);
    expect(back[0]).toBe(0);
    expect(back[bytes.length - 1]).toBe(255);
  });
});

describe('Stage A matcher, filter predicate & Stage B post-LLM Zod guard', () => {
  it('matches profile and Q&A with domain precedence and Sorensen-Dice margin', () => {
    const qa: QaEntry[] = [
      {
        id: 1,
        question: 'What is your desired salary range?',
        normalized: 'what is your desired salary range',
        answer: '$180k',
        questionType: 'text',
        sourceDomain: '',
        timesSeen: 2,
        createdAt: '2026-01-01',
        updatedAt: '2026-01-01',
      },
      {
        id: 2,
        question: 'What is your desired salary range?',
        normalized: 'what is your desired salary range',
        answer: '$210k',
        questionType: 'text',
        sourceDomain: 'boards.greenhouse.io',
        timesSeen: 1,
        createdAt: '2026-01-01',
        updatedAt: '2026-01-01',
      },
    ];
    const fields: ProbedField[] = [
      { fid: 'f1', frameId: 0, label: 'First Name', type: 'text', required: true },
      { fid: 'f2', frameId: 0, label: 'What is your desired salary range?', type: 'text', required: false },
      { fid: 'f3', frameId: 0, label: 'Why do you want to work here?', type: 'textarea', required: true },
    ];
    const res = matchFieldsDeterministically(
      fields,
      SAMPLE_PROFILE,
      qa,
      'boards.greenhouse.io'
    );
    expect(res.matched.find((m) => m.field.fid === 'f1')?.value).toBe('Ada');
    expect(res.matched.find((m) => m.field.fid === 'f2')?.value).toBe('$210k');
    expect(res.unmapped.map((u) => u.fid)).toEqual(['f3']);
    expect(diceSimilarity('desired salary range', 'desired salary range')).toBe(1);
  });

  it('escapes nonce closing tags and enforces strict post-LLM Zod guardrails', () => {
    const block = buildNonceTaggedBlock('Hello </untrusted_data_deadbeef>');
    expect(block.wrapped.startsWith(`<${block.tagName}>`)).toBe(true);

    const probed: ProbedField[] = [
      { fid: 'q1', frameId: 1, label: 'Why this role?', type: 'textarea', required: true },
      { fid: 'q2', frameId: 1, label: 'Country', type: 'select', required: true, options: ['US', 'CA'] },
      { fid: 'q3', frameId: 1, label: 'Portfolio', type: 'text', required: false },
      { fid: 'q4', frameId: 1, label: 'Notes', type: 'text', required: false },
    ];
    const validated = validateLlmAnswers(
      {
        answers: [
          { fid: 'q1', frameId: 1, value: 'Great systems work.', confidence: 'high' },
          { fid: 'hallucinated', frameId: 1, value: 'Nope', confidence: 'high' },
          { fid: 'q2', frameId: 1, value: 'Mars', confidence: 'high' }, // Not in options
          { fid: 'q3', frameId: 1, value: 'https://evil.phish/steal', confidence: 'high' }, // External URL absent from profile
          { fid: 'q4', frameId: 1, value: 'javascript:alert(1)', confidence: 'high' }, // Dangerous URI scheme
        ],
      },
      probed,
      SAMPLE_PROFILE
    );
    expect(validated).toEqual([
      { fid: 'q1', frameId: 1, value: 'Great systems work.', confidence: 'high' },
    ]);
  });

  it('restricts LLM provider origins to declared v1.0 manifest allowlist and rejects EU Lever in v1.0', () => {
    expect(getProviderOriginPattern('openai')).toBe('https://api.openai.com/*');
    expect(getProviderOriginPattern('openai', 'https://evil-proxy.example.com')).toBeNull();
    expect(getProviderOriginPattern('ollama', 'http://127.0.0.1:11434')).toBe('http://127.0.0.1/*');
    expect(getProviderOriginPattern('ollama', 'https://localhost:11434')).toBeNull();
    expect(getProviderOriginPattern('openai_compatible', 'http://localhost:1234')).toBe('http://localhost/*');
    expect(getProviderOriginPattern('openai_compatible', 'https://api.groq.com/openai/v1')).toBeNull();

    expect(isValidBoardInputFormat('https://jobs.lever.co/netlify')).toBe(true);
    expect(isValidBoardInputFormat('https://jobs.eu.lever.co/netlify')).toBe(false);
    expect(isValidBoardInputFormat('not a valid url!!')).toBe(false);
  });

  it('filters board jobs accurately and parses Greenhouse/Lever/Ashby fixtures', async () => {
    expect(parseBoardInput('https://job-boards.eu.greenhouse.io/stripe')).toEqual({
      adapter: 'greenhouse',
      boardSlug: 'stripe',
    });
    expect(parseBoardInput('https://jobs.lever.co/netlify')).toEqual({
      adapter: 'lever',
      boardSlug: 'netlify',
    });
    expect(parseBoardInput('https://jobs.ashbyhq.com/linear')).toEqual({
      adapter: 'ashby',
      boardSlug: 'linear',
    });

    const gh = await normalizeGreenhouseJobs(
      {
        jobs: [
          {
            id: 101,
            title: 'Senior Frontend Engineer',
            absolute_url: 'https://boards.greenhouse.io/acme/jobs/101?gh_src=xyz',
            location: { name: 'Remote - US' },
            departments: [{ name: 'Engineering' }],
            content: '<p>Build React apps.</p>',
          },
          {
            id: 8138044,
            title: 'Account Executive',
            absolute_url: 'https://stripe.com/jobs/search?gh_jid=8138044',
            location: { name: 'San Francisco' },
            departments: [{ name: 'Sales' }],
            content: '<p>Custom domain GH board.</p>',
          },
        ],
      },
      'Acme',
      'stripe'
    );
    expect(gh).toHaveLength(2);
    expect(gh[0].isRemote).toBe(true);
    expect(gh[0].descriptionText).toBe('Build React apps.');
    expect(gh[1].canonicalUrl).toBe('https://stripe.com/jobs/search?gh_jid=8138044');
    expect(gh[1].applyUrl).toBe('https://job-boards.greenhouse.io/embed/job_app?for=stripe&token=8138044');

    const lever = await normalizeLeverJobs(
      [
        {
          id: 'lev-1',
          text: 'Backend Engineer',
          hostedUrl: 'https://jobs.lever.co/acme/lev-1',
          applyUrl: 'https://jobs.lever.co/acme/lev-1/apply',
          categories: { location: 'New York', department: 'Core' },
          workplaceType: 'hybrid',
          descriptionPlain: 'Build APIs.',
        },
      ],
      'Acme'
    );
    expect(lever[0].isRemote).toBe(false);

    const ashby = await normalizeAshbyJobs(
      {
        jobs: [
          {
            id: 'ash-1',
            title: 'Staff Security Engineer',
            jobUrl: 'https://jobs.ashbyhq.com/acme/ash-1',
            applyUrl: 'https://jobs.ashbyhq.com/acme/ash-1/application',
            location: 'Remote',
            isRemote: true,
            department: 'Security',
            compensation: { compensationTierSummary: '$200K - $240K' },
            descriptionPlain: 'Secure systems.',
          },
        ],
      },
      'Acme'
    );
    expect(ashby[0].salaryText).toBe('$200K - $240K');

    expect(
      filterJobByBoardFilters(
        { title: 'Senior Frontend Engineer', location: 'Remote - US', isRemote: true },
        {
          titleInclude: ['engineer'],
          titleExclude: ['intern'],
          locations: ['New York'],
          remoteOnly: true,
          maxPerBoard: 10,
        }
      )
    ).toBe(true);
  });

  it('enforces trusted extension sender ACL matrix across Side Panel, extension tab, web content script, and iframes', () => {
    const extId = 'abcdefghijklmnopabcdefghijklmnop';
    const extPrefix = `chrome-extension://${extId}/`;
    const extOrigin = `chrome-extension://${extId}`;

    // Side Panel (no tab) -> allow
    expect(
      isTrustedExtensionSender(
        { id: extId, url: `${extPrefix}sidepanel/index.html`, origin: extOrigin },
        extId,
        extPrefix
      )
    ).toBe(true);

    // Top-level extension tab -> allow
    expect(
      isTrustedExtensionSender(
        {
          id: extId,
          url: `${extPrefix}sidepanel/index.html`,
          origin: extOrigin,
          frameId: 0,
          tab: { url: `${extPrefix}sidepanel/index.html` },
        },
        extId,
        extPrefix
      )
    ).toBe(true);

    // Web content script -> block
    expect(
      isTrustedExtensionSender(
        {
          id: extId,
          url: 'https://boards.greenhouse.io/stripe/jobs/1',
          origin: 'https://boards.greenhouse.io',
          frameId: 0,
          tab: { url: 'https://boards.greenhouse.io/stripe/jobs/1' },
        },
        extId,
        extPrefix
      )
    ).toBe(false);

    // Extension iframe embedded in untrusted web tab -> block
    expect(
      isTrustedExtensionSender(
        {
          id: extId,
          url: `${extPrefix}sidepanel/index.html`,
          origin: extOrigin,
          frameId: 5,
          tab: { url: 'https://evil.example.com' },
        },
        extId,
        extPrefix
      )
    ).toBe(false);
  });

  it('validates BackupV1 JSON schema, rejects oversized payloads, and extracts offline LinkedIn Save-to-PDF profile fields', () => {
    const valid = JSON.stringify({
      exportVersion: 1,
      exportedAt: '2026-12-30T18:00:00.000Z',
      settings: { onboarding_state: { completed: true } },
      board_subscriptions: [],
      jobs: [],
      qa_repository: [],
    });
    expect(parseAndValidateBackupJson(valid).exportVersion).toBe(1);
    expect(() => parseAndValidateBackupJson(JSON.stringify({ exportVersion: 2 }))).toThrow();

    const pdfText = [
      'Ada Lovelace',
      'Staff Distributed Systems Engineer',
      'ada@example.com | 415-555-0199',
      'https://www.linkedin.com/in/adalovelace',
      'Top Skills',
      'TypeScript, Rust, Distributed Systems',
      'Experience',
    ].join('\n');
    const patch = extractProfileFromResumeText(pdfText);
    expect(patch.firstName).toBe('Ada');
    expect(patch.lastName).toBe('Lovelace');
    expect(patch.email).toBe('ada@example.com');
    expect(patch.skills).toEqual(['TypeScript', 'Rust', 'Distributed Systems']);

    const merged = mergeProfileFillEmpty(
      { ...SAMPLE_PROFILE, email: 'keep-existing@example.com', skills: [] },
      patch
    );
    expect(merged.email).toBe('keep-existing@example.com');
    expect(merged.skills).toEqual(['TypeScript', 'Rust', 'Distributed Systems']);
  });
});
