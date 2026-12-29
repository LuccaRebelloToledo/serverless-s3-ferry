import { DeleteObjectsCommand, type S3Client } from '@aws-sdk/client-s3';
import {
  createProgressTracker,
  type Plugin,
  S3_DELETE_BATCH_SIZE,
  S3OperationError,
  summarize,
} from '@shared';
import { listAllObjects } from './list';

interface DeleteDirOptions {
  s3Client: S3Client;
  bucket: string;
  prefix: string;
  progress: Plugin.Progress;
  /** Receives paths relative to `prefix` */
  isKept?: (relativePath: string) => boolean;
}

interface DeleteObjectsByKeysOptions {
  s3Client: S3Client;
  bucket: string;
  keys: string[];
  onBatch?: (deletedSoFar: number, total: number) => void;
}

export async function deleteObjectsByKeys(
  options: DeleteObjectsByKeysOptions,
): Promise<void> {
  const { s3Client, bucket, keys, onBatch } = options;
  const refused: string[] = [];
  let deleted = 0;
  for (let i = 0; i < keys.length; i += S3_DELETE_BATCH_SIZE) {
    const batch = keys.slice(i, i + S3_DELETE_BATCH_SIZE);
    const response = await s3Client.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: {
          Objects: batch.map((Key) => ({ Key })),
          Quiet: true,
        },
      }),
    );
    // S3 answers with success even when it refuses some of the files
    for (const { Key, Code } of response?.Errors ?? []) {
      refused.push(`${Key} (${Code})`);
    }
    deleted += batch.length;
    onBatch?.(deleted, keys.length);
  }

  if (refused.length > 0) {
    throw new S3OperationError(
      `S3 did not delete ${refused.length} files in ${bucket}: ${summarize(refused)}`,
      bucket,
    );
  }
}

export async function deleteDirectory(
  options: DeleteDirOptions,
): Promise<void> {
  const { s3Client, bucket, prefix, progress, isKept } = options;

  const objects = await listAllObjects({ s3Client, bucket, prefix });
  const allKeys = objects
    .map((obj) => obj.Key)
    .filter((key) => !isKept?.(key.slice(prefix.length)));

  if (allKeys.length === 0) {
    return;
  }

  const tracker = createProgressTracker({
    progressEntry: progress,
    buildMessage: (percent) =>
      `${bucket}: removing files with prefix ${prefix} (${percent}%)`,
  });

  await deleteObjectsByKeys({
    s3Client,
    bucket,
    keys: allKeys,
    onBatch: (deletedSoFar, total) => tracker.update(deletedSoFar, total),
  });
}
