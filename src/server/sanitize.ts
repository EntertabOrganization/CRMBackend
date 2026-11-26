import type { SafeUser, User } from './domain';

const SECRET_KEYS = new Set([
  'password',
  'passwordHash',
  'token',
  'tokenHash',
  'codeHash',
  'refreshToken',
  'accessToken',
  'credential',
  'secret',
  'apiKey',
]);

/** Phone and birth date are private to the account owner (see AuthService.me); coworkers and audit rows never get them. */
function publicMeta(meta: User['meta']): User['meta'] {
  if (!meta || !('profile' in meta)) return meta;
  const { profile: _profile, ...rest } = meta;
  return Object.keys(rest).length ? rest : null;
}

export function safeUser(user: User): SafeUser {
  return {
    id: user.id,
    firstName: user.firstName,
    lastName: user.lastName,
    email: user.email,
    settings: user.settings,
    meta: publicMeta(user.meta),
    status: user.status,
    emailVerifiedAt: user.emailVerifiedAt,
  };
}

export function sanitizeAuditPayload(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sanitizeAuditPayload);
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, inner]) => [
      key,
      SECRET_KEYS.has(key) ? '[REDACTED]' : sanitizeAuditPayload(inner),
    ]),
  );
}
