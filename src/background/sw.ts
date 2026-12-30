import type {
  CapturedJobPayload,
  LlmConfig,
  LlmProvider,
  SyncRun,
} from '../shared/types.js';
import type {
  ApiResponse,
  DetectBoardResponse,
  SuggestUnmappedFieldsResponse,
  SwRequest,
  SyncBoardsResponse,
  VaultStatusResponse,
} from '../shared/messages.js';
import {
  archiveStalePendingJobs,
  getDb,
  getPreferences,
  getProfile,
  getSetting,
  listSubscriptions,
  saveSyncRun,
  upsertJob,
} from '../shared/db.js';
import {
  decryptSecrets,
  deriveAesKeyFromPassphrase,
  encryptSecrets,
  exportSessionAesKey,
  importSessionAesKey,
  listConfiguredProviders,
  VAULT_LOCAL_KEY,
  VAULT_SESSION_KEY,
  type SessionVaultState,
  type StoredVaultRecord,
  type VaultSecretsMap,
} from '../shared/vault.js';
import {
  fetchAndFilterBoardJobs,
  isValidBoardInputFormat,
  probeBoard,
  RateLimitError,
  toJobUpsertRecord,
} from '../shared/atsAdapters.js';
import {
  callLlmForAnswers,
  getProviderOriginPattern,
  listOllamaModels,
  LlmAdapterError,
  testLlmConnection,
} from '../shared/llmAdapters.js';
import { matchesHostSuffix, sha256Hex } from '../shared/utils.js';
import { isTrustedExtensionSender as checkTrustedSender } from '../shared/senderAcl.js';

const CONTEXT_MENU_ID = 'langhire-save-job';
const SYNC_RESUME_ALARM = 'langhire-board-sync-resume';
const SYNC_PERIODIC_ALARM = 'langhire-board-sync-periodic';
const VAULT_AUTOLOCK_ALARM = 'langhire-vault-autolock';
const SYNC_STATE_SESSION_KEY = 'sync_state_v1';
const PENDING_CAPTURE_KEY = 'pendingCaptureEditId';
const BATCH_BOARD_LIMIT = 15;
const CONCURRENT_FETCHES = 3;
const STALE_LOCK_MS = 120_000;

interface SyncSessionState {
  running: boolean;
  startedAt: number;
  cursorIndex: number;
  subscriptionIds?: number[];
  maxPerBoard?: number;
}

// Enforce TRUSTED_CONTEXTS lockdown and Side Panel behavior at SW startup
void chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

export function isTrustedExtensionSender(
  sender: chrome.runtime.MessageSender
): boolean {
  return checkTrustedSender(sender, chrome.runtime.id, chrome.runtime.getURL(''));
}

async function clearStaleSyncLock(): Promise<void> {
  const stored = await chrome.storage.session.get(SYNC_STATE_SESSION_KEY);
  const state = stored[SYNC_STATE_SESSION_KEY] as SyncSessionState | undefined;
  if (state?.running && Date.now() - state.startedAt > STALE_LOCK_MS) {
    await chrome.storage.session.remove(SYNC_STATE_SESSION_KEY);
  }
}

async function scheduleVaultAutolock(overrideMinutes?: number): Promise<void> {
  const cfg = await getSetting<LlmConfig>('llm_config', {
    provider: 'openai',
    model: 'gpt-4o-mini',
    autoLockMinutes: 240,
  });
  const mins = Math.max(5, overrideMinutes ?? cfg.autoLockMinutes ?? 240);
  await chrome.alarms.create(VAULT_AUTOLOCK_ALARM, { delayInMinutes: mins });
}

async function getStoredVault(): Promise<StoredVaultRecord | null> {
  const res = await chrome.storage.local.get(VAULT_LOCAL_KEY);
  return (res[VAULT_LOCAL_KEY] as StoredVaultRecord | undefined) ?? null;
}

async function getSessionVault(): Promise<SessionVaultState | null> {
  const res = await chrome.storage.session.get(VAULT_SESSION_KEY);
  return (res[VAULT_SESSION_KEY] as SessionVaultState | undefined) ?? null;
}

async function resolveOpenSecrets(): Promise<VaultSecretsMap | null> {
  const stored = await getStoredVault();
  if (!stored) return null;
  if (stored.mode === 'convenience') {
    return stored.secrets;
  }
  const session = await getSessionVault();
  if (session?.isOpen) {
    await scheduleVaultAutolock();
    return session.secrets;
  }
  return null;
}

async function handleVaultStatus(): Promise<VaultStatusResponse> {
  const stored = await getStoredVault();
  if (!stored) {
    return { initialized: false, vaultMode: null, isOpen: false, configuredProviders: [] };
  }
  if (stored.mode === 'convenience') {
    return {
      initialized: true,
      vaultMode: 'convenience',
      isOpen: true,
      configuredProviders: listConfiguredProviders(stored.secrets),
    };
  }
  const session = await getSessionVault();
  return {
    initialized: true,
    vaultMode: 'passphrase',
    isOpen: Boolean(session?.isOpen),
    configuredProviders: session?.isOpen ? listConfiguredProviders(session.secrets) : [],
  };
}

async function handleVaultInit(payload: {
  passphrase?: string;
  vaultMode: 'passphrase' | 'convenience';
}): Promise<{ isOpen: boolean; configuredProviders: LlmProvider[] }> {
  const existing = await getStoredVault();
  if (existing) {
    const err = new Error('Vault is already initialized. Reset the vault before re-initializing.');
    err.name = 'VAULT_ALREADY_INITIALIZED';
    throw err;
  }

  if (payload.vaultMode === 'convenience') {
    const record: StoredVaultRecord = {
      version: 1,
      mode: 'convenience',
      secrets: {},
      updatedAt: new Date().toISOString(),
    };
    await chrome.storage.local.set({ [VAULT_LOCAL_KEY]: record });
    await chrome.storage.session.remove(VAULT_SESSION_KEY);
    return { isOpen: true, configuredProviders: [] };
  }

  if (!payload.passphrase || payload.passphrase.length < 8) {
    const err = new Error('Passphrase must be at least 8 characters');
    err.name = 'INVALID_PASSPHRASE';
    throw err;
  }
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await deriveAesKeyFromPassphrase(payload.passphrase, salt);
  const record = await encryptSecrets({}, key, salt);
  const rawKeyB64 = await exportSessionAesKey(key);

  await chrome.storage.local.set({ [VAULT_LOCAL_KEY]: record });
  await chrome.storage.session.set({
    [VAULT_SESSION_KEY]: {
      isOpen: true,
      mode: 'passphrase',
      secrets: {},
      rawKeyB64,
      openedAt: Date.now(),
    } satisfies SessionVaultState,
  });
  await scheduleVaultAutolock();
  return { isOpen: true, configuredProviders: [] };
}

async function handleVaultOpen(passphrase: string): Promise<{
  isOpen: boolean;
  configuredProviders: LlmProvider[];
}> {
  const stored = await getStoredVault();
  if (!stored) {
    const err = new Error('Vault is not initialized.');
    err.name = 'VAULT_NOT_INITIALIZED';
    throw err;
  }
  if (stored.mode === 'convenience') {
    return { isOpen: true, configuredProviders: listConfiguredProviders(stored.secrets) };
  }

  const salt = Uint8Array.from(atob(stored.saltB64), (c) => c.charCodeAt(0));
  const key = await deriveAesKeyFromPassphrase(passphrase, salt);
  const secrets = await decryptSecrets(stored, key);
  const rawKeyB64 = await exportSessionAesKey(key);

  await chrome.storage.session.set({
    [VAULT_SESSION_KEY]: {
      isOpen: true,
      mode: 'passphrase',
      secrets,
      rawKeyB64,
      openedAt: Date.now(),
    } satisfies SessionVaultState,
  });
  await scheduleVaultAutolock();
  return { isOpen: true, configuredProviders: listConfiguredProviders(secrets) };
}

async function handleVaultSetOrDeleteSecret(
  provider: LlmProvider,
  apiKey: string | null
): Promise<{ configuredProviders: LlmProvider[] }> {
  const stored = await getStoredVault();
  if (!stored) {
    const err = new Error('Vault is not initialized.');
    err.name = 'VAULT_LOCKED';
    throw err;
  }

  if (stored.mode === 'convenience') {
    const next: VaultSecretsMap = { ...stored.secrets };
    if (apiKey === null) delete next[provider];
    else next[provider] = apiKey;
    await chrome.storage.local.set({
      [VAULT_LOCAL_KEY]: {
        version: 1,
        mode: 'convenience',
        secrets: next,
        updatedAt: new Date().toISOString(),
      } satisfies StoredVaultRecord,
    });
    return { configuredProviders: listConfiguredProviders(next) };
  }

  const session = await getSessionVault();
  if (!session?.isOpen || !session.rawKeyB64) {
    const err = new Error('Vault is locked');
    err.name = 'VAULT_LOCKED';
    throw err;
  }

  const next: VaultSecretsMap = { ...session.secrets };
  if (apiKey === null) delete next[provider];
  else next[provider] = apiKey;

  const salt = Uint8Array.from(atob(stored.saltB64), (c) => c.charCodeAt(0));
  const aesKey = await importSessionAesKey(session.rawKeyB64);
  const reencrypted = await encryptSecrets(next, aesKey, salt);

  await chrome.storage.local.set({ [VAULT_LOCAL_KEY]: reencrypted });
  await chrome.storage.session.set({
    [VAULT_SESSION_KEY]: {
      ...session,
      secrets: next,
    } satisfies SessionVaultState,
  });
  await scheduleVaultAutolock();
  return { configuredProviders: listConfiguredProviders(next) };
}

async function injectPostUpsertToast(tabId: number, text: string): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      args: [text],
      func: (message: string) => {
        const existingHost = document.getElementById('langhire-toast-host');
        if (existingHost) existingHost.remove();
        const host = document.createElement('div');
        host.id = 'langhire-toast-host';
        host.style.cssText =
          'position:fixed;top:16px;right:16px;z-index:2147483647;pointer-events:none;';
        const shadow = host.attachShadow({ mode: 'closed' });
        const box = document.createElement('div');
        box.textContent = message;
        box.style.cssText =
          'background:#111827;color:#f9fafb;padding:10px 14px;border-radius:8px;font:600 13px/1.3 system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,0.25);';
        shadow.appendChild(box);
        (document.body || document.documentElement).appendChild(host);
        setTimeout(() => host.remove(), 3000);
      },
    });
  } catch {
    // Ignore restricted pages where toast injection is unavailable
  }
}

export async function captureActiveTabJob(tabId: number): Promise<void> {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content/captureJob.js'],
  });
  const payload = results[0]?.result as CapturedJobPayload | null | undefined;
  if (!payload || !payload.canonicalUrl) {
    await injectPostUpsertToast(tabId, 'LangHire: unable to capture this page');
    return;
  }

  const urlHash = await sha256Hex(payload.canonicalUrl);
  const canonicalHost = new URL(payload.canonicalUrl).hostname;
  const source = matchesHostSuffix(canonicalHost, ['linkedin.com'])
    ? 'linkedin_capture'
    : 'manual_url';

  const { id, duplicate } = await upsertJob({
    canonicalUrl: payload.canonicalUrl,
    urlHash,
    source,
    subscriptionId: null,
    externalId: null,
    applyUrl: payload.applyUrl,
    atsPlatform: payload.atsPlatform,
    title: payload.title || 'Untitled Role',
    company: payload.company || 'Unknown Company',
    location: payload.location || '',
    isRemote: /remote/i.test(payload.location) ? true : null,
    department: null,
    salaryText: null,
    descriptionText: payload.descriptionText,
  });

  if (payload.isPartial) {
    await chrome.storage.session.set({ [PENDING_CAPTURE_KEY]: id });
  }

  await chrome.action.setBadgeText({ text: duplicate ? 'DUP' : '+' });
  await chrome.action.setBadgeBackgroundColor({
    color: duplicate ? '#6b7280' : '#059669',
  });
  setTimeout(() => {
    void chrome.action.setBadgeText({ text: '' });
  }, 3000);

  await injectPostUpsertToast(
    tabId,
    duplicate ? 'Already saved in LangHire' : 'Saved to LangHire'
  );

  try {
    await chrome.runtime.sendMessage({
      type: 'JOB_CAPTURED_NOTIFY',
      payload: { jobId: id, isDuplicate: duplicate, isPartial: payload.isPartial },
    });
  } catch {
    // Side Panel may be closed
  }
}

async function syncBoards(params: {
  subscriptionIds?: number[];
  maxPerBoard?: number;
}): Promise<SyncBoardsResponse> {
  await clearStaleSyncLock();
  const stored = await chrome.storage.session.get(SYNC_STATE_SESSION_KEY);
  const prevState = stored[SYNC_STATE_SESSION_KEY] as SyncSessionState | undefined;
  if (prevState?.running) {
    const err = new Error('Board sync is already running');
    err.name = 'SYNC_ALREADY_RUNNING';
    throw err;
  }

  const allSubs = (await listSubscriptions()).filter((s) => s.enabled);
  const targetSubs = params.subscriptionIds?.length
    ? allSubs.filter((s) => s.id !== undefined && params.subscriptionIds!.includes(s.id))
    : allSubs;

  const sameTargetSet =
    JSON.stringify(prevState?.subscriptionIds ?? null) ===
    JSON.stringify(params.subscriptionIds ?? null);
  const startIndex = sameTargetSet && prevState ? prevState.cursorIndex : 0;
  const batch = targetSubs.slice(startIndex, startIndex + BATCH_BOARD_LIMIT);
  const nextCursor = startIndex + batch.length;
  const hasMore = nextCursor < targetSubs.length;

  await chrome.storage.session.set({
    [SYNC_STATE_SESSION_KEY]: {
      running: true,
      startedAt: Date.now(),
      cursorIndex: startIndex,
      subscriptionIds: params.subscriptionIds,
      maxPerBoard: params.maxPerBoard,
    } satisfies SyncSessionState,
  });

  const runId = crypto.randomUUID();
  const run: SyncRun = {
    id: runId,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: 'running',
    boardsChecked: 0,
    jobsAdded: 0,
    errors: [],
  };

  let maxRetryAfterSec = 0;

  try {
    const db = await getDb();
    let idx = 0;
    const workers = Array.from({ length: Math.min(CONCURRENT_FETCHES, batch.length) }, async () => {
      while (idx < batch.length) {
        const current = batch[idx];
        idx += 1;
        if (!current || current.id === undefined) continue;
        try {
          const jobs = await fetchAndFilterBoardJobs(
            current.adapter,
            current.boardSlug,
            current.displayName,
            current.filters,
            params.maxPerBoard
          );
          for (const job of jobs) {
            const res = await upsertJob(toJobUpsertRecord(job, current.id));
            if (!res.duplicate) run.jobsAdded += 1;
          }
          await db.put('board_subscriptions', {
            ...current,
            lastSyncedAt: new Date().toISOString(),
            lastError: null,
            consecutiveFailures: 0,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          run.errors.push({ boardSlug: current.boardSlug, message });
          await db.put('board_subscriptions', {
            ...current,
            lastError: message,
            consecutiveFailures: current.consecutiveFailures + 1,
          });
          if (err instanceof RateLimitError && err.retryAfterSeconds > 5) {
            maxRetryAfterSec = Math.max(maxRetryAfterSec, err.retryAfterSeconds);
          }
        } finally {
          run.boardsChecked += 1;
        }
      }
    });

    await Promise.all(workers);
    await archiveStalePendingJobs(90);

    run.status = 'completed';
    run.finishedAt = new Date().toISOString();
    await saveSyncRun(run);

    if (hasMore) {
      await chrome.storage.session.set({
        [SYNC_STATE_SESSION_KEY]: {
          running: false,
          startedAt: Date.now(),
          cursorIndex: nextCursor,
          subscriptionIds: params.subscriptionIds,
          maxPerBoard: params.maxPerBoard,
        } satisfies SyncSessionState,
      });
      const resumeDelayMins = Math.max(1, Math.ceil(maxRetryAfterSec / 60));
      await chrome.alarms.create(SYNC_RESUME_ALARM, { delayInMinutes: resumeDelayMins });
    } else {
      await chrome.storage.session.remove(SYNC_STATE_SESSION_KEY);
      if (maxRetryAfterSec > 5) {
        await chrome.alarms.create(SYNC_RESUME_ALARM, {
          delayInMinutes: Math.max(1, Math.ceil(maxRetryAfterSec / 60)),
        });
      }
      const prefs = await getPreferences();
      if (prefs.autoSyncHours >= 1) {
        await chrome.alarms.create(SYNC_PERIODIC_ALARM, {
          delayInMinutes: prefs.autoSyncHours * 60,
        });
      }
    }

    return {
      runId,
      boardsChecked: run.boardsChecked,
      jobsAdded: run.jobsAdded,
      hasMore,
      errors: run.errors,
    };
  } catch (err) {
    run.status = 'failed';
    run.finishedAt = new Date().toISOString();
    await saveSyncRun(run);
    await chrome.storage.session.remove(SYNC_STATE_SESSION_KEY);
    throw err;
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    await chrome.contextMenus.removeAll();
    chrome.contextMenus.create({
      id: CONTEXT_MENU_ID,
      title: 'Save Job to LangHire',
      contexts: ['page'],
      documentUrlPatterns: ['https://*/*'],
    });
    await clearStaleSyncLock();
  })();
});

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    await clearStaleSyncLock();
  })();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === CONTEXT_MENU_ID && tab?.id !== undefined) {
    void captureActiveTabJob(tab.id);
  }
});

chrome.commands.onCommand.addListener((command) => {
  if (command !== 'save-job') return;
  void (async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const url = tab?.url || '';
      const allowedUrl =
        url.startsWith('https://') ||
        (__LANGHIRE_E2E__ && (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')));
      if (tab?.id !== undefined && allowedUrl) {
        await captureActiveTabJob(tab.id);
      }
    } catch {
      // Ignore restricted chrome:// or CWS pages
    }
  })();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === VAULT_AUTOLOCK_ALARM) {
    void chrome.storage.session.remove(VAULT_SESSION_KEY);
  } else if (alarm.name === SYNC_RESUME_ALARM || alarm.name === SYNC_PERIODIC_ALARM) {
    void (async () => {
      const stored = await chrome.storage.session.get(SYNC_STATE_SESSION_KEY);
      const state = stored[SYNC_STATE_SESSION_KEY] as SyncSessionState | undefined;
      await syncBoards({
        subscriptionIds: alarm.name === SYNC_RESUME_ALARM ? state?.subscriptionIds : undefined,
        maxPerBoard: alarm.name === SYNC_RESUME_ALARM ? state?.maxPerBoard : undefined,
      }).catch(() => {});
    })();
  }
});

chrome.runtime.onMessage.addListener(
  (
    message: SwRequest,
    sender: chrome.runtime.MessageSender,
    sendResponse: (resp: ApiResponse<unknown>) => void
  ) => {
    (async () => {
      if (!isTrustedExtensionSender(sender)) {
        sendResponse({
          ok: false,
          error: {
            code: 'UNAUTHORIZED_SENDER',
            message: 'Privileged Service Worker calls are restricted to trusted extension pages.',
          },
        });
        return;
      }

      try {
        switch (message?.type) {
          case 'VAULT_STATUS': {
            sendResponse({ ok: true, data: await handleVaultStatus() });
            return;
          }
          case 'VAULT_INIT': {
            sendResponse({ ok: true, data: await handleVaultInit(message.payload) });
            return;
          }
          case 'VAULT_OPEN': {
            try {
              sendResponse({ ok: true, data: await handleVaultOpen(message.payload.passphrase) });
            } catch (err) {
              if (err instanceof Error && err.name === 'VAULT_NOT_INITIALIZED') {
                sendResponse({
                  ok: false,
                  error: { code: 'VAULT_NOT_INITIALIZED', message: err.message },
                });
                return;
              }
              sendResponse({
                ok: false,
                error: { code: 'INVALID_PASSPHRASE', message: 'Invalid vault passphrase.' },
              });
            }
            return;
          }
          case 'VAULT_LOCK': {
            await chrome.storage.session.remove(VAULT_SESSION_KEY);
            await chrome.alarms.clear(VAULT_AUTOLOCK_ALARM);
            sendResponse({ ok: true, data: { isOpen: false, configuredProviders: [] } });
            return;
          }
          case 'VAULT_RESET': {
            await chrome.storage.local.remove(VAULT_LOCAL_KEY);
            await chrome.storage.session.remove(VAULT_SESSION_KEY);
            await chrome.alarms.clear(VAULT_AUTOLOCK_ALARM);
            sendResponse({ ok: true, data: { isOpen: false, configuredProviders: [] } });
            return;
          }
          case 'VAULT_SET_SECRET': {
            const data = await handleVaultSetOrDeleteSecret(
              message.payload.provider,
              message.payload.apiKey
            );
            sendResponse({ ok: true, data });
            return;
          }
          case 'VAULT_DELETE_SECRET': {
            const data = await handleVaultSetOrDeleteSecret(message.payload.provider, null);
            sendResponse({ ok: true, data });
            return;
          }
          case 'DETECT_BOARD': {
            if (!isValidBoardInputFormat(message.payload.input)) {
              sendResponse({
                ok: false,
                error: {
                  code: 'INVALID_BOARD_URL',
                  message: 'Enter a valid Greenhouse, Lever (US/global), or Ashby board URL or company slug.',
                },
              });
              return;
            }
            const found = await probeBoard(message.payload.input);
            if (!found) {
              sendResponse({
                ok: false,
                error: {
                  code: 'BOARD_NOT_FOUND',
                  message: 'Could not detect an active Greenhouse, Lever, or Ashby board.',
                },
              });
              return;
            }
            sendResponse({ ok: true, data: found satisfies DetectBoardResponse });
            return;
          }
          case 'SYNC_BOARDS': {
            try {
              const result = await syncBoards(message.payload);
              sendResponse({ ok: true, data: result });
            } catch (err) {
              if (err instanceof Error && err.name === 'SYNC_ALREADY_RUNNING') {
                sendResponse({
                  ok: false,
                  error: { code: 'SYNC_ALREADY_RUNNING', message: err.message },
                });
                return;
              }
              throw err;
            }
            return;
          }
          case 'GET_OLLAMA_MODELS': {
            const origin = getProviderOriginPattern('ollama', message.payload.baseUrl);
            if (!origin) {
              sendResponse({
                ok: false,
                error: {
                  code: 'PROVIDER_PERMISSION_DENIED',
                  message: 'Ollama URL must use http://localhost or http://127.0.0.1.',
                },
              });
              return;
            }
            const hasPerm = await chrome.permissions.contains({ origins: [origin] });
            if (!hasPerm) {
              sendResponse({
                ok: false,
                error: {
                  code: 'PROVIDER_PERMISSION_DENIED',
                  message: `Missing optional host permission for ${origin}`,
                },
              });
              return;
            }
            const models = await listOllamaModels(message.payload.baseUrl);
            sendResponse({ ok: true, data: { models } });
            return;
          }
          case 'TEST_LLM_CONNECTION': {
            const { provider, model, baseUrl } = message.payload;
            const origin = getProviderOriginPattern(provider, baseUrl);
            if (!origin) {
              sendResponse({
                ok: false,
                error: {
                  code: 'PROVIDER_PERMISSION_DENIED',
                  message: `Endpoint URL is not in declared v1.0 permissions for ${provider}.`,
                },
              });
              return;
            }
            const hasPerm = await chrome.permissions.contains({ origins: [origin] });
            if (!hasPerm) {
              sendResponse({
                ok: false,
                error: {
                  code: 'PROVIDER_PERMISSION_DENIED',
                  message: `Missing optional host permission for ${origin}`,
                },
              });
              return;
            }
            let apiKey: string | undefined;
            if (provider === 'openai_compatible') {
              const secrets = await resolveOpenSecrets();
              apiKey = secrets?.[provider];
            } else if (provider !== 'ollama') {
              const secrets = await resolveOpenSecrets();
              if (!secrets) {
                sendResponse({
                  ok: false,
                  error: { code: 'VAULT_LOCKED', message: 'Open the vault before calling an LLM.' },
                });
                return;
              }
              apiKey = secrets[provider];
              if (!apiKey) {
                sendResponse({
                  ok: false,
                  error: {
                    code: 'LLM_NOT_CONFIGURED',
                    message: `No API key saved for ${provider}.`,
                  },
                });
                return;
              }
            }
            const data = await testLlmConnection({ provider, model, apiKey, baseUrl });
            sendResponse({ ok: true, data });
            return;
          }
          case 'SUGGEST_UNMAPPED_FIELDS': {
            const db = await getDb();
            const cfgRow = await db.get('settings', 'llm_config');
            const cfg = cfgRow ? (cfgRow.value as LlmConfig) : null;
            if (!cfg || !cfg.provider || !cfg.model) {
              sendResponse({
                ok: false,
                error: { code: 'LLM_NOT_CONFIGURED', message: 'Configure a BYO-LLM provider first.' },
              });
              return;
            }
            const origin = getProviderOriginPattern(cfg.provider, cfg.baseUrl);
            if (!origin) {
              sendResponse({
                ok: false,
                error: {
                  code: 'PROVIDER_PERMISSION_DENIED',
                  message: `Endpoint URL is not in declared v1.0 permissions for ${cfg.provider}.`,
                },
              });
              return;
            }
            const hasPerm = await chrome.permissions.contains({ origins: [origin] });
            if (!hasPerm) {
              sendResponse({
                ok: false,
                error: {
                  code: 'PROVIDER_PERMISSION_DENIED',
                  message: `Missing optional host permission for ${origin}`,
                },
              });
              return;
            }
            let apiKey: string | undefined;
            if (cfg.provider === 'openai_compatible') {
              const secrets = await resolveOpenSecrets();
              apiKey = secrets?.[cfg.provider];
            } else if (cfg.provider !== 'ollama') {
              const secrets = await resolveOpenSecrets();
              if (!secrets) {
                sendResponse({
                  ok: false,
                  error: { code: 'VAULT_LOCKED', message: 'Open the vault before calling an LLM.' },
                });
                return;
              }
              apiKey = secrets[cfg.provider];
              if (!apiKey) {
                sendResponse({
                  ok: false,
                  error: {
                    code: 'LLM_NOT_CONFIGURED',
                    message: `No API key stored for ${cfg.provider}.`,
                  },
                });
                return;
              }
            }
            const profile = await getProfile();
            const result = await callLlmForAnswers(
              { provider: cfg.provider, model: cfg.model, apiKey, baseUrl: cfg.baseUrl },
              profile,
              message.payload.jobContext,
              message.payload.unmappedFields
            );
            sendResponse({ ok: true, data: result satisfies SuggestUnmappedFieldsResponse });
            return;
          }
          case 'UPDATE_AUTO_SYNC': {
            const hrs = message.payload.autoSyncHours;
            if (!hrs || hrs < 1) {
              await chrome.alarms.clear(SYNC_PERIODIC_ALARM);
            } else {
              await chrome.alarms.create(SYNC_PERIODIC_ALARM, {
                delayInMinutes: Math.max(1, hrs) * 60,
              });
            }
            sendResponse({ ok: true, data: { autoSyncHours: hrs >= 1 ? hrs : 0 } });
            return;
          }
          case 'UPDATE_AUTO_LOCK': {
            const mins = Math.max(5, message.payload.autoLockMinutes || 240);
            const session = await getSessionVault();
            if (session?.isOpen) {
              await scheduleVaultAutolock(mins);
            }
            sendResponse({ ok: true, data: { autoLockMinutes: mins } });
            return;
          }
          default: {
            sendResponse({
              ok: false,
              error: { code: 'INVALID_MESSAGE', message: 'Unknown message type.' },
            });
          }
        }
      } catch (err) {
        if (err instanceof LlmAdapterError) {
          sendResponse({
            ok: false,
            error: { code: err.code, message: err.message },
          });
          return;
        }
        if (
          err instanceof Error &&
          (err.name === 'VAULT_LOCKED' ||
            err.name === 'VAULT_ALREADY_INITIALIZED' ||
            err.name === 'VAULT_NOT_INITIALIZED' ||
            err.name === 'INVALID_PASSPHRASE')
        ) {
          sendResponse({
            ok: false,
            error: {
              code: err.name as
                | 'VAULT_LOCKED'
                | 'VAULT_ALREADY_INITIALIZED'
                | 'VAULT_NOT_INITIALIZED'
                | 'INVALID_PASSPHRASE',
              message: err.message,
            },
          });
          return;
        }
        sendResponse({
          ok: false,
          error: {
            code: 'INTERNAL_ERROR',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
    })();
    return true;
  }
);

if (__LANGHIRE_E2E__) {
  (globalThis as unknown as {
    __langhireE2e?: {
      captureActiveTabJob: typeof captureActiveTabJob;
      syncBoards: typeof syncBoards;
    };
  }).__langhireE2e = {
    captureActiveTabJob,
    syncBoards,
  };
}
