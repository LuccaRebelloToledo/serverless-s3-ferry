import { type BucketSyncConfig, ConfigValidationError } from '@shared';

/** The folder of a disabled entry, which is not validated */
export interface DisabledFolder {
  /** Undefined when it can be any bucket */
  bucketName: string | undefined;
  /** Undefined when it can be any folder */
  prefix: string | undefined;
}

export interface BucketEntry {
  config: BucketSyncConfig;
  bucketName: string;
}

export interface ResolvedBucket extends BucketEntry {
  /** Prefixes of enabled entries inside this one. Those entries manage them */
  foreignPrefixes: string[];
  /**
   * Same for disabled entries. Their files are kept, but can be replaced. It is
   * this entry's own prefix when the disabled folder is not known
   */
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
  disabledFolders: DisabledFolder[],
): ResolvedBucket[] {
  rejectSharedFolders(entries);

  return entries.map((entry) => {
    const { bucketName, config } = entry;
    const ownPrefix = config.bucketPrefix;
    const isInside = (prefix: string) =>
      prefix !== ownPrefix && prefix.startsWith(ownPrefix);

    const foreignPrefixes = entries
      .filter((other) => other.bucketName === bucketName)
      .map((other) => other.config.bucketPrefix)
      .filter(isInside);
    const disabledPrefixes = disabledFolders
      .filter((folder) => (folder.bucketName ?? bucketName) === bucketName)
      .map((folder) => folder.prefix)
      .filter((prefix) => prefix === undefined || isInside(prefix))
      .map((prefix) => prefix ?? ownPrefix)
      // Enabled entries decide what happens in their folders
      .filter((prefix) => !foreignPrefixes.some((p) => prefix.startsWith(p)));

    return { ...entry, foreignPrefixes, disabledPrefixes };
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
