import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  contentDispositionFilename,
  ObjectStorageFormFileAdapter,
} from '@/src/server/commercial/form-files';
import { actorOf, addMember, expectAppError, fullApp, otherTenant } from './support/domain';

const SAMPLE_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');
const SAMPLE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);
const SAMPLE_CSV = Buffer.from('name,email\nAlice,alice@example.com\n', 'utf8');

describe('CRM Forms real file uploads (ObjectStorageFormFileAdapter)', () => {
  let tmpRoot: string;
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = [
    'FILE_OBJECT_ROOT',
    'S3_BUCKET',
    'S3_ENDPOINT',
    'S3_ACCESS_KEY_ID',
    'S3_SECRET_ACCESS_KEY',
  ];

  beforeAll(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'crm-form-uploads-'));
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.FILE_OBJECT_ROOT = tmpRoot;
  });

  afterAll(async () => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await rm(tmpRoot, { recursive: true, force: true });
  });

  async function setupForm(opts?: { multiple?: boolean; validation?: Record<string, unknown> }) {
    const fx = await fullApp();
    fx.app.commercialPack.forms.setFileAdapter(new ObjectStorageFormFileAdapter());
    const actor = actorOf(fx.app, fx.user, fx.workspace.id);
    const form = fx.app.commercialPack.forms.create(actor, {
      name: 'Document Intake Form',
      mode: 'SUBMISSION_ONLY',
      accessMode: 'PUBLIC',
      fields: [
        { key: 'full_name', label: 'Full Name', type: 'TEXT', page: 1, order: 1, required: true },
        {
          key: 'docs',
          label: 'Documents',
          type: 'FILE',
          page: 1,
          order: 2,
          required: true,
          multiple: Boolean(opts?.multiple),
          validation: opts?.validation,
        },
      ],
    });
    const published = fx.app.commercialPack.forms.publish(actor, form.id);
    return { ...fx, actor, form: published };
  }

  it('stores bytes via initiate -> content -> finalize -> scan -> submit and allows authorized staff download', async () => {
    const { app, actor, user, workspace, form } = await setupForm();

    const initiated = app.commercialPack.forms.initiateUpload(form.publicKey, {
      fieldKey: 'docs',
      mimeType: 'application/pdf',
      size: SAMPLE_PDF.length,
      originalName: '../../secret/report "2026".pdf',
    });

    expect(initiated.uploadUrl).toBe(
      `/api/v1/public/forms/${encodeURIComponent(form.publicKey)}/uploads/${encodeURIComponent(initiated.uploadId)}/content`,
    );
    expect(initiated.originalName).toBe('report _2026_.pdf');

    const stored = await app.commercialPack.forms.uploadContent(
      form.publicKey,
      initiated.uploadId,
      initiated.ownerToken,
      SAMPLE_PDF,
      'application/pdf',
    );
    expect(stored.size).toBe(SAMPLE_PDF.length);

    const finalized = app.commercialPack.forms.finalizeUpload(
      form.publicKey,
      initiated.uploadId,
      initiated.ownerToken,
    );
    expect(finalized.status).toBe('QUARANTINED');

    const scanned = await app.commercialPack.forms.scanUpload(finalized.id);
    expect(scanned.status).toBe('CLEAN');

    const rawSubmission = app.commercialPack.forms.submit(
      form.publicKey,
      {
        full_name: 'Nadia Karim',
        docs: [
          {
            uploadId: initiated.uploadId,
            name: initiated.originalName,
            size: SAMPLE_PDF.length,
            mimeType: 'application/pdf',
          },
        ],
      },
      {
        fileIds: [initiated.uploadId],
        uploadOwnerToken: initiated.ownerToken,
      },
    );

    expect(rawSubmission.fileIds).toEqual([initiated.uploadId]);

    const enriched = app.commercialPack.forms.getSubmission(actor, form.id, rawSubmission.id);
    expect(enriched.files).toEqual([
      expect.objectContaining({
        id: initiated.uploadId,
        fieldKey: 'docs',
        originalName: 'report _2026_.pdf',
        mimeType: 'application/pdf',
        size: SAMPLE_PDF.length,
        status: 'CLEAN',
      }),
    ]);

    // Staff with form.read_submission downloads exact bytes
    const downloaded = await app.commercialPack.forms.downloadSubmissionFile(
      actor,
      form.id,
      rawSubmission.id,
      initiated.uploadId,
    );
    expect(downloaded.bytes.equals(SAMPLE_PDF)).toBe(true);
    expect(downloaded.mimeType).toBe('application/pdf');
    expect(downloaded.originalName).toBe('report _2026_.pdf');
    expect(contentDispositionFilename(downloaded.originalName)).toBe(
      'attachment; filename="report _2026_.pdf"',
    );

    // Member with explicit form.read_submission scope can download
    const reader = await addMember(app, user, workspace.id, 'sub-reader', [
      ['form.read_submission', 'WORKSPACE'],
    ]);
    const readerDownload = await app.commercialPack.forms.downloadSubmissionFile(
      actorOf(app, reader.user, workspace.id),
      form.id,
      rawSubmission.id,
      initiated.uploadId,
    );
    expect(readerDownload.bytes.equals(SAMPLE_PDF)).toBe(true);

    // Member without form.read_submission is denied
    const noPerm = await addMember(app, user, workspace.id, 'form-viewer-only', [
      ['form.read', 'WORKSPACE'],
    ]);
    await expectAppError(
      () =>
        app.commercialPack.forms.downloadSubmissionFile(
          actorOf(app, noPerm.user, workspace.id),
          form.id,
          rawSubmission.id,
          initiated.uploadId,
        ),
      'PERMISSION_DENIED',
      403,
    );

    // Cross-workspace user is denied
    const outsider = await otherTenant(app);
    await expectAppError(
      () =>
        app.commercialPack.forms.downloadSubmissionFile(
          actorOf(app, outsider.user, outsider.workspace.id),
          form.id,
          rawSubmission.id,
          initiated.uploadId,
        ),
      'FORM_NOT_FOUND',
      404,
    );

    // Unattached uploadId is rejected
    await expectAppError(
      () =>
        app.commercialPack.forms.downloadSubmissionFile(
          actor,
          form.id,
          rawSubmission.id,
          '00000000-0000-0000-0000-000000000000',
        ),
      'FORM_UPLOAD_NOT_FOUND',
      404,
    );
  });

  it('supports multiple files per submission using comma-separated x-upload-token', async () => {
    const { app, actor, form } = await setupForm({ multiple: true });

    const up1 = app.commercialPack.forms.initiateUpload(form.publicKey, {
      fieldKey: 'docs',
      mimeType: 'image/png',
      size: SAMPLE_PNG.length,
      originalName: 'photo.png',
    });
    const up2 = app.commercialPack.forms.initiateUpload(form.publicKey, {
      fieldKey: 'docs',
      mimeType: 'text/csv',
      size: SAMPLE_CSV.length,
      originalName: 'contacts.csv',
    });

    await app.commercialPack.forms.uploadContent(form.publicKey, up1.uploadId, up1.ownerToken, SAMPLE_PNG, 'image/png');
    await app.commercialPack.forms.uploadContent(form.publicKey, up2.uploadId, up2.ownerToken, SAMPLE_CSV, 'text/csv');

    app.commercialPack.forms.finalizeUpload(form.publicKey, up1.uploadId, up1.ownerToken);
    app.commercialPack.forms.finalizeUpload(form.publicKey, up2.uploadId, up2.ownerToken);
    expect((await app.commercialPack.forms.scanUpload(up1.uploadId)).status).toBe('CLEAN');
    expect((await app.commercialPack.forms.scanUpload(up2.uploadId)).status).toBe('CLEAN');

    // Missing the second token must fail
    await expectAppError(
      () =>
        app.commercialPack.forms.submit(
          form.publicKey,
          {
            full_name: 'Omar Tarek',
            docs: [
              { uploadId: up1.uploadId, name: 'photo.png', size: SAMPLE_PNG.length, mimeType: 'image/png' },
              { uploadId: up2.uploadId, name: 'contacts.csv', size: SAMPLE_CSV.length, mimeType: 'text/csv' },
            ],
          },
          {
            fileIds: [up1.uploadId, up2.uploadId],
            uploadOwnerToken: up1.ownerToken,
          },
        ),
      'FORM_UPLOAD_OWNERSHIP_INVALID',
      403,
    );

    const sub = app.commercialPack.forms.submit(
      form.publicKey,
      {
        full_name: 'Omar Tarek',
        docs: [
          { uploadId: up1.uploadId, name: 'photo.png', size: SAMPLE_PNG.length, mimeType: 'image/png' },
          { uploadId: up2.uploadId, name: 'contacts.csv', size: SAMPLE_CSV.length, mimeType: 'text/csv' },
        ],
      },
      {
        fileIds: [up1.uploadId, up2.uploadId],
        uploadOwnerToken: `${up1.ownerToken},${up2.ownerToken}`,
      },
    );

    expect(sub.fileIds).toEqual([up1.uploadId, up2.uploadId]);
    const dl1 = await app.commercialPack.forms.downloadSubmissionFile(actor, form.id, sub.id, up1.uploadId);
    const dl2 = await app.commercialPack.forms.downloadSubmissionFile(actor, form.id, sub.id, up2.uploadId);
    expect(dl1.bytes.equals(SAMPLE_PNG)).toBe(true);
    expect(dl2.bytes.equals(SAMPLE_CSV)).toBe(true);
  });

  it('rejects wrong upload token and byte size mismatch', async () => {
    const { app, form } = await setupForm({ validation: { maxSizeMb: 0.001 } });

    // Exceeds per-field maxSizeMb (0.001 MB = 1048 bytes)
    await expectAppError(
      () =>
        app.commercialPack.forms.initiateUpload(form.publicKey, {
          fieldKey: 'docs',
          mimeType: 'text/plain',
          size: 2048,
          originalName: 'too-big.txt',
        }),
      'FORM_UPLOAD_INVALID',
      400,
    );

    const initiated = app.commercialPack.forms.initiateUpload(form.publicKey, {
      fieldKey: 'docs',
      mimeType: 'text/plain',
      size: 11,
      originalName: 'hello.txt',
    });

    // Wrong token on PUT content
    await expectAppError(
      () =>
        app.commercialPack.forms.uploadContent(
          form.publicKey,
          initiated.uploadId,
          'wrong-token',
          Buffer.from('hello world', 'utf8'),
          'text/plain',
        ),
      'FORM_UPLOAD_OWNERSHIP_INVALID',
      403,
    );

    // Size mismatch (declared 11 bytes, sent 5 bytes)
    await expectAppError(
      () =>
        app.commercialPack.forms.uploadContent(
          form.publicKey,
          initiated.uploadId,
          initiated.ownerToken,
          Buffer.from('short', 'utf8'),
          'text/plain',
        ),
      'FORM_UPLOAD_SIZE_MISMATCH',
      400,
    );

    // Wrong token on finalize
    await expectAppError(
      () => app.commercialPack.forms.finalizeUpload(form.publicKey, initiated.uploadId, 'wrong-token'),
      'FORM_UPLOAD_OWNERSHIP_INVALID',
      403,
    );
  });

  it('marks disallowed MIME types and spoofed magic bytes as FAILED and blocks submission', async () => {
    const { app, form } = await setupForm();

    // 1. Disallowed MIME type (HTML / executable)
    const htmlBytes = Buffer.from('<script>alert(1)</script>', 'utf8');
    const htmlInit = app.commercialPack.forms.initiateUpload(form.publicKey, {
      fieldKey: 'docs',
      mimeType: 'text/html',
      size: htmlBytes.length,
      originalName: 'evil.html',
    });
    await app.commercialPack.forms.uploadContent(
      form.publicKey,
      htmlInit.uploadId,
      htmlInit.ownerToken,
      htmlBytes,
      'text/html',
    );
    app.commercialPack.forms.finalizeUpload(form.publicKey, htmlInit.uploadId, htmlInit.ownerToken);
    const htmlScanned = await app.commercialPack.forms.scanUpload(htmlInit.uploadId);
    expect(htmlScanned.status).toBe('FAILED');

    await expectAppError(
      () =>
        app.commercialPack.forms.submit(
          form.publicKey,
          { full_name: 'Attacker', docs: [{ uploadId: htmlInit.uploadId, name: 'evil.html', size: htmlBytes.length, mimeType: 'text/html' }] },
          { fileIds: [htmlInit.uploadId], uploadOwnerToken: htmlInit.ownerToken },
        ),
      'FORM_UPLOAD_NOT_CLEAN',
      409,
    );

    // 2. Spoofed magic bytes (plain text declared as application/pdf)
    const fakePdf = Buffer.from('not really a pdf document', 'utf8');
    const spoofInit = app.commercialPack.forms.initiateUpload(form.publicKey, {
      fieldKey: 'docs',
      mimeType: 'application/pdf',
      size: fakePdf.length,
      originalName: 'spoof.pdf',
    });
    await app.commercialPack.forms.uploadContent(
      form.publicKey,
      spoofInit.uploadId,
      spoofInit.ownerToken,
      fakePdf,
      'application/pdf',
    );
    app.commercialPack.forms.finalizeUpload(form.publicKey, spoofInit.uploadId, spoofInit.ownerToken);
    const spoofScanned = await app.commercialPack.forms.scanUpload(spoofInit.uploadId);
    expect(spoofScanned.status).toBe('FAILED');

    await expectAppError(
      () =>
        app.commercialPack.forms.submit(
          form.publicKey,
          { full_name: 'Spoofer', docs: [{ uploadId: spoofInit.uploadId, name: 'spoof.pdf', size: fakePdf.length, mimeType: 'application/pdf' }] },
          { fileIds: [spoofInit.uploadId], uploadOwnerToken: spoofInit.ownerToken },
        ),
      'FORM_UPLOAD_NOT_CLEAN',
      409,
    );
  });
});
