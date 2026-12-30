import type { CandidateProfile, ProbedField, QaEntry } from './types.js';
import { diceSimilarity, normalizeQuestion } from './utils.js';

export interface DeterministicMatch {
  field: ProbedField;
  value: string | string[];
  source: 'profile' | 'qa';
}

export interface StageAMatchResult {
  matched: DeterministicMatch[];
  unmapped: ProbedField[];
}

function matchProfileField(
  field: ProbedField,
  profile: CandidateProfile
): string | null {
  const norm = normalizeQuestion(field.label);
  if (!norm) return null;

  if (/\bfirst name\b|\bgiven name\b/.test(norm)) return profile.firstName || null;
  if (/\blast name\b|\bfamily name\b|\bsurname\b/.test(norm)) return profile.lastName || null;
  if (/\bfull name\b|^name$/.test(norm)) {
    const full = `${profile.firstName} ${profile.lastName}`.trim();
    return full || null;
  }
  if (/\bemail\b/.test(norm)) return profile.email || null;
  if (/\bphone\b|\bmobile\b|\btelephone\b/.test(norm)) return profile.phone || null;
  if (/\blinkedin\b/.test(norm)) return profile.linkedinUrl || null;
  if (/\bgithub\b/.test(norm)) return profile.githubUrl || null;
  if (/\bportfolio\b|\bwebsite\b|\bpersonal url\b/.test(norm)) {
    return profile.portfolioUrl || null;
  }
  if (/\bcity\b/.test(norm)) return profile.location.city || null;
  if (/\bstate\b|\bprovince\b/.test(norm)) return profile.location.state || null;
  if (/\bzip\b|\bpostal\b/.test(norm)) return profile.location.zip || null;
  if (/\bcountry\b/.test(norm)) return profile.location.country || null;
  if (/\blocation\b|\baddress\b/.test(norm)) return profile.location.raw || null;
  if (/\bauthorized to work\b|\bwork authorization\b/.test(norm)) {
    return matchOptionIfNeeded(field, profile.workAuthorization);
  }
  if (/\bvisa\b|\bsponsorship\b/.test(norm)) {
    return matchOptionIfNeeded(field, profile.visaSponsorship ? 'Yes' : 'No');
  }
  return null;
}

function matchOptionIfNeeded(field: ProbedField, candidate: string): string | null {
  if (!candidate) return null;
  if ((field.type === 'select' || field.type === 'radio') && field.options?.length) {
    const exact = field.options.find(
      (opt) => opt.trim().toLowerCase() === candidate.trim().toLowerCase()
    );
    return exact ?? null;
  }
  return candidate;
}

/**
 * Deterministic Stage A matching precedence:
 * 1. CandidateProfile exact field heuristics
 * 2. Exact [normalized, currentDomain]
 * 3. Exact [normalized, ""] (global)
 * 4. Cross-domain exact normalized
 * 5. Sorensen-Dice >= 0.88 with >= 0.05 margin over runner-up
 */
export function matchFieldsDeterministically(
  fields: ProbedField[],
  profile: CandidateProfile,
  qaEntries: QaEntry[],
  currentDomain: string
): StageAMatchResult {
  const domainLower = currentDomain.toLowerCase();
  const matched: DeterministicMatch[] = [];
  const unmapped: ProbedField[] = [];

  for (const field of fields) {
    const profileVal = matchProfileField(field, profile);
    if (profileVal !== null) {
      matched.push({ field, value: profileVal, source: 'profile' });
      continue;
    }

    const norm = normalizeQuestion(field.label);
    if (!norm) {
      unmapped.push(field);
      continue;
    }

    const exactDomain = qaEntries.find(
      (e) => e.normalized === norm && e.sourceDomain === domainLower
    );
    const exactGlobal = exactDomain
      ? undefined
      : qaEntries.find((e) => e.normalized === norm && e.sourceDomain === '');
    const exactOther =
      exactDomain || exactGlobal
        ? undefined
        : qaEntries.find((e) => e.normalized === norm);

    const exactWinner = exactDomain ?? exactGlobal ?? exactOther;
    if (exactWinner) {
      const val = matchOptionIfNeeded(field, exactWinner.answer);
      if (val !== null) {
        matched.push({ field, value: val, source: 'qa' });
        continue;
      }
    }

    // Fuzzy Sorensen-Dice match >= 0.88 with >= 0.05 margin over runner-up
    const scored = qaEntries
      .map((entry) => ({
        entry,
        score: diceSimilarity(field.label, entry.question),
      }))
      .filter((s) => s.score >= 0.88)
      .sort((a, b) => b.score - a.score);

    if (scored.length > 0) {
      const best = scored[0];
      const runnerUp = scored[1];
      if (!runnerUp || best.score - runnerUp.score >= 0.05) {
        const val = matchOptionIfNeeded(field, best.entry.answer);
        if (val !== null) {
          matched.push({ field, value: val, source: 'qa' });
          continue;
        }
      }
    }

    unmapped.push(field);
  }

  return { matched, unmapped };
}
