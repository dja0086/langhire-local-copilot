import React, { useRef, useState } from 'react';
import type {
  AppPreferences,
  JobRecord,
  LlmConfig,
  LlmProvider,
  VaultMode,
} from '../../shared/types.js';
import type { ApiResponse, VaultStatusResponse } from '../../shared/messages.js';
import {
  exportBackupJson,
  importBackupJson,
  setSetting,
  type ImportBackupResult,
} from '../../shared/db.js';
import { getProviderOriginPattern } from '../../shared/llmAdapters.js';
import { escapeCsvCell } from '../../shared/utils.js';

interface SettingsViewProps {
  vault: VaultStatusResponse | null;
  llmConfig: LlmConfig;
  preferences: AppPreferences;
  jobs: JobRecord[];
  onRefresh: () => Promise<void>;
  onQuotaError: (err: unknown) => void;
}

const CLOUD_PROVIDERS = new Set<LlmProvider>(['openai', 'anthropic', 'gemini', 'openrouter']);

const DEFAULT_MODELS: Record<LlmProvider, string> = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-haiku-latest',
  gemini: 'gemini-2.0-flash',
  openrouter: 'openai/gpt-4o-mini',
  ollama: 'llama3.2:latest',
  openai_compatible: 'local-model',
};

export function SettingsView({
  vault,
  llmConfig,
  preferences,
  jobs,
  onRefresh,
  onQuotaError,
}: SettingsViewProps) {
  const [vaultMode, setVaultMode] = useState<VaultMode>('passphrase');
  const [passphrase, setPassphrase] = useState('');
  const [secretProvider, setSecretProvider] = useState<LlmProvider>('openai');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [autoLockMinutes, setAutoLockMinutes] = useState<number>(llmConfig.autoLockMinutes || 240);

  const [provider, setProvider] = useState<LlmProvider>(llmConfig.provider);
  const [model, setModel] = useState<string>(llmConfig.model);
  const [baseUrl, setBaseUrl] = useState<string>(llmConfig.baseUrl ?? '');
  const [ollamaModels, setOllamaModels] = useState<string[]>([]);
  const [showOllama403Guide, setShowOllama403Guide] = useState(false);

  const [autoSyncHours, setAutoSyncHours] = useState<number>(preferences.autoSyncHours || 0);
  const [importMode, setImportMode] = useState<'merge' | 'replace_all'>('merge');
  const [pendingImportText, setPendingImportText] = useState<string | null>(null);
  const [importSummary, setImportSummary] = useState<ImportBackupResult | null>(null);

  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const resetDialogRef = useRef<HTMLDialogElement>(null);
  const replaceDialogRef = useRef<HTMLDialogElement>(null);

  async function sendSw<T>(msg: unknown): Promise<ApiResponse<T>> {
    return (await chrome.runtime.sendMessage(msg)) as ApiResponse<T>;
  }

  async function handleVaultInit() {
    setErrorMsg('');
    setStatusMsg('');
    const resp = await sendSw({
      type: 'VAULT_INIT',
      payload: {
        vaultMode,
        ...(vaultMode === 'passphrase' ? { passphrase } : {}),
      },
    });
    if (!resp.ok) {
      setErrorMsg(`${resp.error.code}: ${resp.error.message}`);
      return;
    }
    setPassphrase('');
    setStatusMsg('Vault initialized.');
    await onRefresh();
  }

  async function handleVaultOpen() {
    setErrorMsg('');
    setStatusMsg('');
    const resp = await sendSw({ type: 'VAULT_OPEN', payload: { passphrase } });
    if (!resp.ok) {
      setErrorMsg(`${resp.error.code}: ${resp.error.message}`);
      return;
    }
    setPassphrase('');
    setStatusMsg('Vault opened for this session.');
    await onRefresh();
  }

  async function handleVaultLock() {
    await sendSw({ type: 'VAULT_LOCK', payload: {} });
    setStatusMsg('Vault locked.');
    await onRefresh();
  }

  async function handleConfirmVaultReset() {
    resetDialogRef.current?.close();
    await sendSw({ type: 'VAULT_RESET', payload: {} });
    setStatusMsg('Vault cleared. IndexedDB jobs, resumes, and profile remain untouched.');
    await onRefresh();
  }

  async function handleSaveSecret() {
    setErrorMsg('');
    if (!apiKeyInput.trim()) {
      setErrorMsg('Enter an API key first.');
      return;
    }
    const resp = await sendSw({
      type: 'VAULT_SET_SECRET',
      payload: { provider: secretProvider, apiKey: apiKeyInput.trim() },
    });
    if (!resp.ok) {
      setErrorMsg(`${resp.error.code}: ${resp.error.message}`);
      return;
    }
    setApiKeyInput('');
    setStatusMsg(`Saved key for ${secretProvider}.`);
    await onRefresh();
  }

  async function handleDeleteSecret(target: LlmProvider) {
    const resp = await sendSw({
      type: 'VAULT_DELETE_SECRET',
      payload: { provider: target },
    });
    if (!resp.ok) {
      setErrorMsg(`${resp.error.code}: ${resp.error.message}`);
      return;
    }
    setStatusMsg(`Removed key for ${target}.`);
    await onRefresh();
  }

  async function handleSaveAutoLock(mins: number) {
    setAutoLockMinutes(mins);
    try {
      await setSetting('llm_config', {
        ...llmConfig,
        provider,
        model,
        ...(isLocalProvider(provider) && baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
        autoLockMinutes: mins,
      });
      await sendSw({ type: 'UPDATE_AUTO_LOCK', payload: { autoLockMinutes: mins } });
      setStatusMsg(`Vault idle auto-lock set to ${mins} minutes.`);
      await onRefresh();
    } catch (err) {
      onQuotaError(err);
    }
  }

  function isLocalProvider(p: LlmProvider): boolean {
    return p === 'ollama' || p === 'openai_compatible';
  }

  async function handleSaveLlmConfig() {
    setErrorMsg('');
    const effectiveBase = isLocalProvider(provider) ? baseUrl.trim() || undefined : undefined;
    const origin = getProviderOriginPattern(provider, effectiveBase);
    if (!origin) {
      setErrorMsg(
        'Local server URL must use http://localhost or http://127.0.0.1. Remote custom HTTPS gateways are deferred to v1.1.'
      );
      return;
    }
    try {
      await setSetting('llm_config', {
        provider,
        model: model.trim() || DEFAULT_MODELS[provider],
        ...(effectiveBase ? { baseUrl: effectiveBase } : {}),
        autoLockMinutes,
      });
      setStatusMsg(`Saved ${provider} (${model.trim() || DEFAULT_MODELS[provider]}).`);
      await onRefresh();
    } catch (err) {
      onQuotaError(err);
    }
  }

  // Synchronous line-1 chrome.permissions.request() before GET_OLLAMA_MODELS
  function handleRefreshOllamaModels() {
    setErrorMsg('');
    setShowOllama403Guide(false);
    const targetBase = baseUrl.trim() || 'http://127.0.0.1:11434';
    const origin = getProviderOriginPattern('ollama', targetBase);
    if (!origin) {
      setErrorMsg('Ollama URL must use http://localhost or http://127.0.0.1.');
      return;
    }
    const permPromise = chrome.permissions.request({ origins: [origin] });
    void (async () => {
      try {
        const granted = await permPromise;
        if (!granted) {
          setErrorMsg(`Permission denied for ${origin}.`);
          return;
        }
        const resp = await sendSw<{ models: string[] }>({
          type: 'GET_OLLAMA_MODELS',
          payload: { baseUrl: targetBase },
        });
        if (!resp.ok) {
          if (resp.error.code === 'OLLAMA_ORIGIN_403') setShowOllama403Guide(true);
          setErrorMsg(`${resp.error.code}: ${resp.error.message}`);
          return;
        }
        setOllamaModels(resp.data.models);
        if (resp.data.models[0]) setModel(resp.data.models[0]);
        setStatusMsg(`Loaded ${resp.data.models.length} local Ollama models.`);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    })();
  }

  // Synchronous line-1 chrome.permissions.request() before TEST_LLM_CONNECTION
  function handleTestConnection() {
    setErrorMsg('');
    setStatusMsg('');
    setShowOllama403Guide(false);
    const effectiveBase = isLocalProvider(provider) ? baseUrl.trim() || undefined : undefined;
    const origin = getProviderOriginPattern(provider, effectiveBase);
    if (!origin) {
      setErrorMsg(
        'Endpoint URL is outside declared v1.0 origins. Local servers must use http://localhost or http://127.0.0.1.'
      );
      return;
    }
    const permPromise = chrome.permissions.request({ origins: [origin] });
    void (async () => {
      try {
        const granted = await permPromise;
        if (!granted) {
          setErrorMsg(`Permission denied for ${origin}.`);
          return;
        }
        const resp = await sendSw<{ latencyMs: number }>({
          type: 'TEST_LLM_CONNECTION',
          payload: {
            provider,
            model: model.trim() || DEFAULT_MODELS[provider],
            ...(effectiveBase ? { baseUrl: effectiveBase } : {}),
          },
        });
        if (!resp.ok) {
          if (resp.error.code === 'OLLAMA_ORIGIN_403') setShowOllama403Guide(true);
          setErrorMsg(`${resp.error.code}: ${resp.error.message}`);
          return;
        }
        setStatusMsg(`Connected to ${provider} in ${resp.data.latencyMs} ms.`);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    })();
  }

  async function handleSaveAutoSync(hours: number) {
    setAutoSyncHours(hours);
    try {
      await setSetting('app_preferences', {
        ...preferences,
        autoSyncHours: hours,
      });
      await sendSw({ type: 'UPDATE_AUTO_SYNC', payload: { autoSyncHours: hours } });
      setStatusMsg(hours === 0 ? 'Auto-sync disabled (manual only).' : `Auto-sync scheduled every ${hours}h.`);
      await onRefresh();
    } catch (err) {
      onQuotaError(err);
    }
  }

  function handleExportCsv() {
    const header = ['Title', 'Company', 'Location', 'Status', 'Apply URL', 'Canonical URL', 'Collected At', 'Applied At'];
    const lines = [
      header.map(escapeCsvCell).join(','),
      ...jobs.map((j) =>
        [
          j.title,
          j.company,
          j.location,
          j.status,
          j.applyUrl ?? '',
          j.canonicalUrl,
          j.collectedAt,
          j.appliedAt ?? '',
        ]
          .map(escapeCsvCell)
          .join(',')
      ),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `langhire-jobs-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatusMsg(`Exported ${jobs.length} jobs to CSV.`);
  }

  async function handleExportBackupJson() {
    try {
      const json = await exportBackupJson();
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `langhire-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatusMsg('Exported JSON backup (excludes API key vault and PDF blobs).');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function runImport(rawText: string, mode: 'merge' | 'replace_all') {
    setErrorMsg('');
    try {
      const summary = await importBackupJson(rawText, mode);
      setImportSummary(summary);
      setStatusMsg(
        `Imported ${summary.jobsImported} jobs (${summary.jobsSkipped} applied kept), ${summary.subscriptionsImported} boards, ${summary.qaImported} Q&A entries.`
      );
      await onRefresh();
    } catch (err) {
      onQuotaError(err);
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleBackupFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    if (importMode === 'replace_all') {
      setPendingImportText(text);
      replaceDialogRef.current?.showModal();
    } else {
      await runImport(text, 'merge');
    }
    e.target.value = '';
  }

  const missingCloudKey =
    CLOUD_PROVIDERS.has(provider) &&
    !(vault?.isOpen && vault.configuredProviders.includes(provider));

  return (
    <div className="stack">
      {statusMsg && <div className="ok" data-testid="settings-status">{statusMsg}</div>}
      {errorMsg && <div className="err" data-testid="settings-error">{errorMsg}</div>}

      <section className="panel">
        <div className="between">
          <h3>Encrypted API Key Vault</h3>
          <span className={`badge ${vault?.isOpen ? 'ok' : 'warn'}`}>
            {!vault?.initialized
              ? 'Not initialized'
              : vault.isOpen
              ? `Open (${vault.vaultMode})`
              : 'Locked'}
          </span>
        </div>

        {!vault?.initialized ? (
          <div className="stack">
            <label className="field">
              Vault Mode
              <select
                value={vaultMode}
                onChange={(e) => setVaultMode(e.target.value as VaultMode)}
              >
                <option value="passphrase">Passphrase encrypted (PBKDF2 600k + AES-256-GCM)</option>
                <option value="convenience">
                  Unencrypted on disk in browser profile (convenience mode)
                </option>
              </select>
            </label>
            {vaultMode === 'passphrase' && (
              <input
                type="password"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                placeholder="New passphrase (min 8 chars)"
              />
            )}
            <button type="button" onClick={() => void handleVaultInit()}>
              Initialize Vault
            </button>
          </div>
        ) : !vault.isOpen ? (
          <div className="stack">
            <input
              type="password"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              placeholder="Enter vault passphrase"
            />
            <div className="row">
              <button type="button" onClick={() => void handleVaultOpen()}>
                Open Vault
              </button>
              <button
                type="button"
                className="danger"
                onClick={() => resetDialogRef.current?.showModal()}
              >
                Reset Vault
              </button>
            </div>
          </div>
        ) : (
          <div className="stack">
            {vault.vaultMode === 'convenience' && (
              <div className="warn small">
                Unencrypted on disk in browser profile (convenience mode).
              </div>
            )}
            <div className="row">
              <select
                style={{ flex: 1 }}
                value={secretProvider}
                onChange={(e) => setSecretProvider(e.target.value as LlmProvider)}
              >
                <option value="openai">OpenAI</option>
                <option value="anthropic">Anthropic</option>
                <option value="gemini">Google Gemini</option>
                <option value="openrouter">OpenRouter</option>
                <option value="openai_compatible">Local OpenAI-Compatible (optional key)</option>
              </select>
            </div>
            <div className="row">
              <input
                style={{ flex: 1 }}
                type="password"
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
                placeholder={`Paste ${secretProvider} API key`}
              />
              <button type="button" onClick={() => void handleSaveSecret()}>
                Save Key
              </button>
            </div>
            {vault.configuredProviders.length > 0 && (
              <div className="row">
                {vault.configuredProviders.map((p) => (
                  <span key={p} className="badge ok">
                    {p}{' '}
                    <button
                      type="button"
                      className="secondary compact"
                      style={{ marginLeft: 4 }}
                      onClick={() => void handleDeleteSecret(p)}
                    >
                      x
                    </button>
                  </span>
                ))}
              </div>
            )}
            {vault.vaultMode === 'passphrase' && (
              <label className="field">
                Idle Auto-Lock Timeout
                <select
                  value={autoLockMinutes}
                  onChange={(e) => void handleSaveAutoLock(Number(e.target.value))}
                >
                  <option value={30}>30 minutes</option>
                  <option value={60}>1 hour</option>
                  <option value={240}>4 hours (default)</option>
                  <option value={480}>8 hours</option>
                </select>
              </label>
            )}
            <div className="row">
              {vault.vaultMode === 'passphrase' && (
                <button type="button" className="secondary" onClick={() => void handleVaultLock()}>
                  Lock Vault
                </button>
              )}
              <button
                type="button"
                className="danger"
                onClick={() => resetDialogRef.current?.showModal()}
              >
                Reset Vault
              </button>
            </div>
          </div>
        )}
      </section>

      <section className="panel">
        <h3>BYO-LLM Provider (Optional Stage B Assist)</h3>
        <label className="field">
          Provider
          <select
            value={provider}
            onChange={(e) => {
              const next = e.target.value as LlmProvider;
              setProvider(next);
              setModel(DEFAULT_MODELS[next]);
              if (!isLocalProvider(next)) setBaseUrl('');
            }}
          >
            <option value="openai">OpenAI (api.openai.com)</option>
            <option value="anthropic">Anthropic (api.anthropic.com)</option>
            <option value="gemini">Google Gemini (generativelanguage.googleapis.com)</option>
            <option value="openrouter">OpenRouter (openrouter.ai)</option>
            <option value="ollama">Ollama (Local Loopback)</option>
            <option value="openai_compatible">Local OpenAI-Compatible (LM Studio / vLLM)</option>
          </select>
        </label>

        {isLocalProvider(provider) && (
          <label className="field">
            Local Server URL (http://localhost or http://127.0.0.1 only)
            <input
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder={
                provider === 'ollama' ? 'http://127.0.0.1:11434' : 'http://127.0.0.1:1234'
              }
            />
          </label>
        )}

        <label className="field">
          Model
          {provider === 'ollama' && ollamaModels.length > 0 ? (
            <select value={model} onChange={(e) => setModel(e.target.value)}>
              {ollamaModels.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          ) : (
            <input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder={DEFAULT_MODELS[provider]}
            />
          )}
        </label>

        {missingCloudKey && (
          <div className="warn small">
            Save and open your {provider} API key in the Vault above before testing or drafting.
          </div>
        )}

        <div className="row">
          <button type="button" onClick={() => void handleSaveLlmConfig()}>
            Save Provider
          </button>
          {provider === 'ollama' && (
            <button type="button" className="secondary" onClick={handleRefreshOllamaModels}>
              Refresh Ollama Models
            </button>
          )}
          <button
            type="button"
            className="secondary"
            disabled={missingCloudKey}
            onClick={handleTestConnection}
          >
            Test Connection
          </button>
        </div>

        {showOllama403Guide && (
          <div className="stack">
            <div className="warn small">
              Ollama blocked the extension origin (HTTP 403). Allow Chrome extensions and restart Ollama:
            </div>
            <pre className="code" role="region" aria-label="Ollama origin setup commands" tabIndex={0}>
              <code>
{`# macOS
launchctl setenv OLLAMA_ORIGINS "chrome-extension://*"

# Windows (PowerShell)
[Environment]::SetEnvironmentVariable("OLLAMA_ORIGINS", "chrome-extension://*", "User")

# Linux (systemd)
sudo systemctl edit ollama
# Add under [Service]: Environment="OLLAMA_ORIGINS=chrome-extension://*"`}
              </code>
            </pre>
          </div>
        )}
      </section>

      <section className="panel">
        <h3>Scheduled Board Sync</h3>
        <label className="field">
          Auto-Sync Interval
          <select
            value={autoSyncHours}
            onChange={(e) => void handleSaveAutoSync(Number(e.target.value))}
          >
            <option value={0}>Manual only (default)</option>
            <option value={1}>Every 1 hour</option>
            <option value={4}>Every 4 hours</option>
            <option value={12}>Every 12 hours</option>
            <option value={24}>Every 24 hours</option>
          </select>
        </label>
      </section>

      <section className="panel">
        <h3>Data Export & Local Backup</h3>
        <p className="muted small">
          CSV cells neutralize leading formula characters. JSON backups exclude API keys and PDF files (max 25 MB import).
        </p>
        <div className="row">
          <button type="button" className="secondary" data-testid="export-csv-btn" onClick={handleExportCsv}>
            Export Jobs CSV
          </button>
          <button
            type="button"
            className="secondary"
            data-testid="export-json-btn"
            onClick={() => void handleExportBackupJson()}
          >
            Export JSON Backup
          </button>
        </div>
        <div className="row">
          <label className="row small">
            <input
              type="radio"
              name="import_mode"
              checked={importMode === 'merge'}
              onChange={() => setImportMode('merge')}
            />
            Merge (keep applied history)
          </label>
          <label className="row small">
            <input
              type="radio"
              name="import_mode"
              checked={importMode === 'replace_all'}
              onChange={() => setImportMode('replace_all')}
            />
            Replace All
          </label>
        </div>
        <input
          type="file"
          accept="application/json"
          data-testid="import-json-input"
          onChange={(e) => void handleBackupFileSelect(e)}
        />
        {importSummary && (
          <div className="muted small" data-testid="import-summary">
            Settings: {importSummary.settingsImported}, Boards: {importSummary.subscriptionsImported}, Jobs:{' '}
            {importSummary.jobsImported} (skipped {importSummary.jobsSkipped}), Q&A: {importSummary.qaImported}
          </div>
        )}
      </section>

      <dialog ref={resetDialogRef} aria-labelledby="reset-vault-title">
        <div className="stack">
          <h1 id="reset-vault-title">Reset Encrypted Vault?</h1>
          <p className="muted">
            This permanently deletes saved API keys. Your IndexedDB jobs, profile, Q&A bank, and PDF resumes are preserved.
          </p>
          <form method="dialog" className="row">
            <button type="submit" value="cancel" className="secondary" autoFocus>
              Cancel
            </button>
            <button type="button" className="danger" onClick={() => void handleConfirmVaultReset()}>
              Clear Vault Keys
            </button>
          </form>
        </div>
      </dialog>

      <dialog ref={replaceDialogRef} aria-labelledby="replace-data-title">
        <div className="stack">
          <h1 id="replace-data-title">Replace Local Data?</h1>
          <p className="muted">
            This clears settings, board subscriptions, jobs, and Q&A entries before importing. Stored PDF resumes and vault keys stay intact.
          </p>
          <form method="dialog" className="row">
            <button
              type="submit"
              value="cancel"
              className="secondary"
              autoFocus
              onClick={() => setPendingImportText(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="danger"
              onClick={() => {
                const text = pendingImportText;
                setPendingImportText(null);
                replaceDialogRef.current?.close();
                if (text) void runImport(text, 'replace_all');
              }}
            >
              Replace & Import
            </button>
          </form>
        </div>
      </dialog>
    </div>
  );
}
