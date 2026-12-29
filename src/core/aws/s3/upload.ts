import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  HeadObjectCommand,
  type HeadObjectCommandOutput,
  type PutObjectCommandInput,
  type S3Client,
  type S3ServiceException,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import {
  createProgressTracker,
  createSeverityCompare,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MULTIPART_THRESHOLD,
  DEFAULT_PART_SIZE,
  DEFAULT_QUEUE_SIZE,
  type ErrorLogger,
  type ExcludeMatcher,
  getLocalFiles,
  MAX_COPY_SIZE,
  MAX_OBJECT_SIZE,
  MAX_PARTS_PER_UPLOAD,
  type Plugin,
  runLimited,
  S3_CONFIG_HASH_METADATA_KEY,
  S3_CONTENT_MD5_METADATA_KEY,
  type S3Object,
  S3OperationError,
  summarize,
  toS3Path,
  type UploadDirOptions,
} from '@shared';
import { applyObjectOptions, isArchived, warnArchived } from './copy';
import { deleteObjectsByKeys } from './delete';
import { listAllObjects } from './list';
import {
  buildMetadata,
  createObjectOptionsResolver,
  type ObjectOptions,
} from './object-options';

interface UploadDirectoryOptions extends UploadDirOptions {
  s3Client: S3Client;
  progress: Plugin.Progress;
  stage?: string;
  log?: ErrorLogger;
  localFiles?: string[];
  isExcluded?: ExcludeMatcher;
  /** Tells whether a path belongs to another entry of the same bucket */
  isForeign?: (relativePath: string) => boolean;
  /** Tells whether a path must stay in the bucket for any other reason */
  isKept?: (relativePath: string) => boolean;
}

interface FileProcessEntry {
  localPath: string;
  s3Key: string;
  objectOptions: ObjectOptions;
}

function computeBufferMD5(buffer: Buffer): string {
  return `"${crypto.createHash('md5').update(buffer).digest('hex')}"`;
}

// Streams the file for MD5 without loading it into memory.
// Uses autoClose: false to keep the shared file handle open for subsequent reads.
function computeStreamMD5(fh: fs.promises.FileHandle): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5');
    const stream = fh.createReadStream({ start: 0, autoClose: false });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(`"${hash.digest('hex')}"`));
    stream.on('error', reject);
  });
}

export async function uploadDirectory(
  options: UploadDirectoryOptions,
): Promise<void> {
  const {
    s3Client,
    localDir,
    bucket,
    prefix,
    deleteRemoved,
    maxConcurrency = DEFAULT_MAX_CONCURRENCY,
    multipartThreshold = DEFAULT_MULTIPART_THRESHOLD,
    partSize = DEFAULT_PART_SIZE,
    queueSize = DEFAULT_QUEUE_SIZE,
    progress,
    log,
    isExcluded,
    isForeign,
    isKept,
  } = options;

  const localFiles =
    options.localFiles ?? getLocalFiles({ dir: localDir, log });
  const remoteObjects = await listAllObjects({ s3Client, bucket, prefix });

  // Build a map of remote objects by key for quick lookup
  const remoteByKey = new Map<string, S3Object>();
  for (const obj of remoteObjects) {
    remoteByKey.set(obj.Key, obj);
  }

  const resolver = createObjectOptionsResolver(options);

  // Build list of candidate files and track local keys (without reading file content)
  const filesToProcess: FileProcessEntry[] = [];
  const localKeys = new Set<string>();
  const otherStageKeys: string[] = [];

  for (const localFile of localFiles) {
    const relativePath = toS3Path(path.relative(localDir, localFile));
    const s3Key = `${prefix}${relativePath}`;

    localKeys.add(s3Key);

    const objectOptions = resolver.resolve(relativePath);
    if (!objectOptions) {
      if (remoteByKey.has(s3Key)) otherStageKeys.push(s3Key);
      continue;
    }

    filesToProcess.push({ localPath: localFile, s3Key, objectOptions });
  }

  const unusedPatterns = resolver.unusedPatterns();
  if (unusedPatterns.length > 0) {
    log?.warning(
      `These params patterns match no file in ${localDir}: ${summarize(unusedPatterns)}`,
    );
  }

  // Determine files to delete (exist remotely but not locally)
  const keysToDelete: string[] = [];
  const excludedKeys: string[] = [];
  for (const remoteKey of remoteByKey.keys()) {
    const relativePath = remoteKey.slice(prefix.length);
    if (localKeys.has(remoteKey) || isForeign?.(relativePath)) continue;

    if (isExcluded?.(relativePath)) {
      excludedKeys.push(remoteKey);
    } else if (deleteRemoved && !isKept?.(relativePath)) {
      const isOtherStage = resolver.resolve(relativePath) === null;
      (isOtherStage ? otherStageKeys : keysToDelete).push(remoteKey);
    }
  }
  if (otherStageKeys.length > 0) {
    log?.warning(
      `Kept ${otherStageKeys.length} remote files in ${bucket} that OnlyForStage reserves for another stage. Delete them yourself if they should not be there: ${summarize(otherStageKeys)}`,
    );
  }
  if (excludedKeys.length > 0) {
    // The message only shows the first files
    const compare = createSeverityCompare();
    excludedKeys.sort((first, second) =>
      compare(first.slice(prefix.length), second.slice(prefix.length)),
    );
    log?.warning(
      `Kept ${excludedKeys.length} remote files in ${bucket} that match exclude. Delete them yourself if they should not be there: ${summarize(excludedKeys)}`,
    );
  }

  const totalOperations =
    filesToProcess.length + (keysToDelete.length > 0 ? 1 : 0);
  let completedOperations = 0;

  const tracker = createProgressTracker({
    progressEntry: progress,
    buildMessage: (percent) =>
      `${localDir}: sync with bucket ${bucket} (${percent}%)`,
  });

  const reuploadedKeys: string[] = [];
  const uncheckedKeys: string[] = [];
  const archivedKeys: string[] = [];

  // Returns the metadata of an object with the same content, 'unchecked' when
  // only the metadata can't be read, or undefined to upload the file
  async function findSameObject(
    { s3Key: key, objectOptions }: FileProcessEntry,
    localMD5: string,
  ): Promise<HeadObjectCommandOutput | 'unchecked' | undefined> {
    const remote = remoteByKey.get(key);
    if (!remote) return undefined;
    const hasSameETag = remote.ETag === localMD5;

    try {
      const head = await s3Client.send(
        new HeadObjectCommand({ Bucket: bucket, Key: key }),
      );
      // The ETag is not the MD5 of the content in these cases
      const usesOtherETag =
        remote.ETag?.includes('-') ||
        head.ServerSideEncryption?.startsWith('aws:kms');
      const hasSameHash =
        usesOtherETag &&
        head.Metadata?.[S3_CONTENT_MD5_METADATA_KEY] === localMD5;
      return hasSameETag || hasSameHash ? head : undefined;
    } catch (err: unknown) {
      const { message, $metadata } = err as S3ServiceException;
      const status = $metadata?.httpStatusCode;
      // Deleted after the bucket was listed
      if (status === 404) return undefined;
      // Only a refused request is worked around, not a temporary problem
      if (!status || status >= 500) {
        throw new S3OperationError(
          `Cannot read the metadata of ${bucket}/${key}: ${status ? `S3 answered with status ${status}. Try again` : message}`,
          bucket,
        );
      }

      // A new upload applies the options, but deletes the tags of the object
      const isUnchecked = !objectOptions.configHash;
      if (hasSameETag && (isUnchecked || isArchived(remote))) {
        (isUnchecked ? uncheckedKeys : archivedKeys).push(key);
        return 'unchecked';
      }
      reuploadedKeys.push(key);
      return undefined;
    }
  }

  // Returns false when the file has to be uploaded again
  async function updateOptions(
    { s3Key, objectOptions }: FileProcessEntry,
    stored: HeadObjectCommandOutput,
    localMD5: string,
  ): Promise<boolean> {
    const storedHash = stored.Metadata?.[S3_CONFIG_HASH_METADATA_KEY];
    if (storedHash === objectOptions.configHash) return true;

    // A new upload would delete the tags of the object
    if (isArchived(stored)) {
      archivedKeys.push(s3Key);
      return true;
    }
    if ((stored.ContentLength ?? 0) > MAX_COPY_SIZE) return false;

    await applyObjectOptions({
      s3Client,
      bucket,
      key: s3Key,
      options: objectOptions,
      etag: stored.ETag,
      contentMD5: localMD5,
      storageClass: stored.StorageClass,
    });
    return true;
  }

  // Upload files with multipart support via @aws-sdk/lib-storage
  await runLimited(filesToProcess, maxConcurrency, async (entry) => {
    // Open file descriptor once to avoid TOCTOU race conditions
    // All operations (stat, MD5, upload body) use the same fd
    const fh = await fs.promises.open(entry.localPath, 'r');
    try {
      const stat = await fh.stat();

      if (stat.size > MAX_OBJECT_SIZE) {
        throw new S3OperationError(
          `File ${entry.localPath} (${stat.size} bytes) exceeds the maximum S3 object size of ${MAX_OBJECT_SIZE} bytes (~48.8 TiB)`,
          bucket,
        );
      }

      const requiredParts = Math.ceil(stat.size / partSize);
      if (requiredParts > MAX_PARTS_PER_UPLOAD) {
        throw new S3OperationError(
          `File ${entry.localPath} (${stat.size} bytes) would require ${requiredParts} parts with partSize ${partSize}, exceeding the S3 limit of ${MAX_PARTS_PER_UPLOAD} parts. Increase partSize to at least ${Math.ceil(stat.size / MAX_PARTS_PER_UPLOAD)} bytes`,
          bucket,
        );
      }

      const isLargeFile = stat.size > multipartThreshold;

      // MD5 is always needed: either for change detection (ETag comparison)
      // or for the x-amz-meta-content-md5 metadata on upload
      // Small files: read buffer once, compute MD5 from it, reuse buffer for upload
      // Large files: stream MD5 computation, then stream upload body separately
      let localMD5: string;
      let buffer: Buffer | undefined;

      if (isLargeFile) {
        localMD5 = await computeStreamMD5(fh);
      } else {
        buffer = await fh.readFile();
        localMD5 = computeBufferMD5(buffer);
      }

      const stored = await findSameObject(entry, localMD5);
      if (
        stored === 'unchecked' ||
        (stored && (await updateOptions(entry, stored, localMD5)))
      ) {
        completedOperations++;
        tracker.update(completedOperations, totalOperations);
        return;
      }

      const remote = remoteByKey.get(entry.s3Key);
      const storageClass =
        stored?.StorageClass ??
        (remote?.ETag === localMD5 ? remote.StorageClass : undefined);
      const putParams: PutObjectCommandInput = {
        ...(storageClass && { StorageClass: storageClass }),
        ...entry.objectOptions.params,
        Bucket: bucket,
        Key: entry.s3Key,
        // autoClose: false keeps the shared fd open — closed in the finally block
        Body: buffer ?? fh.createReadStream({ start: 0, autoClose: false }),
        Metadata: buildMetadata(entry.objectOptions, localMD5),
        ...(isLargeFile && { ContentLength: stat.size }),
      };

      const upload = new Upload({
        client: s3Client,
        params: putParams,
        queueSize,
        partSize,
        leavePartsOnError: false,
      });

      await upload.done();

      completedOperations++;
      tracker.update(completedOperations, totalOperations);
    } finally {
      await fh.close();
    }
  });

  warnArchived(archivedKeys, bucket, log);
  if (uncheckedKeys.length > 0) {
    log?.warning(
      `Could not check the options of ${uncheckedKeys.length} files in ${bucket}. If you removed acl or params, these files can still have the old values, such as a public ACL. Check the s3:GetObject permission: ${summarize(uncheckedKeys)}`,
    );
  }
  if (reuploadedKeys.length > 0) {
    log?.warning(
      `Uploaded ${reuploadedKeys.length} files to ${bucket} without comparing them, because their metadata could not be read. Check the s3:GetObject permission: ${summarize(reuploadedKeys)}`,
    );
  }

  // Delete removed files
  if (keysToDelete.length > 0) {
    await deleteObjectsByKeys({ s3Client, bucket, keys: keysToDelete });
    completedOperations++;
    tracker.update(completedOperations, totalOperations);
  }
}
