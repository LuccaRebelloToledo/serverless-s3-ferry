import path from 'node:path';
import {
  HeadObjectCommand,
  type ObjectCannedACL,
  type S3Client,
} from '@aws-sdk/client-s3';
import {
  createProgressTracker,
  DEFAULT_MAX_CONCURRENCY,
  type ErrorLogger,
  getLocalFiles,
  MAX_COPY_SIZE,
  type ParamMatcher,
  type Plugin,
  runLimited,
  S3_CONFIG_HASH_METADATA_KEY,
  S3_CONTENT_MD5_METADATA_KEY,
  S3OperationError,
  toS3Path,
} from '@shared';
import { applyObjectOptions, isArchived, warnArchived } from './copy';
import { listAllObjects } from './list';
import { createObjectOptionsResolver } from './object-options';

interface SyncMetadataOptions {
  s3Client: S3Client;
  localDir: string;
  bucket: string;
  prefix: string;
  acl?: ObjectCannedACL;
  defaultContentType?: string;
  params: ParamMatcher[];
  stage?: string;
  progress: Plugin.Progress;
  log?: ErrorLogger;
  localFiles?: string[];
}

/** Updates the options of files that are already in the bucket */
export async function syncDirectoryMetadata(
  options: SyncMetadataOptions,
): Promise<void> {
  const { s3Client, localDir, bucket, prefix, progress, log } = options;

  const files = options.localFiles ?? getLocalFiles({ dir: localDir, log });
  const remoteObjects = await listAllObjects({ s3Client, bucket, prefix });
  const remoteKeys = new Set(remoteObjects.map(({ Key }) => Key));
  const resolver = createObjectOptionsResolver(options);

  const filesToSync = files.flatMap((file) => {
    const relativePath = toS3Path(path.relative(localDir, file));
    const key = `${prefix}${relativePath}`;
    const objectOptions = resolver.resolve(relativePath);
    return objectOptions && remoteKeys.has(key) ? [{ key, objectOptions }] : [];
  });

  const tracker = createProgressTracker({
    progressEntry: progress,
    buildMessage: (percent) =>
      `${localDir}: sync bucket metadata to ${bucket}/${prefix} (${percent}%)`,
  });
  let completedOperations = 0;
  const archivedKeys: string[] = [];

  await runLimited(
    filesToSync,
    DEFAULT_MAX_CONCURRENCY,
    async ({ key, objectOptions }) => {
      const head = await s3Client
        .send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
        .catch((err: unknown) => {
          // S3 sends no message with this error
          throw new S3OperationError(
            `Cannot read the metadata of ${bucket}/${key}. Check the s3:GetObject permission: ${(err as Error).name}`,
            bucket,
          );
        });

      const isUpToDate =
        head.Metadata?.[S3_CONFIG_HASH_METADATA_KEY] ===
        objectOptions.configHash;
      if (!isUpToDate && isArchived(head)) {
        archivedKeys.push(key);
      } else if (!isUpToDate) {
        if ((head.ContentLength ?? 0) > MAX_COPY_SIZE) {
          throw new S3OperationError(
            `Cannot update the metadata of ${bucket}/${key}, because S3 can't copy files larger than 5 GiB. Run a full sync to upload it again`,
            bucket,
          );
        }
        await applyObjectOptions({
          s3Client,
          bucket,
          key,
          options: objectOptions,
          etag: head.ETag,
          // The local file can be newer than the remote one
          contentMD5: head.Metadata?.[S3_CONTENT_MD5_METADATA_KEY],
          storageClass: head.StorageClass,
        });
      }

      completedOperations++;
      tracker.update(completedOperations, filesToSync.length);
    },
  );
  warnArchived(archivedKeys, bucket, log);
}
