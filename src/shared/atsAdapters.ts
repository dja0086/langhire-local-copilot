import type { BoardAdapter, BoardFilters, JobRecord } from './types.js';
import {
  canonicalizeUrl,
  detectAtsPlatform,
  filterJobByBoardFilters,
  htmlToPlainText,
  isBlockedHost,
  sha256Hex,
} from './utils.js';

export const FETCH_TIMEOUT_MS = 15_000;
export const MAX_RESPONSE_BYTES = 15 * 1024 * 1024;
const SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,99}$/i;

export interface ParsedBoardRef {
  adapter: BoardAdapter;
  boardSlug: string;
}

export interface NormalizedBoardJob {
  canonicalUrl: string;
  urlHash: string;
  externalId: string;
  applyUrl: string;
  atsPlatform: BoardAdapter;
  title: string;
  company: string;
  location: string;
  isRemote: boolean | null;
  department: string | null;
  salaryText: string | null;
  descriptionText: string;
}

export function parseBoardInput(input: string): ParsedBoardRef | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      const firstSeg = parsed.pathname.split('/').filter(Boolean)[0];
      if (!firstSeg || !SLUG_REGEX.test(firstSeg)) return null;

      if (
        host === 'boards.greenhouse.io' ||
        host === 'job-boards.greenhouse.io' ||
        host === 'boards.eu.greenhouse.io' ||
        host === 'job-boards.eu.greenhouse.io'
      ) {
        return { adapter: 'greenhouse', boardSlug: firstSeg.toLowerCase() };
      }
      if (host === 'jobs.lever.co') {
        return { adapter: 'lever', boardSlug: firstSeg.toLowerCase() };
      }
      if (host === 'jobs.eu.lever.co') {
        // EU Lever API (api.eu.lever.co) is deferred to v1.1
        return null;
      }
      if (host === 'jobs.ashbyhq.com') {
        return { adapter: 'ashby', boardSlug: firstSeg };
      }
      return null;
    } catch {
      return null;
    }
  }

  return null;
}

export function boardApiUrl(adapter: BoardAdapter, slug: string): string {
  const encoded = encodeURIComponent(slug);
  switch (adapter) {
    case 'greenhouse':
      return `https://boards-api.greenhouse.io/v1/boards/${encoded}/jobs?content=true`;
    case 'lever':
      return `https://api.lever.co/v0/postings/${encoded}?mode=json`;
    case 'ashby':
      return `https://api.ashbyhq.com/posting-api/job-board/${encoded}`;
  }
}

export class RateLimitError extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super(`Rate limited (429), retry after ${retryAfterSeconds}s`);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

async function fetchJsonWithLimits(url: string): Promise<unknown> {
  const attempt = async (): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      return await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  let res = await attempt();
  if (res.status === 429) {
    const ra = Number(res.headers.get('retry-after') ?? '10');
    if (Number.isFinite(ra) && ra <= 2) {
      await new Promise((r) => setTimeout(r, Math.max(250, ra * 1000)));
      res = await attempt();
    } else {
      throw new RateLimitError(Number.isFinite(ra) ? ra : 30);
    }
  } else if (res.status >= 500 && res.status <= 504) {
    await new Promise((r) => setTimeout(r, 1000));
    res = await attempt();
  }

  if (res.status === 429) {
    const ra = Number(res.headers.get('retry-after') ?? '30');
    throw new RateLimitError(Number.isFinite(ra) ? ra : 30);
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }

  const contentLength = Number(res.headers.get('content-length') ?? '0');
  if (contentLength > MAX_RESPONSE_BYTES) {
    throw new Error(`Response exceeds 15 MB cap (${contentLength} bytes)`);
  }

  const text = await res.text();
  if (text.length > MAX_RESPONSE_BYTES) {
    throw new Error(`Response text exceeds 15 MB cap`);
  }
  return JSON.parse(text);
}

export async function normalizeGreenhouseJobs(
  raw: unknown,
  displayName: string,
  boardSlug?: string
): Promise<NormalizedBoardJob[]> {
  const data = raw as { jobs?: Array<Record<string, unknown>> };
  const items = Array.isArray(data?.jobs) ? data.jobs : [];
  const results: NormalizedBoardJob[] = [];

  for (const item of items) {
    const rawUrl = typeof item.absolute_url === 'string' ? item.absolute_url : '';
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    if (!rawUrl || !title) continue;

    let canonicalUrl: string;
    try {
      canonicalUrl = canonicalizeUrl(rawUrl);
    } catch {
      continue;
    }

    const externalId = String(item.id ?? canonicalUrl);
    const parsedHost = new URL(canonicalUrl).hostname.toLowerCase();
    if (isBlockedHost(parsedHost)) continue;
    const isNumericId = /^\d+$/.test(externalId);
    // Custom-domain Greenhouse boards (e.g. stripe.com?gh_jid=...) redirect hosted job URLs back to
    // the company site, while job-boards.greenhouse.io/embed/job_app?for=<slug>&token=<id> serves HTTP 200
    // directly under our narrow *.greenhouse.io optional_host_permissions.
    const applyUrl =
      parsedHost === 'greenhouse.io' || parsedHost.endsWith('.greenhouse.io') || !boardSlug || !isNumericId
        ? canonicalUrl
        : `https://job-boards.greenhouse.io/embed/job_app?for=${encodeURIComponent(boardSlug)}&token=${encodeURIComponent(externalId)}`;

    const locObj = item.location as { name?: string } | undefined;
    const location = typeof locObj?.name === 'string' ? locObj.name.trim() : '';
    const departments = Array.isArray(item.departments)
      ? (item.departments as Array<{ name?: string }>)
      : [];
    const department =
      typeof departments[0]?.name === 'string' ? departments[0].name.trim() : null;
    const content = typeof item.content === 'string' ? item.content : '';

    results.push({
      canonicalUrl,
      urlHash: await sha256Hex(canonicalUrl),
      externalId,
      applyUrl,
      atsPlatform: 'greenhouse',
      title,
      company: displayName,
      location,
      isRemote: /remote/i.test(location),
      department,
      salaryText: null,
      descriptionText: htmlToPlainText(content),
    });
  }
  return results;
}

export async function normalizeLeverJobs(
  raw: unknown,
  displayName: string
): Promise<NormalizedBoardJob[]> {
  const items = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
  const results: NormalizedBoardJob[] = [];

  for (const item of items) {
    const rawHosted = typeof item.hostedUrl === 'string' ? item.hostedUrl : '';
    const rawApply = typeof item.applyUrl === 'string' ? item.applyUrl : rawHosted;
    const title = typeof item.text === 'string' ? item.text.trim() : '';
    if (!rawHosted || !title) continue;

    let canonicalUrl: string;
    let applyUrl: string;
    try {
      canonicalUrl = canonicalizeUrl(rawHosted);
      if (isBlockedHost(new URL(canonicalUrl).hostname)) continue;
      const candApply = canonicalizeUrl(rawApply);
      applyUrl = isBlockedHost(new URL(candApply).hostname) ? canonicalUrl : candApply;
    } catch {
      continue;
    }

    const categories = (item.categories ?? {}) as {
      location?: string;
      department?: string;
    };
    const location = typeof categories.location === 'string' ? categories.location.trim() : '';
    const department =
      typeof categories.department === 'string' ? categories.department.trim() : null;
    const workplaceType =
      typeof item.workplaceType === 'string' ? item.workplaceType.toLowerCase() : '';
    const isRemote =
      workplaceType === 'remote' ? true : /remote/i.test(location);

    const parts: string[] = [];
    if (typeof item.descriptionPlain === 'string' && item.descriptionPlain.trim()) {
      parts.push(item.descriptionPlain.trim());
    } else if (typeof item.description === 'string') {
      parts.push(htmlToPlainText(item.description));
    }
    if (Array.isArray(item.lists)) {
      for (const l of item.lists as Array<{ text?: string; content?: string }>) {
        if (l.text) parts.push(l.text.trim());
        if (l.content) parts.push(htmlToPlainText(l.content));
      }
    }
    if (typeof item.additionalPlain === 'string' && item.additionalPlain.trim()) {
      parts.push(item.additionalPlain.trim());
    }

    results.push({
      canonicalUrl,
      urlHash: await sha256Hex(canonicalUrl),
      externalId: String(item.id ?? canonicalUrl),
      applyUrl,
      atsPlatform: 'lever',
      title,
      company: displayName,
      location,
      isRemote,
      department,
      salaryText: null,
      descriptionText: parts.join('\n\n').trim(),
    });
  }
  return results;
}

export async function normalizeAshbyJobs(
  raw: unknown,
  displayName: string
): Promise<NormalizedBoardJob[]> {
  const data = raw as { jobs?: Array<Record<string, unknown>> };
  const items = Array.isArray(data?.jobs) ? data.jobs : [];
  const results: NormalizedBoardJob[] = [];

  for (const item of items) {
    const rawJobUrl = typeof item.jobUrl === 'string' ? item.jobUrl : '';
    const rawApplyUrl = typeof item.applyUrl === 'string' ? item.applyUrl : rawJobUrl;
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    if (!rawJobUrl || !title) continue;

    let canonicalUrl: string;
    let applyUrl: string;
    try {
      canonicalUrl = canonicalizeUrl(rawJobUrl);
      if (isBlockedHost(new URL(canonicalUrl).hostname)) continue;
      const candApply = canonicalizeUrl(rawApplyUrl);
      applyUrl = isBlockedHost(new URL(candApply).hostname) ? canonicalUrl : candApply;
    } catch {
      continue;
    }

    const location = typeof item.location === 'string' ? item.location.trim() : '';
    const department =
      typeof item.department === 'string' && item.department.trim()
        ? item.department.trim()
        : null;
    const comp = item.compensation as { compensationTierSummary?: string } | undefined;
    const salaryText =
      typeof comp?.compensationTierSummary === 'string' && comp.compensationTierSummary.trim()
        ? comp.compensationTierSummary.trim()
        : null;
    const descPlain =
      typeof item.descriptionPlain === 'string' && item.descriptionPlain.trim()
        ? item.descriptionPlain.trim()
        : typeof item.descriptionHtml === 'string'
        ? htmlToPlainText(item.descriptionHtml)
        : '';

    results.push({
      canonicalUrl,
      urlHash: await sha256Hex(canonicalUrl),
      externalId: String(item.id ?? canonicalUrl),
      applyUrl,
      atsPlatform: 'ashby',
      title,
      company: displayName,
      location,
      isRemote: Boolean(item.isRemote),
      department,
      salaryText,
      descriptionText: descPlain,
    });
  }
  return results;
}

export async function fetchAndFilterBoardJobs(
  adapter: BoardAdapter,
  boardSlug: string,
  displayName: string,
  filters: BoardFilters,
  overrideMaxPerBoard?: number
): Promise<NormalizedBoardJob[]> {
  const raw = await fetchJsonWithLimits(boardApiUrl(adapter, boardSlug));
  let jobs: NormalizedBoardJob[];
  switch (adapter) {
    case 'greenhouse':
      jobs = await normalizeGreenhouseJobs(raw, displayName, boardSlug);
      break;
    case 'lever':
      jobs = await normalizeLeverJobs(raw, displayName);
      break;
    case 'ashby':
      jobs = await normalizeAshbyJobs(raw, displayName);
      break;
  }

  // Filter BEFORE slicing to maxPerBoard
  const filtered = jobs.filter((j) => filterJobByBoardFilters(j, filters));
  const limit = Math.min(200, Math.max(1, overrideMaxPerBoard ?? filters.maxPerBoard ?? 50));
  return filtered.slice(0, limit);
}

export function isValidBoardInputFormat(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) {
    return parseBoardInput(trimmed) !== null;
  }
  return SLUG_REGEX.test(trimmed);
}

export async function probeBoard(
  input: string
): Promise<{
  adapter: BoardAdapter;
  boardSlug: string;
  displayName: string;
  sampleJobCount: number;
} | null> {
  const direct = parseBoardInput(input);
  if (direct) {
    try {
      const raw = await fetchJsonWithLimits(boardApiUrl(direct.adapter, direct.boardSlug));
      const count =
        direct.adapter === 'lever'
          ? Array.isArray(raw)
            ? raw.length
            : 0
          : Array.isArray((raw as { jobs?: unknown[] })?.jobs)
          ? ((raw as { jobs: unknown[] }).jobs).length
          : 0;
      return {
        adapter: direct.adapter,
        boardSlug: direct.boardSlug,
        displayName: formatSlugDisplayName(direct.boardSlug),
        sampleJobCount: count,
      };
    } catch {
      return null;
    }
  }

  // Raw slug fallback: probe Greenhouse -> Lever -> Ashby
  const slug = input.trim();
  if (!SLUG_REGEX.test(slug)) return null;
  for (const adapter of ['greenhouse', 'lever', 'ashby'] as BoardAdapter[]) {
    try {
      const normalizedSlug = adapter === 'ashby' ? slug : slug.toLowerCase();
      const raw = await fetchJsonWithLimits(boardApiUrl(adapter, normalizedSlug));
      const count =
        adapter === 'lever'
          ? Array.isArray(raw)
            ? raw.length
            : 0
          : Array.isArray((raw as { jobs?: unknown[] })?.jobs)
          ? ((raw as { jobs: unknown[] }).jobs).length
          : 0;
      if (count > 0 || (adapter === 'greenhouse' && Array.isArray((raw as { jobs?: unknown[] })?.jobs))) {
        return {
          adapter,
          boardSlug: normalizedSlug,
          displayName: formatSlugDisplayName(normalizedSlug),
          sampleJobCount: count,
        };
      }
    } catch {
      // Try next adapter
    }
  }
  return null;
}

export function formatSlugDisplayName(slug: string): string {
  return slug
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function toJobUpsertRecord(
  job: NormalizedBoardJob,
  subscriptionId: number
): Omit<JobRecord, 'id' | 'status' | 'resumeId' | 'collectedAt' | 'appliedAt' | 'updatedAt'> {
  return {
    canonicalUrl: job.canonicalUrl,
    urlHash: job.urlHash,
    source: job.atsPlatform,
    subscriptionId,
    externalId: job.externalId,
    applyUrl: job.applyUrl,
    atsPlatform: detectAtsPlatform(job.applyUrl),
    title: job.title,
    company: job.company,
    location: job.location,
    isRemote: job.isRemote,
    department: job.department,
    salaryText: job.salaryText,
    descriptionText: job.descriptionText,
  };
}
