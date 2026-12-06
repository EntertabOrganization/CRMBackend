import { DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { AppError } from '../../errors';
import { assertObjectKey, multipartPartsKey, type ObjectStorage } from './object-storage';

export class S3ObjectStorage implements ObjectStorage {
  constructor(private readonly client: S3Client, private readonly bucket: string) {}

  async checkBucket() {
    await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }), { abortSignal: AbortSignal.timeout(2000) });
  }

  async putImmutable(key: string, bytes: Buffer) {
    assertObjectKey(key);
    for (let attempt = 0; ; attempt++) {
      try {
        await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes, IfNoneMatch: '*' }));
        return;
      } catch (error) {
        const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (status === 409 && attempt < 2) continue;
        if (status !== 412) throw error;
        if (!(await this.read(key)).equals(bytes)) {
          throw new AppError('UPLOAD_CHECKSUM_MISMATCH', 'Immutable object content differs.', 409);
        }
        return;
      }
    }
  }

  async read(key: string) {
    assertObjectKey(key);
    try {
      const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      if (!result.Body) throw new Error('S3 returned an empty response body.');
      return Buffer.from(await result.Body.transformToByteArray());
    } catch (error) {
      if ((error as Error).name === 'NoSuchKey') {
        throw Object.assign(new Error('Object does not exist.'), { code: 'ENOENT' });
      }
      throw error;
    }
  }

  async remove(key: string) {
    assertObjectKey(key);
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async purgeMultipart(workspaceId: string, sessionId: string) {
    const prefix = multipartPartsKey(workspaceId, sessionId) + '/';
    let continuation: string | undefined;
    do {
      const page = await this.client.send(new ListObjectsV2Command({
        Bucket: this.bucket, Prefix: prefix, ContinuationToken: continuation,
      }));
      for (const { Key } of page.Contents ?? []) {
        if (Key?.startsWith(prefix)) await this.remove(Key);
      }
      continuation = page.NextContinuationToken;
    } while (continuation);
  }
}
