import type { CapturedJobPayload } from '../shared/types.js';
import {
  canonicalizeUrl,
  detectAtsPlatform,
  extractLinkedInJobId,
  matchesHostSuffix,
  unwrapLinkedInRedirect,
} from '../shared/utils.js';

function firstText(selectors: string[], root: ParentNode = document): string {
  for (const sel of selectors) {
    const el = root.querySelector(sel);
    const txt = el?.textContent?.replace(/\s+/g, ' ').trim();
    if (txt) return txt;
  }
  return '';
}

function parseJsonLdJobPosting(): Partial<CapturedJobPayload> | null {
  const scripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
  for (const script of scripts) {
    try {
      const parsed = JSON.parse(script.textContent || '');
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (item?.['@type'] === 'JobPosting') {
          const company =
            typeof item.hiringOrganization?.name === 'string'
              ? item.hiringOrganization.name.trim()
              : '';
          const loc =
            item.jobLocation?.address?.addressLocality ||
            item.jobLocation?.address?.addressRegion ||
            '';
          return {
            title: typeof item.title === 'string' ? item.title.trim() : '',
            company,
            location: typeof loc === 'string' ? loc.trim() : '',
            descriptionText:
              typeof item.description === 'string'
                ? item.description.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
                : '',
          };
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }
  return null;
}

export default function captureCurrentPage(): CapturedJobPayload | null {
  const href = window.location.href;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(href);
  } catch {
    return null;
  }

  const host = parsedUrl.hostname.toLowerCase();
  const isLinkedInFixture =
    __LANGHIRE_E2E__ && Boolean(document.querySelector('[data-langhire-fixture="linkedin"]'));
  const isLinkedInLike = matchesHostSuffix(host, ['linkedin.com']) || isLinkedInFixture;

  if (isLinkedInLike) {
    const jobId = extractLinkedInJobId(parsedUrl);
    const canonicalUrl = jobId
      ? `https://www.linkedin.com/jobs/view/${jobId}/`
      : canonicalizeUrl(href, __LANGHIRE_E2E__);

    const topCard =
      document.querySelector(
        '.job-details-jobs-unified-top-card__container--two-pane, .jobs-unified-top-card, [data-test-top-card], .top-card-layout, [data-job-id]'
      ) ?? document;

    let title = firstText(
      [
        '.job-details-jobs-unified-top-card__job-title h1',
        '.job-details-jobs-unified-top-card__job-title',
        '.t-24.t-bold',
        'main h1',
        'h1',
      ],
      topCard
    );

    let company = firstText(
      [
        '.job-details-jobs-unified-top-card__company-name a',
        '.job-details-jobs-unified-top-card__company-name',
        '.topcard__org-name-link',
        '[data-test-company-name]',
      ],
      topCard
    );

    if (!title || !company) {
      const ogTitle =
        document.querySelector('meta[property="og:title"]')?.getAttribute('content') ||
        document.title;
      const cleaned = ogTitle.replace(/\s*\|\s*LinkedIn.*$/i, '').trim();
      const parts = cleaned.split(/\s+[-|]\s+/);
      if (!title && parts[0]) title = parts[0].trim();
      if (!company && parts[1]) company = parts[1].trim();
    }

    let location = firstText(
      [
        '.job-details-jobs-unified-top-card__primary-description-container .tvm__text',
        '.job-details-jobs-unified-top-card__bullet',
        '.topcard__flavor--bullet',
        '[data-test-job-location]',
      ],
      topCard
    );

    let descriptionEl: Element | null = document.querySelector(
      '.jobs-description__content, .jobs-box__html-content, #job-details, [data-test-job-description]'
    );
    if (!descriptionEl) {
      const aboutHeading = Array.from(document.querySelectorAll('h2, h3')).find((h) =>
        /^about the job$/i.test((h.textContent || '').replace(/\s+/g, ' ').trim())
      );
      if (aboutHeading) {
        let candidate: Element | null = aboutHeading.parentElement;
        while (candidate && candidate !== document.body) {
          const len = (candidate.textContent || '').trim().length;
          if (len >= 120) {
            descriptionEl = candidate;
            break;
          }
          candidate = candidate.parentElement;
        }
      }
    }
    const descriptionText = (descriptionEl?.textContent || '')
      .replace(/^\s*About the job\s*/i, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, 15000);

    if (!location) {
      const metaRe =
        /·\s*(reposted|\d+\s+(minute|hour|day|week|month)|over\s+\d+|be an early)/i;
      const metaCandidates = Array.from(document.querySelectorAll('p, span, div'))
        .filter((el) => {
          if (descriptionEl && descriptionEl.contains(el)) return false;
          const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
          if (txt.length <= 10 || txt.length >= 180 || !metaRe.test(txt)) return false;
          // Exclude container wrappers whose own child already holds the metadata line
          return !Array.from(el.children).some((child) =>
            metaRe.test((child.textContent || '').replace(/\s+/g, ' ').trim())
          );
        })
        .sort(
          (a, b) =>
            (a.textContent || '').trim().length - (b.textContent || '').trim().length
        );
      for (const el of metaCandidates) {
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        const firstSeg = txt.split(/\s*·\s*/)[0]?.trim() || '';
        if (firstSeg && firstSeg.length <= 80 && !/applicants|ago|reposted/i.test(firstSeg)) {
          location = firstSeg;
          break;
        }
      }
    }

    // Extract applyUrl strictly from top-card Apply button container (never JD body links)
    let applyUrl: string | null = null;
    const applyContainers: Element[] = [
      ...Array.from(
        topCard.querySelectorAll(
          '.jobs-apply-button--top-card a[href], a.jobs-apply-button[href], [data-test-top-card-apply] a[href], a[data-test-top-card-apply][href]'
        )
      ),
      ...Array.from(
        document.querySelectorAll(
          'a[aria-label*="Apply on company website" i][href], a[aria-label*="Apply on " i][href]'
        )
      ),
    ];
    for (const anchor of applyContainers) {
      if (descriptionEl && descriptionEl.contains(anchor)) continue;
      const aria = anchor.getAttribute('aria-label') || '';
      const text = anchor.textContent || '';
      if (/easy apply/i.test(aria) || /easy apply/i.test(text)) continue;
      const candidateHref = (anchor as HTMLAnchorElement).href;
      if (!candidateHref) continue;
      const unwrapped = unwrapLinkedInRedirect(candidateHref);
      if (unwrapped) {
        applyUrl = unwrapped;
        break;
      }
    }

    const atsPlatform = applyUrl ? detectAtsPlatform(applyUrl) : 'linkedin_reference';
    const isPartial = !title || !company;

    return {
      canonicalUrl,
      applyUrl,
      atsPlatform,
      title,
      company,
      location,
      descriptionText,
      isPartial,
    };
  }

  let canonicalUrl: string;
  try {
    canonicalUrl = canonicalizeUrl(href, __LANGHIRE_E2E__);
  } catch {
    return null;
  }

  const ld = parseJsonLdJobPosting();
  const title =
    ld?.title ||
    firstText(['h1', '[data-qa="posting-name"]', '.app-title']) ||
    document.title.trim();
  const company =
    ld?.company ||
    document
      .querySelector('meta[property="og:site_name"]')
      ?.getAttribute('content')
      ?.trim() ||
    host.replace(/^www\./, '');
  const location =
    ld?.location ||
    firstText(['.location', '[data-qa="posting-location"]', '[itemprop="jobLocation"]']);
  const mainEl = document.querySelector('main, article, #content, .content') ?? document.body;
  const descriptionText =
    ld?.descriptionText ||
    (mainEl?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 15000);

  return {
    canonicalUrl,
    applyUrl: canonicalUrl,
    atsPlatform: detectAtsPlatform(canonicalUrl),
    title,
    company,
    location,
    descriptionText,
    isPartial: !title || !company,
  };
}
