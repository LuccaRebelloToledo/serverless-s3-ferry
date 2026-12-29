import { ObjectCannedACL } from '@aws-sdk/client-s3';
import {
  type BucketSyncConfig,
  ConfigValidationError,
  DEFAULT_PRE_COMMAND_TIMEOUT,
  MAX_PART_SIZE,
  MIN_ABORT_INCOMPLETE_MULTIPART_UPLOAD_DAYS,
  MIN_PART_SIZE,
  MIN_QUEUE_SIZE,
  type ObjectParams,
  ONLY_FOR_STAGE_KEY,
  type ParamMatcher,
  type RawBucketConfig,
  type RawS3FerryConfig,
  S3_CONFIG_HASH_METADATA_KEY,
  S3_CONTENT_MD5_METADATA_KEY,
} from '@shared';

type RawConfig = RawS3FerryConfig | RawBucketConfig[] | undefined;

// Serverless passes `--param` and `${env:}` values as strings, and the string
// 'false' is truthy
function parseBoolean(
  name: string,
  value: unknown,
  defaultValue: boolean,
): boolean {
  if (value == null) return defaultValue;

  const text = String(value).toLowerCase();
  if (text === 'true') return true;
  if (text === 'false') return false;
  throw new ConfigValidationError(
    `Invalid custom.s3Ferry: ${name} must be true or false`,
  );
}

// 'assets' would also match 'assets-old/' in S3, so a prefix is always a folder
export function parsePrefix(value: unknown): string {
  if (value == null || value === '') return '';
  if (typeof value !== 'string') {
    throw new ConfigValidationError(
      'Invalid custom.s3Ferry: bucketPrefix must be text. Put it in quotes',
    );
  }

  const folder = value.endsWith('/') ? value : `${value}/`;
  // Usually an empty variable, as in `uploads/${param:tenant, ''}/`. Ignoring it
  // would sync, and delete, in the parent folder or the whole bucket
  if (folder.startsWith('/') || folder.includes('//')) {
    throw new ConfigValidationError(
      `Invalid custom.s3Ferry: bucketPrefix '${value}' has an empty folder name. Check for an empty variable. Without a prefix, the whole bucket is synced and removed files are deleted from all of it`,
    );
  }
  return folder;
}

export function getBucketConfigs(
  rawConfig: RawConfig,
): RawBucketConfig[] | null {
  if (Array.isArray(rawConfig)) {
    return rawConfig;
  }
  if (Array.isArray(rawConfig?.buckets)) {
    return rawConfig.buckets;
  }
  return null;
}

function parseTextList(name: string, value: unknown): string[] {
  if (value == null) return [];
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === 'string' && item !== '')
  ) {
    throw new ConfigValidationError(
      `Invalid custom.s3Ferry: ${name} must be a list of text values`,
    );
  }
  return value;
}

function parseAcl(name: string, value: unknown): ObjectCannedACL | undefined {
  if (value == null) return undefined;

  const names = Object.values(ObjectCannedACL);
  const acl = names.find((item) => item === value);
  if (acl) return acl;
  throw new ConfigValidationError(
    `Invalid custom.s3Ferry: ${name} must be one of ${names.join(', ')}`,
  );
}

function parseAccountId(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === 'string' && /^\d{12}$/.test(value)) return value;
  throw new ConfigValidationError(
    'Invalid custom.s3Ferry: expectedBucketOwner must be an AWS account ID of 12 digits, in quotes',
  );
}

function isMap(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseParams(value: unknown): ParamMatcher[] {
  if (value == null) return [];

  const items: unknown[] = Array.isArray(value) ? value : [value];
  const rules = items.flatMap((item) =>
    isMap(item) ? Object.entries(item) : [['', item]],
  ) as [string, unknown][];
  if (
    !Array.isArray(value) ||
    !rules.every(([glob, params]) => glob && (params === null || isMap(params)))
  ) {
    throw new ConfigValidationError(
      "Invalid custom.s3Ferry: params must be a list of patterns with their options, as in - '*.js': { CacheControl: no-cache }",
    );
  }
  rejectEmptyFolders(
    'params',
    rules.map(([glob]) => glob),
  );
  return rules.map(([glob, params]) => ({
    glob,
    params: parseObjectParams((params ?? {}) as ObjectParams),
  }));
}

function parseObjectParams(params: ObjectParams): ObjectParams {
  // The AWS SDK ignores unknown names, and `acl: private` would do nothing
  for (const name of Object.keys(params)) {
    const isMisspelled = ['ACL', ONLY_FOR_STAGE_KEY].some(
      (known) => name !== known && name.toLowerCase() === known.toLowerCase(),
    );
    if (isMisspelled || !/^[A-Z]/.test(name)) {
      throw new ConfigValidationError(
        `Invalid custom.s3Ferry: unknown option '${name}' in params. Names are written as in the S3 API, such as CacheControl, ACL and OnlyForStage`,
      );
    }
  }
  parseAcl('ACL in params', params['ACL']);

  // An empty variable would publish the file in every stage
  const stage = params[ONLY_FOR_STAGE_KEY];
  if (
    ONLY_FOR_STAGE_KEY in params &&
    (typeof stage !== 'string' || stage === '')
  ) {
    throw new ConfigValidationError(
      'Invalid custom.s3Ferry: OnlyForStage must be the name of a stage',
    );
  }

  return params['Metadata'] == null
    ? params
    : { ...params, Metadata: parseMetadata(params['Metadata']) };
}

// S3 returns the names in lower case and the values as text
function parseMetadata(value: unknown): Record<string, string> {
  if (
    !isMap(value) ||
    Object.values(value).some(
      (item) => item == null || typeof item === 'object',
    )
  ) {
    throw new ConfigValidationError(
      'Invalid custom.s3Ferry: Metadata must be a list of names and text values',
    );
  }

  const metadata = Object.fromEntries(
    Object.entries(value).map(([name, item]) => [
      name.toLowerCase(),
      String(item),
    ]),
  );
  for (const name of [
    S3_CONTENT_MD5_METADATA_KEY,
    S3_CONFIG_HASH_METADATA_KEY,
  ]) {
    if (name in metadata) {
      throw new ConfigValidationError(
        `Invalid custom.s3Ferry: the Metadata name '${name}' is used by the plugin`,
      );
    }
  }
  return metadata;
}

// Usually an empty variable, as in `/${param:folder, ''}/`. The pattern would
// match nothing, or everything
function rejectEmptyFolders(name: string, patterns: string[]): void {
  for (const pattern of patterns) {
    const path = pattern.replace(/^!/, '').replace(/^\.?\//, '');
    if (path === '' || /^\.?\/|\/\.?\//.test(path)) {
      throw new ConfigValidationError(
        `Invalid custom.s3Ferry: the pattern '${pattern}' in ${name} has an empty folder name. Check for an empty variable`,
      );
    }
  }
}

function parseExclude(value: unknown): string[] {
  const patterns = parseTextList('exclude', value);
  rejectEmptyFolders('exclude', patterns);
  return patterns;
}

export function isBucketEnabled(raw: RawBucketConfig): boolean {
  return parseBoolean('enabled', raw.enabled, true);
}

export function parseBucketConfig(raw: RawBucketConfig): BucketSyncConfig {
  if ((!raw.bucketName && !raw.bucketNameKey) || !raw.localDir) {
    throw new ConfigValidationError(
      'Invalid custom.s3Ferry: each bucket entry must have (bucketName or bucketNameKey) and localDir',
    );
  }

  if (raw.partSize != null) {
    if (!Number.isInteger(raw.partSize)) {
      throw new ConfigValidationError(
        'Invalid custom.s3Ferry: partSize must be an integer',
      );
    }
    if (raw.partSize < MIN_PART_SIZE) {
      throw new ConfigValidationError(
        `Invalid custom.s3Ferry: partSize must be at least ${MIN_PART_SIZE} bytes (5 MiB)`,
      );
    }
    if (raw.partSize > MAX_PART_SIZE) {
      throw new ConfigValidationError(
        `Invalid custom.s3Ferry: partSize must not exceed ${MAX_PART_SIZE} bytes (5 GiB)`,
      );
    }
  }

  if (raw.queueSize != null) {
    if (!Number.isInteger(raw.queueSize)) {
      throw new ConfigValidationError(
        'Invalid custom.s3Ferry: queueSize must be an integer',
      );
    }
    if (raw.queueSize < MIN_QUEUE_SIZE) {
      throw new ConfigValidationError(
        `Invalid custom.s3Ferry: queueSize must be at least ${MIN_QUEUE_SIZE}`,
      );
    }
  }

  if (raw.multipartThreshold != null) {
    if (!Number.isInteger(raw.multipartThreshold)) {
      throw new ConfigValidationError(
        'Invalid custom.s3Ferry: multipartThreshold must be an integer',
      );
    }
    if (raw.multipartThreshold < 0) {
      throw new ConfigValidationError(
        'Invalid custom.s3Ferry: multipartThreshold must not be negative',
      );
    }
  }

  if (
    raw.abortIncompleteMultipartUploadDays != null &&
    raw.abortIncompleteMultipartUploadDays !== false
  ) {
    if (!Number.isInteger(raw.abortIncompleteMultipartUploadDays)) {
      throw new ConfigValidationError(
        'Invalid custom.s3Ferry: abortIncompleteMultipartUploadDays must be an integer or false to disable',
      );
    }
    if (
      raw.abortIncompleteMultipartUploadDays <
      MIN_ABORT_INCOMPLETE_MULTIPART_UPLOAD_DAYS
    ) {
      throw new ConfigValidationError(
        `Invalid custom.s3Ferry: abortIncompleteMultipartUploadDays must be at least ${MIN_ABORT_INCOMPLETE_MULTIPART_UPLOAD_DAYS} or false to disable`,
      );
    }
  }

  const preCommandTimeout =
    raw.preCommandTimeout ?? DEFAULT_PRE_COMMAND_TIMEOUT;
  if (!Number.isInteger(preCommandTimeout) || preCommandTimeout < 1) {
    throw new ConfigValidationError(
      'Invalid custom.s3Ferry: preCommandTimeout must be a whole number of seconds, at least 1',
    );
  }

  return {
    bucketName: raw.bucketName,
    bucketNameKey: raw.bucketNameKey,
    localDir: raw.localDir,
    bucketPrefix: parsePrefix(raw.bucketPrefix),
    acl: parseAcl('acl', raw.acl),
    enabled: isBucketEnabled(raw),
    exclude: parseExclude(raw.exclude),
    allowedLinkTargets: parseTextList(
      'allowedLinkTargets',
      raw.allowedLinkTargets,
    ),
    deleteRemoved: parseBoolean('deleteRemoved', raw.deleteRemoved, true),
    defaultContentType: raw.defaultContentType,
    preCommand: raw.preCommand,
    preCommandTimeout,
    params: parseParams(raw.params),
    bucketTags: raw.bucketTags,
    multipartThreshold: raw.multipartThreshold,
    partSize: raw.partSize,
    queueSize: raw.queueSize,
    abortIncompleteMultipartUploadDays: raw.abortIncompleteMultipartUploadDays,
    expectedBucketOwner: parseAccountId(raw.expectedBucketOwner),
  };
}

interface GetNoSyncOptions {
  rawConfig: RawConfig;
  optionNoSync?: boolean;
}

export function getNoSync(options: GetNoSyncOptions): boolean {
  const { rawConfig, optionNoSync } = options;
  if (optionNoSync) {
    return true;
  }
  if (Array.isArray(rawConfig)) {
    return false;
  }
  return parseBoolean('noSync', rawConfig?.noSync, false);
}

export function getEndpoint(rawConfig: RawConfig): string | null {
  if (Array.isArray(rawConfig)) {
    return null;
  }
  return typeof rawConfig?.endpoint === 'string' ? rawConfig.endpoint : null;
}

export function getCustomHooks(rawConfig: RawConfig): string[] {
  if (Array.isArray(rawConfig)) {
    return [];
  }
  return Array.isArray(rawConfig?.hooks) ? rawConfig.hooks : [];
}
