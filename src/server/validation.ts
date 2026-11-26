import { badRequest } from './errors';

/** Returns the trimmed string or throws a 400 when the value is missing or blank. */
export function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw badRequest('VALIDATION_ERROR', `${field} is required.`);
  }
  return value.trim();
}

export function requireEmail(value: unknown, field = 'email'): string {
  const email = requireText(value, field);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw badRequest('VALIDATION_ERROR', `${field} must be a valid email address.`);
  }
  return email;
}

/** Optional phone: null when absent, otherwise a trimmed number with 6-15 digits. */
export function optionalPhone(value: unknown, field = 'phone'): string | null {
  if (value === undefined || value === null || value === '') return null;
  const phone = requireText(value, field);
  const digits = phone.replace(/\D/g, '').length;
  if (!/^\+?[\d\s().-]+$/.test(phone) || digits < 6 || digits > 15) throw badRequest('VALIDATION_ERROR', `${field} must be a valid phone number.`);
  return phone;
}

/** Optional ISO date (YYYY-MM-DD) that is a real day in the past. */
export function optionalBirthDate(value: unknown, field = 'dateOfBirth'): string | null {
  if (value === undefined || value === null || value === '') return null;
  const text = requireText(value, field);
  const date = new Date(`${text}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text || date > new Date() || date.getUTCFullYear() < 1900) {
    throw badRequest('VALIDATION_ERROR', `${field} must be a past date in YYYY-MM-DD format.`);
  }
  return text;
}

export function requireObject(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest('VALIDATION_ERROR', `${field} must be an object.`);
  return value as Record<string, unknown>;
}
