import { CopyObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { encodeSpecialCharacters, S3_DIRECTIVE_REPLACE } from '@shared';
import { buildMetadata, type ObjectOptions } from './object-options';

interface ApplyObjectOptionsOptions {
  s3Client: S3Client;
  bucket: string;
  key: string;
  options: ObjectOptions;
  /** Stops the copy if the object changed after its metadata was read */
  etag?: string;
  contentMD5?: string;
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
}: ApplyObjectOptionsOptions): Promise<void> {
  await s3Client.send(
    new CopyObjectCommand({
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
    }),
  );
}
