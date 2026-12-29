import {
  CopyObjectCommand,
  type HeadObjectCommandOutput,
  type S3Client,
  type StorageClass,
} from '@aws-sdk/client-s3';
import {
  type ErrorLogger,
  encodeSpecialCharacters,
  S3_ARCHIVE_STORAGE_CLASSES,
  S3_DIRECTIVE_REPLACE,
  S3OperationError,
  summarize,
} from '@shared';
import { buildMetadata, type ObjectOptions } from './object-options';

interface ApplyObjectOptionsOptions {
  s3Client: S3Client;
  bucket: string;
  key: string;
  options: ObjectOptions;
  /** Stops the copy if the object changed after its metadata was read */
  etag?: string;
  contentMD5?: string;
  storageClass?: StorageClass;
}

/** S3 only copies an archived object after it is restored */
export function isArchived(
  head: Pick<
    HeadObjectCommandOutput,
    'ArchiveStatus' | 'Restore' | 'StorageClass'
  >,
): boolean {
  if (head.ArchiveStatus) return true;
  return (
    S3_ARCHIVE_STORAGE_CLASSES.includes(head.StorageClass ?? '') &&
    !head.Restore?.includes('ongoing-request="false"')
  );
}

export function warnArchived(
  keys: string[],
  bucket: string,
  log?: ErrorLogger,
): void {
  if (keys.length === 0) return;
  log?.warning(
    `Kept the old options, including the ACL, of ${keys.length} archived files in ${bucket}. To update them, restore them and sync again, with the s3:GetObject permission. If their ACL is public, anyone can download them after the restore, until that sync: ${summarize(keys)}`,
  );
}

/**
 * Replaces the options of an object, which S3 only allows by copying it over
 * itself. A copy without an ACL is private, as in an upload.
 */
export async function applyObjectOptions({
  s3Client,
  bucket,
  key,
  options,
  etag,
  contentMD5,
  storageClass,
}: ApplyObjectOptionsOptions): Promise<void> {
  const command = new CopyObjectCommand({
    // S3 would move the copy to STANDARD
    ...(storageClass && { StorageClass: storageClass }),
    ...options.params,
    Bucket: bucket,
    Key: key,
    CopySource: `${bucket}/${encodeSpecialCharacters(key)}`,
    ...(etag && { CopySourceIfMatch: etag }),
    Metadata: buildMetadata(options, contentMD5),
    MetadataDirective: S3_DIRECTIVE_REPLACE,
    // Without this, S3 ignores Tagging and keeps the tags of the object
    ...(options.params['Tagging'] != null && {
      TaggingDirective: S3_DIRECTIVE_REPLACE,
    }),
  });

  try {
    await s3Client.send(command);
  } catch (err: unknown) {
    throw new S3OperationError(
      `Cannot update the options of ${bucket}/${key}: ${(err as Error).message}`,
      bucket,
    );
  }
}
