import { AppError } from '../errors';
import type { ObjectStorage } from '../collab/files/object-storage';
import { createObjectStorage } from '../collab/files/storage-config';

export const DEFAULT_MAX_FORM_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_PLATFORM_FORM_UPLOAD_BYTES = 25_000_000;

export const ALLOWED_FORM_UPLOAD_MIME_TYPES = new Set<string>([
  // Images
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/tiff',
  'image/avif',
  'image/heic',
  'image/heif',
  // PDF
  'application/pdf',
  // Office documents (OOXML, legacy OLE2, OpenDocument, RTF)
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
  'application/rtf',
  'text/rtf',
  // Plain text & CSV
  'text/plain',
  'text/csv',
  'application/csv',
  'text/tab-separated-values',
  // ZIP archives
  'application/zip',
  'application/x-zip-compressed',
]);

const ZIP_BASED_MIMES = new Set<string>([
  'application/zip',
  'application/x-zip-compressed',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
]);

const OLE2_MIMES = new Set<string>([
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
]);

const TEXT_MIMES = new Set<string>([
  'text/plain',
  'text/csv',
  'application/csv',
  'text/tab-separated-values',
]);

const ISO_BMFF_IMAGE_MIMES = new Set<string>([
  'image/avif',
  'image/heic',
  'image/heif',
]);

export function normalizeMimeType(raw?: string | null): string {
  if (!raw) return '';
  return raw.split(';')[0].trim().toLowerCase();
}

export function sanitizeOriginalFilename(raw?: string | null): string {
  if (typeof raw !== 'string') return 'file';
  const base = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/["\\;]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  if (!cleaned) return 'file';
  if (cleaned.length <= 180) return cleaned;
  const dot = cleaned.lastIndexOf('.');
  if (dot > 0 && cleaned.length - dot <= 16) {
    const ext = cleaned.slice(dot);
    return cleaned.slice(0, 180 - ext.length) + ext;
  }
  return cleaned.slice(0, 180);
}

export function contentDispositionFilename(originalName?: string | null): string {
  const safe = sanitizeOriginalFilename(originalName);
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_') || 'file';
  if (ascii === safe) return `attachment; filename="${ascii}"`;
  const encoded = encodeURIComponent(safe).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function startsWithBytes(buf: Buffer, prefix: number[], offset = 0): boolean {
  if (buf.length < offset + prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (buf[offset + i] !== prefix[i]) return false;
  }
  return true;
}

function isSafeTextContent(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  let i = 0;
  // Skip UTF-8 BOM if present
  if (sampleLen >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    i = 3;
  }
  for (; i < sampleLen; i += 1) {
    const b = buf[i];
    if (b === 0x00) return false;
    // Reject non-whitespace ASCII control chars (allow \t 0x09, \n 0x0a, \f 0x0c, \r 0x0d)
    if (b < 0x09 || b === 0x0b || (b >= 0x0e && b <= 0x1f)) return false;
  }
  return true;
}

function matchesMagicBytes(mime: string, buf: Buffer): boolean {
  if (buf.length === 0) return false;
  if (mime === 'image/png') {
    return startsWithBytes(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  }
  if (mime === 'image/jpeg') {
    return startsWithBytes(buf, [0xff, 0xd8, 0xff]);
  }
  if (mime === 'image/gif') {
    return (
      startsWithBytes(buf, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
      startsWithBytes(buf, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    );
  }
  if (mime === 'image/webp') {
    return (
      buf.length >= 12 &&
      startsWithBytes(buf, [0x52, 0x49, 0x46, 0x46], 0) &&
      startsWithBytes(buf, [0x57, 0x45, 0x42, 0x50], 8)
    );
  }
  if (mime === 'image/bmp') {
    return startsWithBytes(buf, [0x42, 0x4d]);
  }
  if (mime === 'image/tiff') {
    return (
      startsWithBytes(buf, [0x49, 0x49, 0x2a, 0x00]) ||
      startsWithBytes(buf, [0x4d, 0x4d, 0x00, 0x2a])
    );
  }
  if (ISO_BMFF_IMAGE_MIMES.has(mime)) {
    return buf.length >= 12 && startsWithBytes(buf, [0x66, 0x74, 0x79, 0x70], 4);
  }
  if (mime === 'application/pdf') {
    return startsWithBytes(buf, [0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
  }
  if (ZIP_BASED_MIMES.has(mime)) {
    return (
      startsWithBytes(buf, [0x50, 0x4b, 0x03, 0x04]) ||
      startsWithBytes(buf, [0x50, 0x4b, 0x05, 0x06]) ||
      startsWithBytes(buf, [0x50, 0x4b, 0x07, 0x08])
    );
  }
  if (OLE2_MIMES.has(mime)) {
    return startsWithBytes(buf, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  }
  if (mime === 'application/rtf' || mime === 'text/rtf') {
    return startsWithBytes(buf, [0x7b, 0x5c, 0x72, 0x74, 0x66]); // {\rtf
  }
  if (TEXT_MIMES.has(mime)) {
    return isSafeTextContent(buf);
  }
  return false;
}

export interface FormFileAdapter {
  begin(input: {
    workspaceId: string;
    formId: string;
    publicKey?: string;
    uploadId: string;
    mimeType: string;
    size: number;
  }): { storageReference: string; uploadUrl: string };
  store(input: { storageReference: string; bytes: Buffer; mimeType: string }): Promise<void>;
  read(storageReference: string): Promise<Buffer>;
  scan(input: {
    storageReference: string;
    mimeType: string;
    size: number;
  }): Promise<'CLEAN' | 'INFECTED' | 'FAILED'>;
}

export class ObjectStorageFormFileAdapter implements FormFileAdapter {
  constructor(private readonly storage?: ObjectStorage) {}

  private resolveStorage(): ObjectStorage {
    return this.storage ?? createObjectStorage();
  }

  begin(input: {
    workspaceId: string;
    formId: string;
    publicKey?: string;
    uploadId: string;
    mimeType: string;
    size: number;
  }) {
    const storageReference = `${input.workspaceId}/uploads/forms/${input.formId}/${input.uploadId}`;
    const routeKey = encodeURIComponent(input.publicKey ?? input.formId);
    const uploadUrl = `/api/v1/public/forms/${routeKey}/uploads/${encodeURIComponent(input.uploadId)}/content`;
    return { storageReference, uploadUrl };
  }

  async store(input: { storageReference: string; bytes: Buffer; mimeType: string }): Promise<void> {
    await this.resolveStorage().putImmutable(input.storageReference, input.bytes);
  }

  async read(storageReference: string): Promise<Buffer> {
    try {
      return await this.resolveStorage().read(storageReference);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new AppError('FORM_UPLOAD_CONTENT_MISSING', 'Upload content was not found.', 404);
      }
      throw error;
    }
  }

  async scan(input: {
    storageReference: string;
    mimeType: string;
    size: number;
  }): Promise<'CLEAN' | 'INFECTED' | 'FAILED'> {
    const mime = normalizeMimeType(input.mimeType);
    if (!ALLOWED_FORM_UPLOAD_MIME_TYPES.has(mime)) {
      return 'FAILED';
    }
    let bytes: Buffer;
    try {
      bytes = await this.resolveStorage().read(input.storageReference);
    } catch {
      return 'FAILED';
    }
    if (bytes.length === 0 || bytes.length !== input.size) {
      return 'FAILED';
    }
    if (!matchesMagicBytes(mime, bytes)) {
      return 'FAILED';
    }
    return 'CLEAN';
  }
}

export class DeterministicFormFileAdapter implements FormFileAdapter {
  private readonly objects = new Map<string, Buffer>();

  begin(input: { uploadId: string; publicKey?: string; formId?: string }) {
    const routeKey = encodeURIComponent(input.publicKey ?? input.formId ?? 'form');
    return {
      storageReference: `test/${input.uploadId}`,
      uploadUrl: `/api/v1/public/forms/${routeKey}/uploads/${encodeURIComponent(input.uploadId)}/content`,
    };
  }

  async store(input: { storageReference: string; bytes: Buffer; mimeType: string }): Promise<void> {
    this.objects.set(input.storageReference, Buffer.from(input.bytes));
  }

  async read(storageReference: string): Promise<Buffer> {
    const found = this.objects.get(storageReference);
    if (!found) {
      throw new AppError('FORM_UPLOAD_CONTENT_MISSING', 'Upload content was not found.', 404);
    }
    return Buffer.from(found);
  }

  async scan(input: { mimeType: string }) {
    return input.mimeType === 'application/x-malware' ? ('INFECTED' as const) : ('CLEAN' as const);
  }
}

export class UnconfiguredFormFileAdapter implements FormFileAdapter {
  begin(): never {
    throw this.error();
  }
  store(): Promise<void> {
    return Promise.reject(this.error());
  }
  read(): Promise<Buffer> {
    return Promise.reject(this.error());
  }
  scan(): Promise<'CLEAN' | 'INFECTED' | 'FAILED'> {
    return Promise.reject(this.error());
  }
  private error() {
    return new AppError(
      'FORM_FILE_PROVIDER_NOT_CONFIGURED',
      'Public file storage/scanning provider is not configured.',
      503,
    );
  }
}
