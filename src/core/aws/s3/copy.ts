import {
  CopyObjectCommand,
  type HeadObjectCommandOutput,
  type S3Client,
  type StorageClass,
} from '@aws-sdk/client-s3';
import {
  encodeSpecialCharacters,
  MAX_COPY_SIZE,
  S3_ARCHIVE_STORAGE_CLASSES,
  S3_DIRECTIVE_REPLACE,
  S3OperationError,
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

/** Tells why S3 refuses to copy an object, or undefined when it can */
export function findCopyProblem(
  head: Pick<
    HeadObjectCommandOutput,
    'ArchiveStatus' | 'ContentLength' | 'StorageClass'
  >,
): string | undefined {
  if ((head.ContentLength ?? 0) > MAX_COPY_SIZE) return 'larger than 5 GiB';
  if (
    head.ArchiveStatus ||
    S3_ARCHIVE_STORAGE_CLASSES.includes(head.StorageClass ?? '')
  ) {
    return 'archived';
  }
  return undefined;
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
