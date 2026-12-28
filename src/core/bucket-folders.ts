import {
  type BucketSyncConfig,
  ConfigValidationError,
  isBucketEnabled,
  parsePrefix,
  type RawBucketConfig,
} from '@shared';

interface BucketFolder {
  bucketName: string;
  prefix: string;
}

interface BucketEntry {
  config: BucketSyncConfig;
  bucketName: string;
}

export interface ResolvedBucket extends BucketEntry {
  /** Prefixes of enabled entries inside this one. Those entries manage them */
  foreignPrefixes: string[];
  /** Same for disabled entries. Their files are kept, but can be replaced */
  disabledPrefixes: string[];
}

// Prefixes are complete keys, and paths are relative to the entry's own prefix
export function isUnder(
  prefixes: string[],
  relativePath: string,
  ownPrefix: string,
): boolean {
  return prefixes.some((prefix) =>
    `${ownPrefix}${relativePath}`.startsWith(prefix),
  );
}

export function isKeptForOthers(
  { config, foreignPrefixes, disabledPrefixes }: ResolvedBucket,
  relativePath: string,
): boolean {
  return isUnder(
    [...foreignPrefixes, ...disabledPrefixes],
    relativePath,
    config.bucketPrefix,
  );
}

/** Finds out which folders of a bucket belong to other entries. */
export function assignFolders(
  entries: BucketEntry[],
  rawBuckets: RawBucketConfig[],
): ResolvedBucket[] {
  rejectSharedFolders(entries);

  const enabledFolders = entries.map(({ config, bucketName }) => ({
    bucketName,
    prefix: config.bucketPrefix,
  }));
  const disabledFolders = getDisabledFolders(rawBuckets);
  return entries.map((entry) => {
    const folder = {
      bucketName: entry.bucketName,
      prefix: entry.config.bucketPrefix,
    };
    return {
      ...entry,
      foreignPrefixes: getNestedPrefixes(folder, enabledFolders),
      disabledPrefixes: getNestedPrefixes(folder, disabledFolders),
    };
  });
}

// Both would delete the files of the other one
function rejectSharedFolders(entries: BucketEntry[]): void {
  for (const [index, first] of entries.entries()) {
    for (const second of entries.slice(index + 1)) {
      if (
        first.bucketName === second.bucketName &&
        first.config.bucketPrefix === second.config.bucketPrefix &&
        (first.config.deleteRemoved || second.config.deleteRemoved)
      ) {
        throw new ConfigValidationError(
          `Invalid custom.s3Ferry: two entries publish to '${first.bucketName}/${first.config.bucketPrefix}', and would delete each other's files. Use a different bucketPrefix, or deleteRemoved: false in both`,
        );
      }
    }
  }
}

// Disabled entries are not validated, so only the ones that are clear count
function getDisabledFolders(rawBuckets: RawBucketConfig[]): BucketFolder[] {
  return rawBuckets.flatMap((raw) => {
    if (isBucketEnabled(raw) || !raw.bucketName) return [];
    try {
      return [
        { bucketName: raw.bucketName, prefix: parsePrefix(raw.bucketPrefix) },
      ];
    } catch {
      return [];
    }
  });
}

function getNestedPrefixes(
  { bucketName, prefix }: BucketFolder,
  folders: BucketFolder[],
): string[] {
  return folders
    .filter(
      (folder) =>
        folder.bucketName === bucketName &&
        folder.prefix !== prefix &&
        folder.prefix.startsWith(prefix),
    )
    .map((folder) => folder.prefix);
}
