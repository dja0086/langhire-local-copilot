import React, { useEffect, useState } from 'react';
import type { CandidateProfile, QaEntry, ResumeRecord } from '../../shared/types.js';
import {
  addResume,
  deleteQaEntry,
  deleteResume,
  setDefaultResume,
  setSetting,
  upsertQaEntry,
} from '../../shared/db.js';
import { sha256Hex } from '../../shared/utils.js';
import { mergeProfileFillEmpty, parseResumePdfLocally } from '../lib/pdfImporter.js';

interface ProfileResumesViewProps {
  profile: CandidateProfile;
  resumes: ResumeRecord[];
  qaEntries: QaEntry[];
  onRefresh: () => Promise<void>;
  onQuotaError: (err: unknown) => void;
}

export function ProfileResumesView({
  profile,
  resumes,
  qaEntries,
  onRefresh,
  onQuotaError,
}: ProfileResumesViewProps) {
  const [draft, setDraft] = useState<CandidateProfile>(profile);
  const [skillsText, setSkillsText] = useState(profile.skills.join(', '));
  const [lastPdfParseChars, setLastPdfParseChars] = useState(0);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const [newQ, setNewQ] = useState('');
  const [newA, setNewA] = useState('');
  const [newDomain, setNewDomain] = useState('');

  useEffect(() => {
    setDraft(profile);
    setSkillsText(profile.skills.join(', '));
  }, [profile]);

  async function handlePdfUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMsg('');
    setStatusMsg('');
    try {
      const parsed = await parseResumePdfLocally(file);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const hash = await sha256Hex(bytes);
      await addResume({
        label: file.name.replace(/\.pdf$/i, ''),
        filename: file.name,
        sha256: hash,
        byteSize: file.size,
        blob: file,
        extractedText: parsed.extractedText,
        isDefault: resumes.length === 0,
        createdAt: new Date().toISOString(),
      });
      const merged = mergeProfileFillEmpty(draft, parsed.profilePatch);
      await setSetting('candidate_profile', merged);
      setDraft(merged);
      setSkillsText(merged.skills.join(', '));
      setLastPdfParseChars(parsed.extractedText.length);
      setStatusMsg(`Imported ${file.name} locally (${parsed.pageCount} pages, ${parsed.extractedText.length} chars).`);
      await onRefresh();
    } catch (err) {
      onQuotaError(err);
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
    e.target.value = '';
  }

  async function handleSaveProfile(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    setStatusMsg('');
    try {
      const next: CandidateProfile = {
        ...draft,
        skills: skillsText
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      };
      await setSetting('candidate_profile', next);
      setStatusMsg('Profile saved locally.');
      await onRefresh();
    } catch (err) {
      onQuotaError(err);
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleAddQa(e: React.FormEvent) {
    e.preventDefault();
    if (!newQ.trim() || !newA.trim()) return;
    try {
      await upsertQaEntry({
        question: newQ.trim(),
        answer: newA.trim(),
        questionType: 'text',
        sourceDomain: newDomain.trim().toLowerCase(),
      });
      setNewQ('');
      setNewA('');
      setNewDomain('');
      await onRefresh();
    } catch (err) {
      onQuotaError(err);
    }
  }

  return (
    <div className="stack">
      {statusMsg && <div className="ok" data-testid="profile-status">{statusMsg}</div>}
      {errorMsg && <div className="err" data-testid="profile-error">{errorMsg}</div>}

      <section className="panel">
        <div className="between">
          <h3>Local Resume Library ({resumes.length}/5)</h3>
          <span className="muted small">Max 5 MB / 20 pages</span>
        </div>
        <input
          data-testid="pdf-upload-input"
          type="file"
          accept="application/pdf"
          onChange={handlePdfUpload}
        />
        <div className="muted small" data-testid="pdf-parse-result">
          Resumes stored: {resumes.length} | Last PDF chars: {lastPdfParseChars}
        </div>
        {resumes.map((r) => (
          <div key={r.id} className="item">
            <div className="between">
              <label className="row small">
                <input
                  type="radio"
                  name="default_resume"
                  checked={r.isDefault}
                  onChange={() => {
                    if (r.id !== undefined) {
                      void setDefaultResume(r.id).then(() => onRefresh());
                    }
                  }}
                />
                <span>
                  <strong>{r.filename}</strong> ({Math.round(r.byteSize / 1024)} KB)
                </span>
              </label>
              <button
                type="button"
                className="secondary compact"
                onClick={() => {
                  if (r.id !== undefined) {
                    void deleteResume(r.id).then(() => onRefresh());
                  }
                }}
              >
                Delete
              </button>
            </div>
          </div>
        ))}
      </section>

      <section className="panel">
        <h3>Candidate Profile</h3>
        <form className="stack" onSubmit={(e) => void handleSaveProfile(e)}>
          <div className="row">
            <label className="field" style={{ flex: 1 }}>
              First Name
              <input
                autoComplete="given-name"
                value={draft.firstName}
                onChange={(e) => setDraft({ ...draft, firstName: e.target.value })}
              />
            </label>
            <label className="field" style={{ flex: 1 }}>
              Last Name
              <input
                autoComplete="family-name"
                value={draft.lastName}
                onChange={(e) => setDraft({ ...draft, lastName: e.target.value })}
              />
            </label>
          </div>
          <div className="row">
            <label className="field" style={{ flex: 1 }}>
              Email
              <input
                type="email"
                inputMode="email"
                autoComplete="email"
                value={draft.email}
                onChange={(e) => setDraft({ ...draft, email: e.target.value })}
              />
            </label>
            <label className="field" style={{ flex: 1 }}>
              Phone
              <input
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                value={draft.phone}
                onChange={(e) => setDraft({ ...draft, phone: e.target.value })}
              />
            </label>
          </div>
          <label className="field">
            Location (Full)
            <input
              value={draft.location.raw}
              onChange={(e) =>
                setDraft({ ...draft, location: { ...draft.location, raw: e.target.value } })
              }
              placeholder="San Francisco, CA"
            />
          </label>
          <div className="row">
            <label className="field" style={{ flex: 1 }}>
              City
              <input
                value={draft.location.city ?? ''}
                onChange={(e) =>
                  setDraft({ ...draft, location: { ...draft.location, city: e.target.value } })
                }
              />
            </label>
            <label className="field" style={{ flex: 1 }}>
              State
              <input
                value={draft.location.state ?? ''}
                onChange={(e) =>
                  setDraft({ ...draft, location: { ...draft.location, state: e.target.value } })
                }
              />
            </label>
            <label className="field" style={{ flex: 1 }}>
              Country
              <input
                value={draft.location.country ?? ''}
                onChange={(e) =>
                  setDraft({ ...draft, location: { ...draft.location, country: e.target.value } })
                }
              />
            </label>
          </div>
          <label className="field">
            Headline
            <input
              value={draft.headline}
              onChange={(e) => setDraft({ ...draft, headline: e.target.value })}
            />
          </label>
          <label className="field">
            LinkedIn URL
            <input
              type="url"
              value={draft.linkedinUrl ?? ''}
              onChange={(e) => setDraft({ ...draft, linkedinUrl: e.target.value })}
            />
          </label>
          <label className="field">
            GitHub URL
            <input
              type="url"
              value={draft.githubUrl ?? ''}
              onChange={(e) => setDraft({ ...draft, githubUrl: e.target.value })}
            />
          </label>
          <label className="field">
            Portfolio URL
            <input
              type="url"
              value={draft.portfolioUrl ?? ''}
              onChange={(e) => setDraft({ ...draft, portfolioUrl: e.target.value })}
            />
          </label>
          <div className="row">
            <label className="field" style={{ flex: 1 }}>
              Work Authorization
              <input
                value={draft.workAuthorization}
                onChange={(e) => setDraft({ ...draft, workAuthorization: e.target.value })}
                placeholder="Yes"
              />
            </label>
            <label className="row small" style={{ paddingTop: 14 }}>
              <input
                type="checkbox"
                checked={draft.visaSponsorship}
                onChange={(e) => setDraft({ ...draft, visaSponsorship: e.target.checked })}
              />
              Needs Sponsorship
            </label>
          </div>
          <label className="field">
            Skills (comma-separated)
            <input value={skillsText} onChange={(e) => setSkillsText(e.target.value)} />
          </label>
          <label className="field">
            Summary
            <textarea
              rows={3}
              value={draft.summary}
              onChange={(e) => setDraft({ ...draft, summary: e.target.value })}
            />
          </label>
          <button type="submit">Save Profile</button>
        </form>
      </section>

      <section className="panel">
        <h3>Saved Q&A Bank ({qaEntries.length})</h3>
        <form className="stack" onSubmit={(e) => void handleAddQa(e)}>
          <input
            value={newQ}
            onChange={(e) => setNewQ(e.target.value)}
            placeholder="Question (e.g., What is your desired salary range?)"
          />
          <input
            value={newA}
            onChange={(e) => setNewA(e.target.value)}
            placeholder="Reusable answer"
          />
          <div className="row">
            <input
              style={{ flex: 1 }}
              value={newDomain}
              onChange={(e) => setNewDomain(e.target.value)}
              placeholder="Optional ATS host (blank = global)"
            />
            <button type="submit" className="secondary">
              Save Q&A
            </button>
          </div>
        </form>
        {qaEntries.map((entry) => (
          <div key={entry.id} className="item small">
            <div className="between">
              <strong>{entry.question}</strong>
              <button
                type="button"
                className="secondary compact"
                onClick={() => {
                  if (entry.id !== undefined) {
                    void deleteQaEntry(entry.id).then(() => onRefresh());
                  }
                }}
              >
                Delete
              </button>
            </div>
            <div>{entry.answer}</div>
            <div className="muted">
              Scope: {entry.sourceDomain || 'Global'} | Seen {entry.timesSeen}x
            </div>
          </div>
        ))}
      </section>
    </div>
  );
}
