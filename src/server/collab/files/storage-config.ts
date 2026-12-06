import { S3Client } from '@aws-sdk/client-s3';
import { LocalObjectStorage, type ObjectStorage } from './object-storage';
import { S3ObjectStorage } from './s3-object-storage';

let s3Storage: S3ObjectStorage | undefined;

function configuredS3() {
  const bucket = process.env.S3_BUCKET?.trim();
  const endpoint = process.env.S3_ENDPOINT?.trim();
  const accessKeyId = process.env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY?.trim();
  if (!bucket && !endpoint && !accessKeyId && !secretAccessKey) return undefined;
  if (!bucket || !accessKeyId || !secretAccessKey) {
    throw new Error('Set S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY together.');
  }
  return s3Storage ??= new S3ObjectStorage(new S3Client({
    region: process.env.S3_REGION?.trim() || 'us-east-1',
    endpoint: endpoint || undefined,
    forcePathStyle: Boolean(endpoint),
    credentials: { accessKeyId, secretAccessKey },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  }), bucket);
}

export function createObjectStorage(): ObjectStorage {
  return configuredS3() ?? new LocalObjectStorage();
}

export async function checkS3Bucket() {
  await configuredS3()?.checkBucket();
}
