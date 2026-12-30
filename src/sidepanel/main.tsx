import React, { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type {
  AppPreferences,
  BoardSubscription,
  CandidateProfile,
  JobRecord,
  LlmConfig,
  OnboardingState,
  QaEntry,
  ResumeRecord,
} from '../shared/types.js';
import { DEFAULT_BOARD_FILTERS, EMPTY_PROFILE } from '../shared/types.js';
import type { ApiResponse, VaultStatusResponse } from '../shared/messages.js';
import {
  archiveStalePendingJobs,
  getDb,
  getPreferences,
  getProfile,
  getSetting,
  listJobs,
  listQaEntries,
  listResumes,
  listSubscriptions,
  StorageQuotaError,
} from '../shared/db.js';
import { getProviderOriginPattern } from '../shared/llmAdapters.js';
import { useActiveTab } from './hooks/useActiveTab.js';
import { FillCopilotPanel } from './components/FillCopilotPanel.js';
import { OnboardingWizard } from './components/OnboardingWizard.js';
import { JobsView } from './components/JobsView.js';
import { BoardsView } from './components/BoardsView.js';
import { ProfileResumesView } from './components/ProfileResumesView.js';
import { SettingsView } from './components/SettingsView.js';

type TabId = 'jobs' | 'boards' | 'profile' | 'settings';

const DEFAULT_LLM_CONFIG: LlmConfig = {
  provider: 'openai',
  model: 'gpt-4o-mini',
  autoLockMinutes: 240,
};

function SidePanelApp() {
  const { activeTab, refreshActiveTab } = useActiveTab();
  const [tab, setTab] = useState<TabId>('jobs');
  const [onboarding, setOnboarding] = useState<OnboardingState | null>(null);
  const [profile, setProfile] = useState<CandidateProfile>(EMPTY_PROFILE);
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [resumes, setResumes] = useState<ResumeRecord[]>([]);
  const [subscriptions, setSubscriptions] = useState<BoardSubscription[]>([]);
  const [qaEntries, setQaEntries] = useState<QaEntry[]>([]);
  const [vault, setVault] = useState<VaultStatusResponse | null>(null);
  const [llmConfig, setLlmConfig] = useState<LlmConfig>(DEFAULT_LLM_CONFIG);
  const [preferences, setPreferences] = useState<AppPreferences>({
    autoSyncHours: 0,
    defaultFilters: DEFAULT_BOARD_FILTERS,
  });
  const [hasLlmPermission, setHasLlmPermission] = useState(false);
  const [pendingCaptureEditId, setPendingCaptureEditId] = useState<number | null>(null);
  const [quotaBanner, setQuotaBanner] = useState(false);

  const handleQuotaError = useCallback((err: unknown) => {
    if (err instanceof StorageQuotaError) {
      setQuotaBanner(true);
    }
  }, []);

  const refreshData = useCallback(async () => {
    const db = await getDb();
    const [ob, prof, j, r, subs, qa, prefs, v, cfgRow, sess] = await Promise.all([
      getSetting<OnboardingState>('onboarding_state', { completed: false }),
      getProfile(),
      listJobs(),
      listResumes(),
      listSubscriptions(),
      listQaEntries(),
      getPreferences(),
      chrome.runtime.sendMessage({ type: 'VAULT_STATUS', payload: {} }) as Promise<
        ApiResponse<VaultStatusResponse>
      >,
      db.get('settings', 'llm_config'),
      chrome.storage.session.get('pendingCaptureEditId'),
    ]);

    setOnboarding(ob);
    setProfile(prof);
    setJobs(j);
    setResumes(r);
    setSubscriptions(subs);
    setQaEntries(qa);
    setPreferences(prefs);
    if (v?.ok) setVault(v.data);

    const cfg = cfgRow ? (cfgRow.value as LlmConfig) : DEFAULT_LLM_CONFIG;
    setLlmConfig(cfg);
    const origin = getProviderOriginPattern(cfg.provider, cfg.baseUrl);
    setHasLlmPermission(
      origin ? await chrome.permissions.contains({ origins: [origin] }) : false
    );

    const pendId = sess.pendingCaptureEditId;
    setPendingCaptureEditId(typeof pendId === 'number' ? pendId : null);
  }, []);

  useEffect(() => {
    void refreshData();
    const onPerms = () => void refreshData();
    const onMsg = (msg: { type?: string }) => {
      if (msg?.type === 'JOB_CAPTURED_NOTIFY') void refreshData();
    };
    chrome.permissions.onAdded.addListener(onPerms);
    chrome.permissions.onRemoved.addListener(onPerms);
    chrome.runtime.onMessage.addListener(onMsg);
    return () => {
      chrome.permissions.onAdded.removeListener(onPerms);
      chrome.permissions.onRemoved.removeListener(onPerms);
      chrome.runtime.onMessage.removeListener(onMsg);
    };
  }, [refreshData]);

  async function handleClearPendingCapture() {
    await chrome.storage.session.remove('pendingCaptureEditId');
    setPendingCaptureEditId(null);
  }

  async function handleArchiveStale() {
    const count = await archiveStalePendingJobs(90);
    setQuotaBanner(false);
    await refreshData();
    void count;
  }

  return (
    <div className="shell">
      {quotaBanner && (
        <div className="quota-banner" role="alert">
          <strong className="warn">Browser storage quota reached</strong>
          <p className="small">
            Archive pending jobs older than 90 days, remove unused PDFs, or export a JSON backup in Settings.
          </p>
          <div className="row">
            <button type="button" className="compact" onClick={() => void handleArchiveStale()}>
              Archive 90+ Day Pending Jobs
            </button>
            <button
              type="button"
              className="secondary compact"
              onClick={() => {
                setQuotaBanner(false);
                setTab('settings');
              }}
            >
              Open Backup Settings
            </button>
          </div>
        </div>
      )}

      <FillCopilotPanel
        activeTab={activeTab}
        refreshActiveTab={refreshActiveTab}
        jobs={jobs}
        resumes={resumes}
        llmConfig={llmConfig}
        hasLlmPermission={hasLlmPermission}
        onRefreshData={refreshData}
        onQuotaError={handleQuotaError}
      />

      <nav className="tabs" role="tablist" aria-label="LangHire sections">
        {(['jobs', 'boards', 'profile', 'settings'] as TabId[]).map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            data-testid={`tab-${id}`}
            className="tab-btn"
            onClick={() => setTab(id)}
          >
            {id === 'jobs'
              ? `Jobs (${jobs.length})`
              : id === 'boards'
              ? `Boards (${subscriptions.length})`
              : id === 'profile'
              ? 'Profile'
              : 'Settings'}
          </button>
        ))}
      </nav>

      <main className="content">
        {onboarding && !onboarding.completed && (
          <OnboardingWizard
            onComplete={refreshData}
            onQuotaError={handleQuotaError}
          />
        )}

        {tab === 'jobs' && (
          <JobsView
            jobs={jobs}
            resumes={resumes}
            pendingCaptureEditId={pendingCaptureEditId}
            onClearPendingCapture={handleClearPendingCapture}
            onRefresh={refreshData}
            onQuotaError={handleQuotaError}
          />
        )}

        {tab === 'boards' && (
          <BoardsView
            subscriptions={subscriptions}
            onRefresh={refreshData}
            onQuotaError={handleQuotaError}
          />
        )}

        {tab === 'profile' && (
          <ProfileResumesView
            profile={profile}
            resumes={resumes}
            qaEntries={qaEntries}
            onRefresh={refreshData}
            onQuotaError={handleQuotaError}
          />
        )}

        {tab === 'settings' && (
          <SettingsView
            vault={vault}
            llmConfig={llmConfig}
            preferences={preferences}
            jobs={jobs}
            onRefresh={refreshData}
            onQuotaError={handleQuotaError}
          />
        )}
      </main>
    </div>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(<SidePanelApp />);
}
