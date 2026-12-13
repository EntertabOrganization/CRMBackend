import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError } from '../errors';

export type EvolutionConfig = {
  apiUrl: string;
  apiKey: string;
  credentialsKey: string;
  publicApiUrl: string;
};

type EnvSource = Record<string, string | undefined>;

const PLACEHOLDER_PREFIX = 'replace-with-';
const MIN_CREDENTIALS_KEY_LENGTH = 32;
const ENVELOPE_PREFIX = 'enc:v1';

function parseHttpUrl(raw: string | undefined, envName: string): string {
  const value = (raw ?? '').trim();
  if (!value) {
    throw new AppError(
      'WHATSAPP_CONFIG_INVALID',
      `${envName} must be configured before using WhatsApp Web.`,
      503,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new AppError('WHATSAPP_CONFIG_INVALID', `${envName} must be a valid HTTP or HTTPS URL.`, 503);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppError('WHATSAPP_CONFIG_INVALID', `${envName} must use the http or https protocol.`, 503);
  }
  return value.replace(/\/+$/, '');
}

/** Validates and returns the 32+ character key used to AES-256-GCM encrypt per-connection WhatsApp secrets. */
export function getWhatsappCredentialsKey(env: EnvSource = process.env): string {
  const key = (env.WHATSAPP_CREDENTIALS_KEY ?? '').trim();
  if (key.length < MIN_CREDENTIALS_KEY_LENGTH || key.startsWith(PLACEHOLDER_PREFIX)) {
    throw new AppError(
      'WHATSAPP_CONFIG_INVALID',
      'WHATSAPP_CREDENTIALS_KEY must be set to a secret of at least 32 characters.',
      503,
    );
  }
  return key;
}

/** Validates Evolution API & WhatsApp Web configuration. Never logs or echoes secret values. */
export function getEvolutionConfig(env: EnvSource = process.env): EvolutionConfig {
  const apiUrl = parseHttpUrl(env.EVOLUTION_API_URL, 'EVOLUTION_API_URL');
  const apiKey = (env.EVOLUTION_API_KEY ?? '').trim();
  if (!apiKey || apiKey.startsWith(PLACEHOLDER_PREFIX)) {
    throw new AppError(
      'WHATSAPP_CONFIG_INVALID',
      'EVOLUTION_API_KEY must be configured before using WhatsApp Web.',
      503,
    );
  }
  const credentialsKey = getWhatsappCredentialsKey(env);
  const publicApiUrl = parseHttpUrl(env.PUBLIC_API_URL, 'PUBLIC_API_URL');
  return { apiUrl, apiKey, credentialsKey, publicApiUrl };
}

export function isEvolutionConfigured(env: EnvSource = process.env): boolean {
  return Boolean((env.EVOLUTION_API_URL ?? '').trim());
}

/** Validates optional WhatsApp env vars when any of them are provided (used at startup). */
export function validateOptionalWhatsappEnv(env: EnvSource = process.env): void {
  const hasAny =
    Boolean((env.EVOLUTION_API_URL ?? '').trim()) ||
    Boolean((env.EVOLUTION_API_KEY ?? '').trim()) ||
    Boolean((env.WHATSAPP_CREDENTIALS_KEY ?? '').trim());
  if (!hasAny) return;
  getEvolutionConfig(env);
}

function deriveAesKey(credentialsKey: string): Buffer {
  return createHash('sha256').update(`whatsapp-credentials-v1:${credentialsKey}`).digest();
}

/** AES-256-GCM encrypts a per-connection secret (e.g., Evolution instance token or webhook secret). */
export function encryptWhatsappSecret(plaintext: string, env: EnvSource = process.env): string {
  if (!plaintext) {
    throw new AppError('WHATSAPP_SECRET_INVALID', 'Secret value cannot be empty.', 400);
  }
  const key = deriveAesKey(getWhatsappCredentialsKey(env));
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENVELOPE_PREFIX}.${iv.toString('base64url')}.${tag.toString('base64url')}.${ciphertext.toString('base64url')}`;
}

/** Decrypts an AES-256-GCM sealed per-connection WhatsApp secret. Never logs or returns plaintext in errors. */
export function decryptWhatsappSecret(sealed: string | null | undefined, env: EnvSource = process.env): string {
  if (!sealed) {
    throw new AppError('WHATSAPP_SECRET_UNREADABLE', 'Encrypted WhatsApp credentials are missing.', 500);
  }
  const parts = sealed.split('.');
  if (parts.length !== 4 || parts[0] !== ENVELOPE_PREFIX || !parts[1] || !parts[2] || !parts[3]) {
    throw new AppError('WHATSAPP_SECRET_UNREADABLE', 'Encrypted WhatsApp credentials have an invalid format.', 500);
  }
  const key = deriveAesKey(getWhatsappCredentialsKey(env));
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new AppError('WHATSAPP_SECRET_UNREADABLE', 'Encrypted WhatsApp credentials could not be decrypted.', 500);
  }
}

export function constantTimeEqual(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  if (leftBuf.length !== rightBuf.length) return false;
  return timingSafeEqual(leftBuf, rightBuf);
}
