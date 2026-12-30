import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { z } from 'zod';
import type {
  AppPreferences,
  BoardAdapter,
  BoardSubscription,
  CandidateProfile,
  JobRecord,
  LlmConfig,
  OnboardingState,
  QaEntry,
  ResumeRecord,
  SyncRun,
} from './types.js';
import { DEFAULT_BOARD_FILTERS, EMPTY_PROFILE } from './types.js';
import { normalizeQuestion } from './utils.js';

export const DB_NAME = 'langhire_db';
export const DB_VERSION = 1;
export const MAX_RESUMES = 5;
export const MAX_RESUME_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_TOTAL_RESUME_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_SYNC_RUNS = 50;

export type SettingValue =
  | CandidateProfile
  | LlmConfig
  | AppPreferences
  | OnboardingState;

interface LangHireDBSchema extends DBSchema {
  settings: {
    key: string;
    value: { key: string; value: SettingValue };
  };
  resumes: {
    key: number;
    value: ResumeRecord;
    indexes: {
      by_sha256: string;
    };
  };
  board_subscriptions: {
    key: number;
    value: BoardSubscription;
    indexes: {
      by_adapter_slug: [string, string];
    };
  };
  jobs: {
    key: number;
    value: JobRecord;
    indexes: {
      by_url_hash: string;
      by_status_collected: [string, string];
      by_company: string;
      by_sub_ext: [number, string];
    };
  };
  qa_repository: {
    key: number;
    value: QaEntry;
    indexes: {
      by_norm_domain: [string, string];
      by_times_seen: number;
    };
  };
  sync_runs: {
    key: string;
    value: SyncRun;
    indexes: {
      by_started_at: string;
    };
  };
}

let dbPromise: Promise<IDBPDatabase<LangHireDBSchema>> | null = null;

export class StorageQuotaError extends Error {
  readonly code = 'QUOTA_EXCEEDED';
  constructor(message = 'Browser storage quota exceeded. Delete old jobs or resumes and retry.') {
    super(message);
    this.name = 'StorageQuotaError';
  }
}

export async function getDb(): Promise<IDBPDatabase<LangHireDBSchema>> {
  if (!dbPromise) {
    dbPromise = openDB<LangHireDBSchema>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('settings')) {
          db.createObjectStore('settings', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('resumes')) {
          const store = db.createObjectStore('resumes', {
            keyPath: 'id',
            autoIncrement: true,
          });
          store.createIndex('by_sha256', 'sha256', { unique: true });
        }
        if (!db.objectStoreNames.contains('board_subscriptions')) {
          const store = db.createObjectStore('board_subscriptions', {
            keyPath: 'id',
            autoIncrement: true,
          });
          store.createIndex('by_adapter_slug', ['adapter', 'boardSlug'], {
            unique: true,
          });
        }
        if (!db.objectStoreNames.contains('jobs')) {
          const store = db.createObjectStore('jobs', {
            keyPath: 'id',
            autoIncrement: true,
          });
          store.createIndex('by_url_hash', 'urlHash', { unique: true });
          store.createIndex('by_status_collected', ['status', 'collectedAt'], {
            unique: false,
          });
          store.createIndex('by_company', 'company', { unique: false });
          store.createIndex('by_sub_ext', ['subscriptionId', 'externalId'], {
            unique: false,
          });
        }
        if (!db.objectStoreNames.contains('qa_repository')) {
          const store = db.createObjectStore('qa_repository', {
            keyPath: 'id',
            autoIncrement: true,
          });
          store.createIndex('by_norm_domain', ['normalized', 'sourceDomain'], {
            unique: true,
          });
          store.createIndex('by_times_seen', 'timesSeen', { unique: false });
        }
        if (!db.objectStoreNames.contains('sync_runs')) {
          const store = db.createObjectStore('sync_runs', { keyPath: 'id' });
          store.createIndex('by_started_at', 'startedAt', { unique: false });
        }
      },
      blocked() {
        // Another extension context holds an older version open
      },
      blocking() {
        if (dbPromise) {
          dbPromise.then((d) => d.close()).catch(() => {});
          dbPromise = null;
        }
      },
      terminated() {
        dbPromise = null;
      },
    });
  }
  const db = await dbPromise;
  db.onversionchange = () => {
    db.close();
    dbPromise = null;
  };
  return db;
}

async function withQuotaGuard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DOMException && err.name === 'QuotaExceededError') {
      throw new StorageQuotaError();
    }
    throw err;
  }
}

export async function getSetting<T extends SettingValue>(
  key: 'candidate_profile' | 'llm_config' | 'app_preferences' | 'onboarding_state',
  fallback: T
): Promise<T> {
  const db = await getDb();
  const row = await db.get('settings', key);
  return row ? (row.value as T) : fallback;
}

export async function setSetting<T extends SettingValue>(
  key: 'candidate_profile' | 'llm_config' | 'app_preferences' | 'onboarding_state',
  value: T
): Promise<void> {
  await withQuotaGuard(async () => {
    const db = await getDb();
    await db.put('settings', { key, value });
  });
}

export async function getProfile(): Promise<CandidateProfile> {
  return getSetting('candidate_profile', EMPTY_PROFILE);
}

export async function getPreferences(): Promise<AppPreferences> {
  return getSetting('app_preferences', {
    autoSyncHours: 0,
    defaultFilters: DEFAULT_BOARD_FILTERS,
  });
}

export async function listResumes(): Promise<ResumeRecord[]> {
  const db = await getDb();
  return db.getAll('resumes');
}

export async function addResume(
  record: Omit<ResumeRecord, 'id'>
): Promise<number> {
  if (record.byteSize > MAX_RESUME_BYTES) {
    throw new Error(`Resume exceeds 5 MB limit (${record.byteSize} bytes)`);
  }
  return withQuotaGuard(async () => {
    const db = await getDb();
    const tx = db.transaction('resumes', 'readwrite');
    const existing = await tx.store.getAll();
    const duplicate = existing.find((r) => r.sha256 === record.sha256);
    if (duplicate && duplicate.id !== undefined) {
      await tx.done;
      return duplicate.id;
    }
    if (existing.length >= MAX_RESUMES) {
      throw new Error(`Maximum of ${MAX_RESUMES} stored resumes reached.`);
    }
    const totalBytes = existing.reduce((sum, r) => sum + r.byteSize, 0) + record.byteSize;
    if (totalBytes > MAX_TOTAL_RESUME_BYTES) {
      throw new Error('Total stored resume size exceeds 25 MB limit.');
    }
    const makeDefault = record.isDefault || existing.length === 0;
    if (makeDefault) {
      for (const row of existing) {
        if (row.isDefault) {
          await tx.store.put({ ...row, isDefault: false });
        }
      }
    }
    const id = await tx.store.add({ ...record, isDefault: makeDefault });
    await tx.done;
    return id;
  });
}

export async function setDefaultResume(resumeId: number): Promise<void> {
  await withQuotaGuard(async () => {
    const db = await getDb();
    const tx = db.transaction('resumes', 'readwrite');
    const all = await tx.store.getAll();
    let found = false;
    for (const row of all) {
      const nextDefault = row.id === resumeId;
      if (nextDefault) found = true;
      if (row.isDefault !== nextDefault) {
        await tx.store.put({ ...row, isDefault: nextDefault });
      }
    }
    if (!found) {
      throw new Error(`Resume ${resumeId} not found`);
    }
    await tx.done;
  });
}

export async function upsertJob(
  incoming: Omit<JobRecord, 'id' | 'status' | 'resumeId' | 'collectedAt' | 'appliedAt' | 'updatedAt'> & {
    status?: JobRecord['status'];
  }
): Promise<{ id: number; duplicate: boolean }> {
  return withQuotaGuard(async () => {
    const db = await getDb();
    const tx = db.transaction('jobs', 'readwrite');
    const now = new Date().toISOString();

    let existing: JobRecord | undefined;
    if (incoming.subscriptionId !== null && incoming.externalId !== null) {
      existing = await tx.store
        .index('by_sub_ext')
        .get([incoming.subscriptionId, incoming.externalId]);
    }
    if (!existing) {
      existing = await tx.store.index('by_url_hash').get(incoming.urlHash);
    }

    if (existing && existing.id !== undefined) {
      // Guard unique by_url_hash when a board updates a posting's canonicalUrl to match an already-saved URL
      let targetRow = existing;
      if (existing.urlHash !== incoming.urlHash) {
        const collision = await tx.store.index('by_url_hash').get(incoming.urlHash);
        if (collision && collision.id !== undefined && collision.id !== existing.id) {
          targetRow = collision;
        }
      }
      await tx.store.put({
        ...targetRow,
        ...incoming,
        id: targetRow.id,
        status: targetRow.status,
        resumeId: targetRow.resumeId,
        collectedAt: targetRow.collectedAt,
        appliedAt: targetRow.appliedAt,
        updatedAt: now,
      });
      await tx.done;
      return { id: targetRow.id!, duplicate: true };
    }

    const id = await tx.store.add({
      ...incoming,
      status: incoming.status ?? 'pending',
      resumeId: null,
      collectedAt: now,
      appliedAt: null,
      updatedAt: now,
    });
    await tx.done;
    return { id, duplicate: false };
  });
}

export async function listJobs(): Promise<JobRecord[]> {
  const db = await getDb();
  const rows = await db.getAll('jobs');
  return rows.sort((a, b) => b.collectedAt.localeCompare(a.collectedAt));
}

export async function updateJobStatus(
  jobId: number,
  status: JobRecord['status'],
  resumeId?: number | null
): Promise<void> {
  await withQuotaGuard(async () => {
    const db = await getDb();
    const tx = db.transaction('jobs', 'readwrite');
    const existing = await tx.store.get(jobId);
    if (!existing) throw new Error(`Job ${jobId} not found`);
    const now = new Date().toISOString();
    await tx.store.put({
      ...existing,
      status,
      resumeId: resumeId !== undefined ? resumeId : existing.resumeId,
      appliedAt: status === 'applied' ? existing.appliedAt ?? now : existing.appliedAt,
      updatedAt: now,
    });
    await tx.done;
  });
}

export async function upsertSubscription(
  sub: Omit<BoardSubscription, 'id' | 'createdAt' | 'lastSyncedAt' | 'lastError' | 'consecutiveFailures'>
): Promise<number> {
  return withQuotaGuard(async () => {
    const db = await getDb();
    const tx = db.transaction('board_subscriptions', 'readwrite');
    const existing = await tx.store
      .index('by_adapter_slug')
      .get([sub.adapter, sub.boardSlug]);
    if (existing && existing.id !== undefined) {
      await tx.store.put({
        ...existing,
        ...sub,
        id: existing.id,
      });
      await tx.done;
      return existing.id;
    }
    const id = await tx.store.add({
      ...sub,
      lastSyncedAt: null,
      lastError: null,
      consecutiveFailures: 0,
      createdAt: new Date().toISOString(),
    });
    await tx.done;
    return id;
  });
}

export async function listSubscriptions(): Promise<BoardSubscription[]> {
  const db = await getDb();
  return db.getAll('board_subscriptions');
}

export async function upsertQaEntry(params: {
  question: string;
  answer: string;
  questionType: QaEntry['questionType'];
  sourceDomain?: string;
}): Promise<number> {
  return withQuotaGuard(async () => {
    const db = await getDb();
    const tx = db.transaction('qa_repository', 'readwrite');
    const normalized = normalizeQuestion(params.question);
    const domain = (params.sourceDomain ?? '').toLowerCase();
    const existing = await tx.store
      .index('by_norm_domain')
      .get([normalized, domain]);
    const now = new Date().toISOString();

    if (existing && existing.id !== undefined) {
      await tx.store.put({
        ...existing,
        question: params.question,
        answer: params.answer,
        questionType: params.questionType,
        timesSeen: existing.timesSeen + 1,
        updatedAt: now,
      });
      await tx.done;
      return existing.id;
    }
    const id = await tx.store.add({
      question: params.question,
      normalized,
      answer: params.answer,
      questionType: params.questionType,
      sourceDomain: domain,
      timesSeen: 1,
      createdAt: now,
      updatedAt: now,
    });
    await tx.done;
    return id;
  });
}

export async function listQaEntries(): Promise<QaEntry[]> {
  const db = await getDb();
  return db.getAll('qa_repository');
}

export async function saveSyncRun(run: SyncRun): Promise<void> {
  await withQuotaGuard(async () => {
    const db = await getDb();
    const tx = db.transaction('sync_runs', 'readwrite');
    await tx.store.put(run);
    const all = await tx.store.index('by_started_at').getAll();
    if (all.length > MAX_SYNC_RUNS) {
      const toDelete = all.slice(0, all.length - MAX_SYNC_RUNS);
      for (const old of toDelete) {
        await tx.store.delete(old.id);
      }
    }
    await tx.done;
  });
}

export async function deleteResume(resumeId: number): Promise<void> {
  await withQuotaGuard(async () => {
    const db = await getDb();
    const tx = db.transaction('resumes', 'readwrite');
    const target = await tx.store.get(resumeId);
    if (!target) {
      await tx.done;
      return;
    }
    await tx.store.delete(resumeId);
    if (target.isDefault) {
      const remaining = (await tx.store.getAll()).sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt)
      );
      if (remaining[0]) {
        await tx.store.put({ ...remaining[0], isDefault: true });
      }
    }
    await tx.done;
  });
}

export async function updateJobDetails(
  jobId: number,
  patch: Partial<Pick<JobRecord, 'title' | 'company' | 'location' | 'applyUrl' | 'descriptionText'>>
): Promise<void> {
  await withQuotaGuard(async () => {
    const db = await getDb();
    const tx = db.transaction('jobs', 'readwrite');
    const existing = await tx.store.get(jobId);
    if (!existing) throw new Error(`Job ${jobId} not found`);
    await tx.store.put({
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    });
    await tx.done;
  });
}

export async function deleteSubscription(subscriptionId: number): Promise<void> {
  const db = await getDb();
  await db.delete('board_subscriptions', subscriptionId);
}

export async function deleteQaEntry(qaId: number): Promise<void> {
  const db = await getDb();
  await db.delete('qa_repository', qaId);
}

export async function listSyncRuns(): Promise<SyncRun[]> {
  const db = await getDb();
  const rows = await db.getAll('sync_runs');
  return rows.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export async function requestPersistentStorage(): Promise<boolean> {
  let granted = false;
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
      granted = await navigator.storage.persist();
    }
  } catch {
    granted = false;
  }
  const current = await getSetting<OnboardingState>('onboarding_state', {
    completed: false,
  });
  await setSetting('onboarding_state', {
    ...current,
    persistentStorageGranted: granted,
  });
  return granted;
}

export const MAX_BACKUP_IMPORT_BYTES = 25 * 1024 * 1024;

const BoardFiltersSchema = z.object({
  titleInclude: z.array(z.string()),
  titleExclude: z.array(z.string()),
  locations: z.array(z.string()),
  remoteOnly: z.boolean(),
  maxPerBoard: z.number().int().min(1).max(200),
});

const BackupSubscriptionSchema = z.object({
  adapter: z.enum(['greenhouse', 'lever', 'ashby']),
  boardSlug: z.string().min(1),
  displayName: z.string().min(1),
  filters: BoardFiltersSchema,
  enabled: z.boolean(),
  lastSyncedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  consecutiveFailures: z.number().int().min(0),
  createdAt: z.string(),
});

const BackupJobSchema = z.object({
  canonicalUrl: z.string().min(1),
  urlHash: z.string().regex(/^[0-9a-f]{64}$/),
  source: z.enum(['greenhouse', 'lever', 'ashby', 'linkedin_capture', 'manual_url']),
  subscriptionRef: z
    .object({
      adapter: z.enum(['greenhouse', 'lever', 'ashby']),
      boardSlug: z.string().min(1),
    })
    .nullable(),
  externalId: z.string().nullable(),
  applyUrl: z.string().nullable(),
  atsPlatform: z
    .enum([
      'greenhouse',
      'lever',
      'ashby',
      'workday',
      'icims',
      'smartrecruiters',
      'linkedin_reference',
      'custom',
    ])
    .nullable(),
  title: z.string(),
  company: z.string(),
  location: z.string(),
  isRemote: z.boolean().nullable(),
  department: z.string().nullable(),
  salaryText: z.string().nullable(),
  descriptionText: z.string(),
  status: z.enum(['pending', 'applied', 'skipped', 'archived']),
  collectedAt: z.string(),
  appliedAt: z.string().nullable(),
  updatedAt: z.string(),
});

const BackupQaSchema = z.object({
  question: z.string().min(1),
  normalized: z.string().min(1),
  answer: z.string(),
  questionType: z.enum([
    'text',
    'textarea',
    'select',
    'radio',
    'checkbox',
    'combobox',
    'number',
    'date',
  ]),
  sourceDomain: z.string(),
  timesSeen: z.number().int().min(0),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const BackupV1Schema = z.object({
  exportVersion: z.literal(1),
  exportedAt: z.string().min(1),
  settings: z.record(
    z.enum(['candidate_profile', 'llm_config', 'app_preferences', 'onboarding_state']),
    z.unknown()
  ),
  board_subscriptions: z.array(BackupSubscriptionSchema),
  jobs: z.array(BackupJobSchema),
  qa_repository: z.array(BackupQaSchema),
});

export type BackupV1 = {
  exportVersion: 1;
  exportedAt: string;
  settings: Partial<
    Record<
      'candidate_profile' | 'llm_config' | 'app_preferences' | 'onboarding_state',
      SettingValue
    >
  >;
  board_subscriptions: Array<Omit<BoardSubscription, 'id'>>;
  jobs: Array<
    Omit<JobRecord, 'id' | 'subscriptionId' | 'resumeId'> & {
      subscriptionRef: { adapter: BoardAdapter; boardSlug: string } | null;
    }
  >;
  qa_repository: Array<Omit<QaEntry, 'id'>>;
};

export interface ImportBackupResult {
  settingsImported: number;
  subscriptionsImported: number;
  jobsImported: number;
  jobsSkipped: number;
  qaImported: number;
}

export function parseAndValidateBackupJson(rawText: string): BackupV1 {
  const byteLength = new TextEncoder().encode(rawText).byteLength;
  if (byteLength > MAX_BACKUP_IMPORT_BYTES) {
    throw new Error(`Backup file exceeds 25 MB limit (${byteLength} bytes).`);
  }
  const parsed = JSON.parse(rawText);
  const checked = BackupV1Schema.safeParse(parsed);
  if (!checked.success) {
    throw new Error(`Invalid backup format: ${checked.error.issues[0]?.message ?? checked.error.message}`);
  }
  return checked.data as BackupV1;
}

export async function exportBackupJson(): Promise<string> {
  const db = await getDb();
  const [settingsRows, subs, jobs, qa] = await Promise.all([
    db.getAll('settings'),
    db.getAll('board_subscriptions'),
    db.getAll('jobs'),
    db.getAll('qa_repository'),
  ]);

  const allowedKeys = new Set([
    'candidate_profile',
    'llm_config',
    'app_preferences',
    'onboarding_state',
  ]);
  const settings: BackupV1['settings'] = {};
  for (const row of settingsRows) {
    if (!allowedKeys.has(row.key)) continue;
    settings[row.key as keyof BackupV1['settings']] = row.value;
  }

  const subById = new Map<number, { adapter: BoardAdapter; boardSlug: string }>();
  const exportedSubs: BackupV1['board_subscriptions'] = subs.map(({ id, ...rest }) => {
    if (id !== undefined) {
      subById.set(id, { adapter: rest.adapter, boardSlug: rest.boardSlug });
    }
    return rest;
  });

  const exportedJobs: BackupV1['jobs'] = jobs.map(
    ({ id: _id, subscriptionId, resumeId: _resumeId, ...rest }) => ({
      ...rest,
      subscriptionRef:
        subscriptionId !== null ? subById.get(subscriptionId) ?? null : null,
    })
  );

  const exportedQa: BackupV1['qa_repository'] = qa.map(({ id: _id, ...rest }) => rest);

  const payload: BackupV1 = {
    exportVersion: 1,
    exportedAt: new Date().toISOString(),
    settings,
    board_subscriptions: exportedSubs,
    jobs: exportedJobs,
    qa_repository: exportedQa,
  };
  return JSON.stringify(payload, null, 2);
}

export async function importBackupJson(
  rawText: string,
  mode: 'merge' | 'replace_all'
): Promise<ImportBackupResult> {
  const backup = parseAndValidateBackupJson(rawText);

  return withQuotaGuard(async () => {
    const db = await getDb();
    const tx = db.transaction(
      ['settings', 'board_subscriptions', 'jobs', 'qa_repository'],
      'readwrite'
    );
    const settingsStore = tx.objectStore('settings');
    const subsStore = tx.objectStore('board_subscriptions');
    const jobsStore = tx.objectStore('jobs');
    const qaStore = tx.objectStore('qa_repository');

    if (mode === 'replace_all') {
      await Promise.all([
        settingsStore.clear(),
        subsStore.clear(),
        jobsStore.clear(),
        qaStore.clear(),
      ]);
    }

    const result: ImportBackupResult = {
      settingsImported: 0,
      subscriptionsImported: 0,
      jobsImported: 0,
      jobsSkipped: 0,
      qaImported: 0,
    };

    // 1. Settings (skip existing non-empty keys in merge mode)
    for (const [key, value] of Object.entries(backup.settings)) {
      if (value === undefined) continue;
      if (mode === 'merge') {
        const existing = await settingsStore.get(key);
        if (existing) continue;
      }
      await settingsStore.put({ key, value: value as SettingValue });
      result.settingsImported += 1;
    }

    // 2. Subscriptions & subscriptionRef -> local ID map
    const subIdMap = new Map<string, number>();
    const existingSubs = await subsStore.getAll();
    for (const s of existingSubs) {
      if (s.id !== undefined) {
        subIdMap.set(`${s.adapter}:${s.boardSlug.toLowerCase()}`, s.id);
      }
    }
    for (const sub of backup.board_subscriptions) {
      const k = `${sub.adapter}:${sub.boardSlug.toLowerCase()}`;
      const existingId = subIdMap.get(k);
      if (existingId !== undefined) {
        if (mode === 'replace_all') {
          await subsStore.put({ ...sub, id: existingId });
          result.subscriptionsImported += 1;
        }
      } else {
        const newId = await subsStore.add(sub);
        subIdMap.set(k, newId);
        result.subscriptionsImported += 1;
      }
    }

    // 3. Jobs (remap subscriptionRef, resumeId always null, preserve applied in merge)
    for (const job of backup.jobs) {
      const { subscriptionRef, ...rest } = job;
      const mappedSubId = subscriptionRef
        ? subIdMap.get(`${subscriptionRef.adapter}:${subscriptionRef.boardSlug.toLowerCase()}`) ??
          null
        : null;

      if (mode === 'merge') {
        const existing = await jobsStore.index('by_url_hash').get(rest.urlHash);
        if (existing && existing.id !== undefined) {
          if (existing.status === 'applied') {
            result.jobsSkipped += 1;
            continue;
          }
          await jobsStore.put({
            ...existing,
            ...rest,
            id: existing.id,
            subscriptionId: mappedSubId ?? existing.subscriptionId,
            resumeId: existing.resumeId,
            status: rest.status === 'applied' ? 'applied' : existing.status,
            appliedAt: rest.appliedAt ?? existing.appliedAt,
          });
          result.jobsImported += 1;
          continue;
        }
      }

      await jobsStore.add({
        ...rest,
        subscriptionId: mappedSubId,
        resumeId: null,
      });
      result.jobsImported += 1;
    }

    // 4. Q&A repository (preserve newer updatedAt in merge mode)
    for (const entry of backup.qa_repository) {
      const domain = (entry.sourceDomain ?? '').toLowerCase();
      if (mode === 'merge') {
        const existing = await qaStore
          .index('by_norm_domain')
          .get([entry.normalized, domain]);
        if (existing && existing.id !== undefined) {
          if (existing.updatedAt >= entry.updatedAt) {
            continue;
          }
          await qaStore.put({ ...entry, sourceDomain: domain, id: existing.id });
          result.qaImported += 1;
          continue;
        }
      }
      await qaStore.add({ ...entry, sourceDomain: domain });
      result.qaImported += 1;
    }

    await tx.done;
    return result;
  });
}

export async function archiveStalePendingJobs(olderThanDays = 90): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanDays * 86_400_000).toISOString();
  const db = await getDb();
  const tx = db.transaction('jobs', 'readwrite');
  const pending = await tx.store.index('by_status_collected').getAll(
    IDBKeyRange.bound(['pending', ''], ['pending', cutoff])
  );
  const now = new Date().toISOString();
  for (const job of pending) {
    await tx.store.put({ ...job, status: 'archived', updatedAt: now });
  }
  await tx.done;
  return pending.length;
}
