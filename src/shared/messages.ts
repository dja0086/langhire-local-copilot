import type {
  BoardAdapter,
  LlmProvider,
  ProbedField,
  VaultMode,
} from './types.js';

export type ErrorCode =
  | 'UNAUTHORIZED_SENDER'
  | 'INVALID_MESSAGE'
  | 'SYNC_ALREADY_RUNNING'
  | 'INVALID_BOARD_URL'
  | 'BOARD_NOT_FOUND'
  | 'VAULT_LOCKED'
  | 'VAULT_NOT_INITIALIZED'
  | 'VAULT_ALREADY_INITIALIZED'
  | 'INVALID_PASSPHRASE'
  | 'LLM_NOT_CONFIGURED'
  | 'PROVIDER_PERMISSION_DENIED'
  | 'OLLAMA_ORIGIN_403'
  | 'LLM_AUTH_FAILED'
  | 'LLM_UNREACHABLE'
  | 'LLM_ERROR'
  | 'QUOTA_EXCEEDED'
  | 'INTERNAL_ERROR';

export type ApiResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ErrorCode; message: string } };

export type SwRequest =
  | {
      type: 'SYNC_BOARDS';
      payload: { subscriptionIds?: number[]; maxPerBoard?: number };
    }
  | {
      type: 'DETECT_BOARD';
      payload: { input: string };
    }
  | {
      type: 'SUGGEST_UNMAPPED_FIELDS';
      payload: {
        jobContext: {
          title: string;
          company: string;
          descriptionExcerpt: string;
        };
        unmappedFields: ProbedField[];
      };
    }
  | {
      type: 'VAULT_STATUS';
      payload: Record<string, never>;
    }
  | {
      type: 'VAULT_INIT';
      payload: { passphrase?: string; vaultMode: VaultMode };
    }
  | {
      type: 'VAULT_OPEN';
      payload: { passphrase: string };
    }
  | {
      type: 'VAULT_LOCK';
      payload: Record<string, never>;
    }
  | {
      type: 'VAULT_RESET';
      payload: Record<string, never>;
    }
  | {
      type: 'VAULT_SET_SECRET';
      payload: { provider: LlmProvider; apiKey: string };
    }
  | {
      type: 'VAULT_DELETE_SECRET';
      payload: { provider: LlmProvider };
    }
  | {
      type: 'TEST_LLM_CONNECTION';
      payload: { provider: LlmProvider; model: string; baseUrl?: string };
    }
  | {
      type: 'GET_OLLAMA_MODELS';
      payload: { baseUrl: string };
    }
  | {
      type: 'UPDATE_AUTO_SYNC';
      payload: { autoSyncHours: number };
    }
  | {
      type: 'UPDATE_AUTO_LOCK';
      payload: { autoLockMinutes: number };
    };

export interface SyncBoardsResponse {
  runId: string;
  boardsChecked: number;
  jobsAdded: number;
  hasMore: boolean;
  errors: Array<{ boardSlug: string; message: string }>;
}

export interface DetectBoardResponse {
  adapter: BoardAdapter;
  boardSlug: string;
  displayName: string;
  sampleJobCount: number;
}

export interface LlmSuggestionAnswer {
  fid: string;
  frameId: number;
  value: string | string[];
  confidence: 'high' | 'medium' | 'low';
}

export interface SuggestUnmappedFieldsResponse {
  answers: LlmSuggestionAnswer[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    estCostUsd: number;
  };
}

export interface VaultStatusResponse {
  initialized: boolean;
  vaultMode: VaultMode | null;
  isOpen: boolean;
  configuredProviders: LlmProvider[];
}

export interface WriteFrameValuesMessage {
  type: 'WRITE_FRAME_VALUES';
  pairs: Array<{ fid: string; value: string | string[] }>;
}

export interface WriteFrameValuesResponse {
  appliedCount: number;
  needsManualFids: string[];
}

export interface ResumeUploadChunkMessage {
  seq: number;
  total: number;
  filename: string;
  mimeType: string;
  chunkB64: string;
}

export interface ResumeUploadResultMessage {
  attached: boolean;
  fallbackMessage?: string;
}

export interface JobCapturedNotifyMessage {
  type: 'JOB_CAPTURED_NOTIFY';
  payload: {
    jobId: number;
    isDuplicate: boolean;
    isPartial: boolean;
  };
}
