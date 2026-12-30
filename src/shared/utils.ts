import { Parser } from 'htmlparser2';
import { decodeHTML } from 'entities';
import { z } from 'zod';
import type {
  AtsPlatform,
  BoardFilters,
  CandidateProfile,
  ProbedField,
} from './types.js';
import type { LlmSuggestionAnswer } from './messages.js';

export const NON_AUTOMATABLE_HOSTS = [
  'linkedin.com',
  'lnkd.in',
  'mail.google.com',
  'accounts.google.com',
] as const;

export const EMBEDDED_ATS_SUFFIXES = [
  'greenhouse.io',
  'lever.co',
  'ashbyhq.com',
] as const;

export const KNOWN_ATS_SUFFIXES = [
  'greenhouse.io',
  'lever.co',
  'ashbyhq.com',
  'myworkdayjobs.com',
  'icims.com',
  'smartrecruiters.com',
] as const;

const TRACKING_PARAM_PREFIXES = ['utm_'];
const TRACKING_PARAMS = new Set([
  'trk',
  'refid',
  'trackingid',
  'ebp',
  'gh_src',
  'lever-source',
  'fbclid',
  'gclid',
]);

export function matchesHostSuffix(host: string, suffixes: readonly string[]): boolean {
  const lower = host.toLowerCase().replace(/\.$/, '');
  return suffixes.some((d) => lower === d || lower.endsWith('.' + d));
}

export function isBlockedHost(host: string): boolean {
  return matchesHostSuffix(host, NON_AUTOMATABLE_HOSTS);
}

export function isLoopbackHost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1';
}

export function detectAtsPlatform(rawUrl: string): AtsPlatform {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (matchesHostSuffix(host, ['greenhouse.io'])) return 'greenhouse';
    if (matchesHostSuffix(host, ['lever.co'])) return 'lever';
    if (matchesHostSuffix(host, ['ashbyhq.com'])) return 'ashby';
    if (matchesHostSuffix(host, ['myworkdayjobs.com'])) return 'workday';
    if (matchesHostSuffix(host, ['icims.com'])) return 'icims';
    if (matchesHostSuffix(host, ['smartrecruiters.com'])) return 'smartrecruiters';
    if (matchesHostSuffix(host, ['linkedin.com'])) return 'linkedin_reference';
    return 'custom';
  } catch {
    return 'custom';
  }
}

export function extractLinkedInJobId(parsed: URL): string | null {
  const currentJobId = parsed.searchParams.get('currentJobId');
  if (currentJobId && /^\d{5,20}$/.test(currentJobId)) {
    return currentJobId;
  }
  const viewMatch = parsed.pathname.match(/\/jobs\/view\/(?:[^/]*-)?(\d{5,20})\/?$/);
  if (viewMatch) {
    return viewMatch[1];
  }
  return null;
}

export function canonicalizeUrl(raw: string, allowLoopbackHttp = false): string {
  const parsed = new URL(raw.trim());
  const host = parsed.hostname.toLowerCase();
  const isHttps = parsed.protocol === 'https:';
  const isAllowedHttp = allowLoopbackHttp && parsed.protocol === 'http:' && isLoopbackHost(host);

  if (!isHttps && !isAllowedHttp) {
    throw new Error(`Unsupported URL scheme: ${parsed.protocol}`);
  }

  parsed.hash = '';
  parsed.hostname = host;

  // Normalize LinkedIn job URLs into stable /jobs/view/<ID>/ form
  if (matchesHostSuffix(host, ['linkedin.com'])) {
    const jobId = extractLinkedInJobId(parsed);
    if (jobId) {
      return `https://www.linkedin.com/jobs/view/${jobId}/`;
    }
  }

  const keptParams: Array<[string, string]> = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const lowerK = k.toLowerCase();
    if (TRACKING_PARAMS.has(lowerK)) continue;
    if (TRACKING_PARAM_PREFIXES.some((p) => lowerK.startsWith(p))) continue;
    keptParams.push([k, v]);
  }
  keptParams.sort(([a], [b]) => a.localeCompare(b));
  parsed.search = '';
  for (const [k, v] of keptParams) {
    parsed.searchParams.append(k, v);
  }

  return parsed.toString();
}

export function unwrapLinkedInRedirect(rawHref: string): string | null {
  try {
    const parsed = new URL(rawHref);
    let target = parsed;
    if (
      matchesHostSuffix(parsed.hostname, ['linkedin.com']) &&
      parsed.pathname.startsWith('/redir/redirect')
    ) {
      const inner = parsed.searchParams.get('url');
      if (!inner) return null;
      target = new URL(inner);
    }
    if (target.protocol !== 'https:') return null;
    if (isBlockedHost(target.hostname)) return null;
    return canonicalizeUrl(target.toString());
  } catch {
    return null;
  }
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes =
    typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

const BLOCK_TAGS = new Set([
  'p',
  'div',
  'li',
  'ul',
  'ol',
  'br',
  'tr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'section',
  'article',
  'blockquote',
]);
const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg']);

/**
 * Pure-JS HTML to plain text converter safe inside MV3 Service Workers (no DOMParser).
 */
export function htmlToPlainText(html: string): string {
  if (!html) return '';
  // Greenhouse API often double-encodes HTML tags inside content; decode first if needed
  const input = html.includes('&lt;') && !html.includes('<p') && !html.includes('<div')
    ? decodeHTML(html)
    : html;

  const chunks: string[] = [];
  let skipDepth = 0;

  const parser = new Parser(
    {
      onopentag(name) {
        const lower = name.toLowerCase();
        if (SKIP_TAGS.has(lower)) {
          skipDepth += 1;
          return;
        }
        if (skipDepth === 0 && lower === 'br') {
          chunks.push('\n');
        } else if (skipDepth === 0 && lower === 'li') {
          chunks.push('\n- ');
        }
      },
      ontext(text) {
        if (skipDepth === 0) {
          chunks.push(decodeHTML(text));
        }
      },
      onclosetag(name) {
        const lower = name.toLowerCase();
        if (SKIP_TAGS.has(lower)) {
          skipDepth = Math.max(0, skipDepth - 1);
          return;
        }
        if (skipDepth === 0 && BLOCK_TAGS.has(lower) && lower !== 'br') {
          chunks.push('\n');
        }
      },
    },
    { decodeEntities: true }
  );

  parser.write(input);
  parser.end();

  return chunks
    .join('')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export function normalizeQuestion(question: string): string {
  return question
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenizeQuestion(text: string): Set<string> {
  const tokens = normalizeQuestion(text)
    .split(' ')
    .filter((t) => t.length >= 2);
  return new Set(tokens);
}

/**
 * Sorensen-Dice token-set coefficient: 2 * |A intersect B| / (|A| + |B|)
 */
export function diceSimilarity(a: string, b: string): number {
  const setA = tokenizeQuestion(a);
  const setB = tokenizeQuestion(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection += 1;
  }
  return (2 * intersection) / (setA.size + setB.size);
}

export function filterJobByBoardFilters(
  job: { title: string; location: string; isRemote: boolean | null },
  filters: BoardFilters
): boolean {
  const titleLower = job.title.toLowerCase();
  const locLower = job.location.toLowerCase();

  if (
    filters.titleInclude.length > 0 &&
    !filters.titleInclude.some((kw) => titleLower.includes(kw.toLowerCase()))
  ) {
    return false;
  }
  if (
    filters.titleExclude.some((kw) => titleLower.includes(kw.toLowerCase()))
  ) {
    return false;
  }
  if (filters.remoteOnly && job.isRemote !== true) {
    return false;
  }
  if (filters.locations.length > 0) {
    const locMatches = filters.locations.some((loc) =>
      locLower.includes(loc.toLowerCase())
    );
    if (!locMatches && !(filters.remoteOnly && job.isRemote === true)) {
      return false;
    }
  }
  return true;
}

const CSV_FORMULA_PREFIX = /^[\t\r\n ]*[=+\-@]|^[\t\r\n]/;

export function escapeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = CSV_FORMULA_PREFIX.test(raw) ? `'${raw}` : raw;
  const escaped = safe.replace(/"/g, '""');
  return `"${escaped}"`;
}

export function randomHex(byteCount = 8): string {
  const buf = new Uint8Array(byteCount);
  crypto.getRandomValues(buf);
  return Array.from(buf)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function buildNonceTaggedBlock(content: string): {
  tagName: string;
  wrapped: string;
} {
  const nonce = randomHex(8); // 16 hex chars
  const tagName = `untrusted_data_${nonce}`;
  const closePattern = new RegExp(`</${tagName}>`, 'gi');
  const sanitized = content.replace(closePattern, `</${tagName}_escaped>`);
  return {
    tagName,
    wrapped: `<${tagName}>\n${sanitized}\n</${tagName}>`,
  };
}

const RawAnswerSchema = z.object({
  fid: z.string().min(1),
  frameId: z.number().int().min(0),
  value: z.union([z.string(), z.array(z.string())]),
  confidence: z.enum(['high', 'medium', 'low']).default('medium'),
});

export const LlmResponseEnvelopeSchema = z.object({
  answers: z.array(RawAnswerSchema),
});

const URL_REGEX = /https?:\/\/[^\s"'<>]+/gi;
const DANGEROUS_URI_REGEX = /(?:^|[\s"'(<])(?:javascript:|data:|\/\/[^\s"'<>]+)/i;

export function collectAllowedProfileUrls(profile: CandidateProfile): Set<string> {
  const urls = new Set<string>();
  for (const candidate of [
    profile.linkedinUrl,
    profile.githubUrl,
    profile.portfolioUrl,
  ]) {
    if (!candidate) continue;
    try {
      urls.add(new URL(candidate).toString().replace(/\/$/, '').toLowerCase());
    } catch {
      // Ignore invalid user-entered URL
    }
  }
  return urls;
}

/**
 * Deterministic post-LLM guard:
 * - Only probed (fid, frameId) pairs accepted
 * - Max 1500 chars per value
 * - Exact option membership enforced for select/radio controls
 * - Rejects any http(s):// URL not already present in candidate_profile
 */
export function validateLlmAnswers(
  rawJson: unknown,
  probedFields: ProbedField[],
  profile: CandidateProfile
): LlmSuggestionAnswer[] {
  const parsed = LlmResponseEnvelopeSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new Error(`Invalid LLM JSON schema: ${parsed.error.message}`);
  }

  const fieldMap = new Map<string, ProbedField>();
  for (const f of probedFields) {
    fieldMap.set(`${f.frameId}:${f.fid}`, f);
  }

  const allowedUrls = collectAllowedProfileUrls(profile);
  const validated: LlmSuggestionAnswer[] = [];
  const seenKeys = new Set<string>();

  for (const item of parsed.data.answers) {
    const key = `${item.frameId}:${item.fid}`;
    const field = fieldMap.get(key);
    if (!field || seenKeys.has(key)) continue;

    const values = Array.isArray(item.value) ? item.value : [item.value];
    if (values.some((v) => v.length > 1500)) continue;

    // Reject injected or hallucinated URLs / dangerous URI schemes absent from candidate_profile
    let hasDisallowedUrl = false;
    for (const v of values) {
      if (DANGEROUS_URI_REGEX.test(v)) {
        hasDisallowedUrl = true;
        break;
      }
      const matches = v.match(URL_REGEX);
      if (!matches) continue;
      for (const m of matches) {
        const norm = m.replace(/[.,);]+$/, '').replace(/\/$/, '').toLowerCase();
        if (!allowedUrls.has(norm)) {
          hasDisallowedUrl = true;
          break;
        }
      }
      if (hasDisallowedUrl) break;
    }
    if (hasDisallowedUrl) continue;

    // For select / radio controls, require verbatim option match
    if ((field.type === 'select' || field.type === 'radio') && field.options?.length) {
      const optionSet = new Set(field.options);
      if (!values.every((v) => optionSet.has(v))) {
        continue;
      }
    }

    seenKeys.add(key);
    validated.push({
      fid: item.fid,
      frameId: item.frameId,
      value: item.value,
      confidence: item.confidence,
    });
  }

  return validated;
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000; // 32 KB — avoids call-stack overflow from spread
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, i + CHUNK);
    let binary = '';
    for (let j = 0; j < slice.length; j += 1) {
      binary += String.fromCharCode(slice[j]);
    }
    parts.push(binary);
  }
  return btoa(parts.join(''));
}

export function base64ToUint8Array(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}
