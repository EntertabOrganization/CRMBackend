import { createHash, randomUUID } from 'node:crypto';
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { NextRequest } from 'next/server';
import { middleware } from '@/middleware';
import { GET as publicConfig } from '@/app/api/v1/public/app-config/route';
import { S3ObjectStorage } from '@/src/server/collab/files/s3-object-storage';
import { enforceRateLimit } from '@/src/server/rate-limit';
import { getRedis } from '@/src/server/redis';

jest.mock('@/src/server/redis', () => ({ getRedis: jest.fn() }));
const originalEnv = process.env;
beforeEach(() => { process.env = { ...originalEnv }; });
afterEach(() => { process.env = originalEnv; jest.resetAllMocks(); });

it('reads public Google and USD plan configuration at runtime', async () => {
  process.env.GOOGLE_CLIENT_ID = 'public-client-id';
  process.env.BILLING_BASIC_MONTHLY_PRICE = '34.95';
  process.env.BILLING_BASIC_YEARLY_PRICE = '350';
  process.env.JWT_ACCESS_SECRET = 'test-secret-never-public';
  const response = await publicConfig();
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = await response.json();
  expect(body.data).toMatchObject({ googleClientId: 'public-client-id', plans: expect.arrayContaining([
    { code: 'basic', name: 'Basic', monthly: 34.95, yearly: 350 },
  ]) });
  expect(JSON.stringify(body)).not.toContain('test-secret-never-public');
});

it('allows CORS preflight only from a configured exact origin', () => {
  process.env.CORS_ORIGIN = 'https://crm.example.com, https://staging.example.com';
  const preflight = (origin: string) => middleware(new NextRequest('https://api.example.com/api/v1/workspaces', {
    method: 'OPTIONS',
    headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, x-workspace-id' },
  }));
  const allowed = preflight('https://crm.example.com');
  expect(allowed.status).toBe(204);
  expect(allowed.headers.get('access-control-allow-origin')).toBe('https://crm.example.com');
  expect(allowed.headers.get('access-control-allow-headers')).toBe('authorization, x-workspace-id');
  const denied = preflight('https://crm.example.com.other.test');
  expect(denied.status).toBe(403);
  expect(denied.headers.get('access-control-allow-origin')).toBeNull();
});

it('uses an atomic Redis counter and refuses requests if Redis fails', async () => {
  const evalCommand = jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2).mockRejectedValueOnce(new Error('offline'));
  jest.mocked(getRedis).mockReturnValue(Promise.resolve({ eval: evalCommand } as unknown as Awaited<ReturnType<typeof getRedis>> & object));
  const policy = { scope: 'test', limit: 1, windowMs: 1000 };
  await expect(enforceRateLimit('user@example.com', policy)).resolves.toBeUndefined();
  const hash = createHash('sha256').update(JSON.stringify(['test', 'user@example.com'])).digest('hex');
  expect(evalCommand).toHaveBeenCalledWith(expect.stringMatching(/INCR[\s\S]*PEXPIRE/), {
    keys: [`crm:rate-limit:${hash}`], arguments: ['1000'],
  });
  await expect(enforceRateLimit('user@example.com', policy)).rejects.toMatchObject({ status: 429 });
  await expect(enforceRateLimit('user@example.com', policy)).rejects.toMatchObject({ status: 503 });
});

it('uses conditional S3 writes, verifies retries and deletes only the multipart prefix', async () => {
  const workspaceId = randomUUID(), sessionId = randomUUID();
  const prefix = `${workspaceId}/uploads/${sessionId}/parts/`;
  const key = prefix + '1', bytes = Buffer.from('file data');
  const send = jest.fn(async (command: PutObjectCommand | GetObjectCommand | ListObjectsV2Command | DeleteObjectCommand) => {
    if (command instanceof PutObjectCommand) throw { $metadata: { httpStatusCode: 412 } };
    if (command instanceof GetObjectCommand) return { Body: { transformToByteArray: async () => bytes } };
    if (command instanceof ListObjectsV2Command) return { Contents: [{ Key: key }] };
    return {};
  });
  const objects = new S3ObjectStorage({ send } as unknown as S3Client, 'private-bucket');
  await expect(objects.putImmutable(key, bytes)).resolves.toBeUndefined();
  expect(send.mock.calls[0][0].input).toMatchObject({ Bucket: 'private-bucket', Key: key, IfNoneMatch: '*' });
  await expect(objects.putImmutable(key, Buffer.from('other'))).rejects.toMatchObject({ code: 'UPLOAD_CHECKSUM_MISMATCH' });
  await objects.purgeMultipart(workspaceId, sessionId);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ input: expect.objectContaining({ Prefix: prefix }) }));
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ input: { Bucket: 'private-bucket', Key: key } }));
});
