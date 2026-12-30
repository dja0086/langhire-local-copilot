import * as pdfjsLib from 'pdfjs-dist';
import type { CandidateProfile } from '../../shared/types.js';

if (typeof chrome !== 'undefined' && chrome.runtime?.getURL) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('assets/pdf.worker.min.mjs');
}

export const MAX_PDF_BYTES = 5 * 1024 * 1024;
export const MAX_PDF_PAGES = 20;
export const MAX_EXTRACTED_CHARS = 50_000;

export interface ParsedResumeResult {
  extractedText: string;
  pageCount: number;
  profilePatch: Partial<CandidateProfile>;
}

/**
 * Pure deterministic parser for resume / LinkedIn "Save to PDF" plain text.
 * Runs 100% locally with zero LLM calls so contact PII never leaves the browser.
 */
export function extractProfileFromResumeText(
  extractedText: string
): Partial<CandidateProfile> {
  const text = extractedText.slice(0, MAX_EXTRACTED_CHARS);
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const email = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0];
  const phone = text.match(/(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}/)?.[0];
  const linkedinUrl = text.match(/https?:\/\/(?:www\.)?linkedin\.com\/in\/[^\s),]+/i)?.[0];
  const githubUrl = text.match(/https?:\/\/(?:www\.)?github\.com\/[^\s),]+/i)?.[0];
  const portfolioMatch = text.match(/https?:\/\/(?!www\.linkedin\.com|linkedin\.com|github\.com)[a-z0-9.-]+\.[a-z]{2,}[^\s),]*/i)?.[0];

  // Candidate name heuristic: first clean 2-3 word alpha line
  let firstName: string | undefined;
  let lastName: string | undefined;
  for (const line of lines.slice(0, 6)) {
    if (/@|http|www\.|\d{3}/i.test(line)) continue;
    const words = line.split(/\s+/).filter(Boolean);
    if (words.length >= 2 && words.length <= 3 && words.every((w) => /^[A-Za-z.'-]+$/.test(w))) {
      firstName = words[0];
      lastName = words.slice(1).join(' ');
      break;
    }
  }

  // LinkedIn Save-to-PDF section heuristics (Top Skills, Summary, Experience, Education)
  const skills: string[] = [];
  const skillsIdx = lines.findIndex((l) => /^(?:top\s+)?skills$/i.test(l));
  if (skillsIdx >= 0) {
    for (const next of lines.slice(skillsIdx + 1, skillsIdx + 12)) {
      if (/^(?:languages|certifications|honors|experience|education|summary|contact)$/i.test(next)) {
        break;
      }
      for (const token of next.split(/[,•|]/).map((s) => s.trim()).filter(Boolean)) {
        if (token.length >= 2 && token.length <= 45 && !skills.includes(token)) {
          skills.push(token);
        }
      }
    }
  }

  let headline: string | undefined;
  if (firstName && lines.length >= 2) {
    const nameIdx = lines.findIndex((l) => l.startsWith(firstName!));
    const cand = lines[nameIdx + 1];
    if (cand && cand.length <= 120 && !/@|http|\d{3}-\d{3}/i.test(cand)) {
      headline = cand;
    }
  }

  return {
    ...(firstName ? { firstName } : {}),
    ...(lastName ? { lastName } : {}),
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
    ...(headline ? { headline } : {}),
    ...(linkedinUrl ? { linkedinUrl } : {}),
    ...(githubUrl ? { githubUrl } : {}),
    ...(portfolioMatch ? { portfolioUrl: portfolioMatch } : {}),
    ...(skills.length > 0 ? { skills } : {}),
  };
}

export function mergeProfileFillEmpty(
  existing: CandidateProfile,
  patch: Partial<CandidateProfile>
): CandidateProfile {
  return {
    ...existing,
    firstName: existing.firstName || patch.firstName || '',
    lastName: existing.lastName || patch.lastName || '',
    email: existing.email || patch.email || '',
    phone: existing.phone || patch.phone || '',
    headline: existing.headline || patch.headline || '',
    summary: existing.summary || patch.summary || '',
    linkedinUrl: existing.linkedinUrl || patch.linkedinUrl,
    githubUrl: existing.githubUrl || patch.githubUrl,
    portfolioUrl: existing.portfolioUrl || patch.portfolioUrl,
    skills:
      existing.skills.length > 0
        ? existing.skills
        : patch.skills ?? [],
  };
}

export async function parseResumePdfLocally(file: File): Promise<ParsedResumeResult> {
  if (file.size > MAX_PDF_BYTES) {
    throw new Error('PDF exceeds 5 MB limit.');
  }
  const buffer = await file.arrayBuffer();
  const doc = await pdfjsLib.getDocument({
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    useSystemFonts: false,
  }).promise;

  if (doc.numPages > MAX_PDF_PAGES) {
    throw new Error(`PDF has ${doc.numPages} pages (maximum ${MAX_PDF_PAGES} pages allowed).`);
  }

  const pageTexts: string[] = [];
  for (let i = 1; i <= doc.numPages; i += 1) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    // Preserve vertical line breaks using transform[5] (y coordinate) so multi-line & multi-column PDFs stay readable
    const linesByY: string[] = [];
    let currentLine = '';
    let lastY: number | null = null;
    for (const item of content.items) {
      if (!('str' in item)) continue;
      const y = Array.isArray(item.transform) ? Math.round(item.transform[5]) : null;
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 4) {
        if (currentLine.trim()) linesByY.push(currentLine.trim());
        currentLine = item.str;
      } else {
        currentLine += (currentLine && item.str ? ' ' : '') + item.str;
      }
      if (y !== null) lastY = y;
    }
    if (currentLine.trim()) linesByY.push(currentLine.trim());
    pageTexts.push(linesByY.join('\n'));
  }

  const extractedText = pageTexts.join('\n').slice(0, MAX_EXTRACTED_CHARS);
  return {
    extractedText,
    pageCount: doc.numPages,
    profilePatch: extractProfileFromResumeText(extractedText),
  };
}
