import type { LlmProvider, VaultMode } from './types.js';
import { base64ToUint8Array, uint8ArrayToBase64 } from './utils.js';

export const VAULT_LOCAL_KEY = 'llm_vault_v1';
export const VAULT_SESSION_KEY = 'vault_session';
export const PBKDF2_ITERATIONS = 600_000;

export type VaultSecretsMap = Partial<Record<LlmProvider, string>>;

export interface EncryptedVaultRecord {
  version: 1;
  mode: 'passphrase';
  saltB64: string; // 16 random bytes
  ivB64: string; // 12 random bytes
  ciphertextB64: string;
  updatedAt: string;
}

export interface ConvenienceVaultRecord {
  version: 1;
  mode: 'convenience';
  secrets: VaultSecretsMap;
  updatedAt: string;
}

export type StoredVaultRecord = EncryptedVaultRecord | ConvenienceVaultRecord;

export interface SessionVaultState {
  isOpen: boolean;
  mode: VaultMode;
  secrets: VaultSecretsMap;
  rawKeyB64?: string; // Exported AES-256 key kept strictly in RAM-only TRUSTED_CONTEXTS session storage
  openedAt: number;
}

export async function deriveAesKeyFromPassphrase(
  passphrase: string,
  salt: Uint8Array,
  iterations = PBKDF2_ITERATIONS
): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  const saltCopy = new Uint8Array(salt.byteLength);
  saltCopy.set(salt);
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltCopy.buffer,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
}

export async function importSessionAesKey(rawKeyB64: string): Promise<CryptoKey> {
  const raw = base64ToUint8Array(rawKeyB64);
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  return crypto.subtle.importKey(
    'raw',
    copy.buffer,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function exportSessionAesKey(key: CryptoKey): Promise<string> {
  const raw = await crypto.subtle.exportKey('raw', key);
  return uint8ArrayToBase64(new Uint8Array(raw));
}

export async function encryptSecrets(
  secrets: VaultSecretsMap,
  key: CryptoKey,
  salt: Uint8Array
): Promise<EncryptedVaultRecord> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const plaintext = new TextEncoder().encode(JSON.stringify(secrets));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plaintext
  );
  return {
    version: 1,
    mode: 'passphrase',
    saltB64: uint8ArrayToBase64(salt),
    ivB64: uint8ArrayToBase64(iv),
    ciphertextB64: uint8ArrayToBase64(new Uint8Array(ciphertext)),
    updatedAt: new Date().toISOString(),
  };
}

export async function decryptSecrets(
  record: EncryptedVaultRecord,
  key: CryptoKey
): Promise<VaultSecretsMap> {
  const iv = base64ToUint8Array(record.ivB64);
  const ivCopy = new Uint8Array(iv.byteLength);
  ivCopy.set(iv);
  const ciphertext = base64ToUint8Array(record.ciphertextB64);
  const ctCopy = new Uint8Array(ciphertext.byteLength);
  ctCopy.set(ciphertext);

  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: ivCopy },
    key,
    ctCopy
  );
  const parsed = JSON.parse(new TextDecoder().decode(decrypted)) as VaultSecretsMap;
  return parsed && typeof parsed === 'object' ? parsed : {};
}

export function listConfiguredProviders(secrets: VaultSecretsMap): LlmProvider[] {
  return (Object.keys(secrets) as LlmProvider[]).filter(
    (k) => typeof secrets[k] === 'string' && (secrets[k] as string).length > 0
  );
}
