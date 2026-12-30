import React, { useEffect, useState } from 'react';
import type { StarterBoardEntry, StarterBoardsCatalog } from '../../shared/types.js';
import { DEFAULT_BOARD_FILTERS } from '../../shared/types.js';
import {
  addResume,
  getProfile,
  requestPersistentStorage,
  setSetting,
  upsertSubscription,
} from '../../shared/db.js';
import { sha256Hex } from '../../shared/utils.js';
import { mergeProfileFillEmpty, parseResumePdfLocally } from '../lib/pdfImporter.js';

interface OnboardingWizardProps {
  onComplete: () => Promise<void>;
  onQuotaError: (err: unknown) => void;
}

export function OnboardingWizard({ onComplete, onQuotaError }: OnboardingWizardProps) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [pdfMsg, setPdfMsg] = useState('');
  const [pdfErr, setPdfErr] = useState('');
  const [vaultMode, setVaultMode] = useState<'passphrase' | 'convenience'>('passphrase');
  const [passphrase, setPassphrase] = useState('');
  const [vaultMsg, setVaultMsg] = useState('');
  const [catalog, setCatalog] = useState<StarterBoardEntry[]>([]);
  const [selectedSlugs, setSelectedSlugs] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch(chrome.runtime.getURL('assets/starter_boards.json'));
        const data = (await res.json()) as StarterBoardsCatalog;
        setCatalog(data.boards ?? []);
      } catch {
        setCatalog([]);
      }
    })();
  }, []);

  async function handlePdfUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setPdfErr('');
    setPdfMsg('');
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
        isDefault: true,
        createdAt: new Date().toISOString(),
      });
      const existing = await getProfile();
      await setSetting('candidate_profile', mergeProfileFillEmpty(existing, parsed.profilePatch));
      await requestPersistentStorage();
      setPdfMsg(`Imported ${file.name} locally (${parsed.pageCount} pages, ${parsed.extractedText.length} chars).`);
    } catch (err) {
      onQuotaError(err);
      setPdfErr(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleInitVault() {
    setVaultMsg('');
    const resp = await chrome.runtime.sendMessage({
      type: 'VAULT_INIT',
      payload: {
        vaultMode,
        ...(vaultMode === 'passphrase' ? { passphrase } : {}),
      },
    });
    if (resp?.ok) {
      setVaultMsg('Vault initialized. Add provider API keys anytime in Settings.');
    } else {
      setVaultMsg(resp?.error?.message || 'Could not initialize vault.');
    }
  }

  async function handleFinish() {
    try {
      for (const entry of catalog) {
        const key = `${entry.adapter}:${entry.boardSlug}`;
        if (!selectedSlugs.has(key)) continue;
        await upsertSubscription({
          adapter: entry.adapter,
          boardSlug: entry.boardSlug,
          displayName: entry.displayName,
          filters: { ...DEFAULT_BOARD_FILTERS },
          enabled: true,
        });
      }
      await requestPersistentStorage();
      await setSetting('onboarding_state', { completed: true });
      await onComplete();
    } catch (err) {
      onQuotaError(err);
    }
  }

  const visibleCatalog = catalog
    .filter((b) =>
      search.trim()
        ? `${b.displayName} ${b.category} ${b.adapter}`
            .toLowerCase()
            .includes(search.toLowerCase())
        : true
    )
    .slice(0, 30);

  return (
    <section className="panel" data-testid="onboarding-wizard">
      <div className="between">
        <h2>Setup LangHire ({step}/3)</h2>
        <button
          type="button"
          className="secondary compact"
          onClick={() => void handleFinish()}
        >
          Skip Setup
        </button>
      </div>

      {step === 1 && (
        <div className="stack">
          <h3>1. Import Resume PDF or LinkedIn Save-to-PDF</h3>
          <p className="muted">
            Parsed 100% locally in your browser (max 5 MB, 20 pages). Contact info never leaves your device.
          </p>
          <input
            type="file"
            accept="application/pdf"
            data-testid="onboarding-pdf-input"
            onChange={handlePdfUpload}
          />
          {pdfMsg && <div className="ok">{pdfMsg}</div>}
          {pdfErr && <div className="err">{pdfErr}</div>}
          <div className="row">
            <button type="button" onClick={() => setStep(2)}>
              Next: Optional AI Vault
            </button>
          </div>
        </div>
      )}

      {step === 2 && (
        <div className="stack">
          <h3>2. Optional BYO-LLM Vault</h3>
          <p className="muted">
            Deterministic form filling works without AI. Set up a local vault only if you want AI drafts for custom screening questions.
          </p>
          <label className="field">
            Vault Mode
            <select
              value={vaultMode}
              onChange={(e) => setVaultMode(e.target.value as 'passphrase' | 'convenience')}
            >
              <option value="passphrase">Encrypted with passphrase (Recommended)</option>
              <option value="convenience">
                Unencrypted on disk in browser profile (convenience mode)
              </option>
            </select>
          </label>
          {vaultMode === 'passphrase' && (
            <label className="field">
              Passphrase (min 8 characters)
              <input
                type="password"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                placeholder="Enter vault passphrase"
              />
            </label>
          )}
          {vaultMsg && <div className="muted">{vaultMsg}</div>}
          <div className="row">
            <button type="button" className="secondary" onClick={() => setStep(1)}>
              Back
            </button>
            <button type="button" className="secondary" onClick={() => void handleInitVault()}>
              Initialize Vault
            </button>
            <button type="button" onClick={() => setStep(3)}>
              Next: Pick Companies
            </button>
          </div>
        </div>
      )}

      {step === 3 && (
        <div className="stack">
          <h3>3. Follow Open ATS Boards ({selectedSlugs.size} selected)</h3>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter 273 verified companies..."
          />
          <div className="stack" style={{ maxHeight: 200, overflowY: 'auto' }}>
            {visibleCatalog.map((b) => {
              const key = `${b.adapter}:${b.boardSlug}`;
              const checked = selectedSlugs.has(key);
              return (
                <label key={key} className="row small">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => {
                      const next = new Set(selectedSlugs);
                      if (e.target.checked) next.add(key);
                      else next.delete(key);
                      setSelectedSlugs(next);
                    }}
                  />
                  <span>
                    <strong>{b.displayName}</strong> ({b.adapter} / {b.category})
                  </span>
                </label>
              );
            })}
          </div>
          <div className="row">
            <button type="button" className="secondary" onClick={() => setStep(2)}>
              Back
            </button>
            <button type="button" onClick={() => void handleFinish()}>
              Finish Setup
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
