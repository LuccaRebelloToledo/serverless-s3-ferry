import { GetBucketVersioningCommand, type S3Client } from '@aws-sdk/client-s3';

interface KeepsOldVersionsOptions {
  s3Client: S3Client;
  bucket: string;
}

/** False also when the credentials may not read the versioning. */
export async function keepsOldVersions(
  options: KeepsOldVersionsOptions,
): Promise<boolean> {
  const { s3Client, bucket } = options;
  try {
    const response = await s3Client.send(
      new GetBucketVersioningCommand({ Bucket: bucket }),
    );
    // Suspended buckets keep the versions they already have
    return response?.Status !== undefined;
  } catch {
    return false;
  }
}
