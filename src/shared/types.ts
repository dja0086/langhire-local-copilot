export type AtsPlatform =
  | 'greenhouse'
  | 'lever'
  | 'ashby'
  | 'workday'
  | 'icims'
  | 'smartrecruiters'
  | 'linkedin_reference'
  | 'custom';

export type BoardAdapter = 'greenhouse' | 'lever' | 'ashby';

export type LlmProvider =
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'openrouter'
  | 'ollama'
  | 'openai_compatible';

export type FieldControlType =
  | 'text'
  | 'textarea'
  | 'select'
  | 'radio'
  | 'checkbox'
  | 'combobox'
  | 'number'
  | 'date';

export type JobStatus = 'pending' | 'applied' | 'skipped' | 'archived';

export type VaultMode = 'passphrase' | 'convenience';

export interface BoardFilters {
  titleInclude: string[];
  titleExclude: string[];
  locations: string[];
  remoteOnly: boolean;
  maxPerBoard: number;
}

export interface CandidateProfile {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  location: {
    raw: string;
    city?: string;
    state?: string;
    zip?: string;
    country?: string;
  };
  headline: string;
  summary: string;
  linkedinUrl?: string;
  githubUrl?: string;
  portfolioUrl?: string;
  workAuthorization: string;
  visaSponsorship: boolean;
  positions: Array<{
    company: string;
    title: string;
    startDate?: string;
    endDate?: string;
    description?: string;
  }>;
  education: Array<{
    school: string;
    degree?: string;
    startDate?: string;
    endDate?: string;
  }>;
  skills: string[];
}

export interface LlmConfig {
  provider: LlmProvider;
  model: string;
  baseUrl?: string;
  autoLockMinutes: number;
}

export interface AppPreferences {
  autoSyncHours: number; // 0 = manual, >= 1 = scheduled alarm interval
  defaultFilters: BoardFilters;
}

export interface OnboardingState {
  completed: boolean;
  persistentStorageGranted?: boolean;
}

export interface ResumeRecord {
  id?: number;
  label: string;
  filename: string;
  sha256: string; // 64 lowercase hex
  byteSize: number; // <= 5 MB
  blob: Blob;
  extractedText: string;
  isDefault: boolean;
  createdAt: string;
}

export interface BoardSubscription {
  id?: number;
  adapter: BoardAdapter;
  boardSlug: string;
  displayName: string;
  filters: BoardFilters;
  enabled: boolean;
  lastSyncedAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  createdAt: string;
}

export interface JobRecord {
  id?: number;
  canonicalUrl: string;
  urlHash: string; // 64 lowercase hex SHA-256
  source: BoardAdapter | 'linkedin_capture' | 'manual_url';
  subscriptionId: number | null;
  externalId: string | null;
  applyUrl: string | null;
  atsPlatform: AtsPlatform | null;
  title: string;
  company: string;
  location: string;
  isRemote: boolean | null;
  department: string | null;
  salaryText: string | null;
  descriptionText: string;
  status: JobStatus;
  resumeId: number | null;
  collectedAt: string;
  appliedAt: string | null;
  updatedAt: string;
}

export interface QaEntry {
  id?: number;
  question: string;
  normalized: string;
  answer: string;
  questionType: FieldControlType;
  sourceDomain: string; // "" for global, never null
  timesSeen: number;
  createdAt: string;
  updatedAt: string;
}

export interface SyncRun {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  status: 'running' | 'completed' | 'failed';
  boardsChecked: number;
  jobsAdded: number;
  errors: Array<{ boardSlug: string; message: string }>;
}

export interface ProbedField {
  fid: string;
  frameId: number;
  label: string;
  type: FieldControlType;
  required: boolean;
  options?: string[];
}

export interface ProbeResult {
  eligible: boolean;
  origin: string;
  fields: ProbedField[];
  hasFileInput: boolean;
  unpermittedEmbedOrigins: string[];
}

export interface FilledField {
  fid: string;
  frameId: number;
  label: string;
  value: string | string[];
  source: 'profile' | 'qa' | 'llm';
  status: 'applied' | 'needs_manual';
}

export interface CapturedJobPayload {
  canonicalUrl: string;
  applyUrl: string | null;
  atsPlatform: AtsPlatform;
  title: string;
  company: string;
  location: string;
  descriptionText: string;
  isPartial: boolean;
}

export interface StarterBoardEntry {
  adapter: BoardAdapter;
  boardSlug: string;
  displayName: string;
  category: string;
}

export interface StarterBoardsCatalog {
  version: 1;
  generatedAt: string;
  boards: StarterBoardEntry[];
}

export const DEFAULT_BOARD_FILTERS: BoardFilters = {
  titleInclude: [],
  titleExclude: [],
  locations: [],
  remoteOnly: false,
  maxPerBoard: 50,
};

export const EMPTY_PROFILE: CandidateProfile = {
  firstName: '',
  lastName: '',
  email: '',
  phone: '',
  location: { raw: '' },
  headline: '',
  summary: '',
  workAuthorization: '',
  visaSponsorship: false,
  positions: [],
  education: [],
  skills: [],
};
