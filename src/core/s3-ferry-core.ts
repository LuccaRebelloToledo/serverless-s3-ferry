import child_process from 'node:child_process';
import path from 'node:path';
import { env } from 'node:process';
import type { S3Client } from '@aws-sdk/client-s3';
import { resolveStackOutput } from '@core/aws/cloudformation';
import {
  createS3Client,
  deleteDirectory,
  ensureAbortIncompleteMultipartUploadRule,
  syncDirectoryMetadata,
  updateBucketTags,
  uploadDirectory,
} from '@core/aws/s3';
import {
  type AwsProviderExtended,
  type BucketSyncConfig,
  buildParamMatchers,
  ConfigValidationError,
  DEFAULT_ABORT_INCOMPLETE_MULTIPART_UPLOAD_DAYS,
  DEFAULT_MAX_CONCURRENCY,
  getBucketConfigs,
  getEndpoint,
  getLocalFiles,
  IS_OFFLINE_ENV,
  isReadableDirectory,
  type Plugin,
  PRE_COMMAND_TIMEOUT,
  parseBucketConfig,
  type RawBucketConfig,
  type RawS3FerryConfig,
  type Tag,
} from '@shared';

export interface S3FerryCoreOptions {
  provider: AwsProviderExtended;
  rawConfig: RawS3FerryConfig | RawBucketConfig[];
  servicePath: string;
  log: Plugin.Logging['log'];
  progress: Plugin.Logging['progress'];
  bucket?: string;
  stage?: string;
  offline?: boolean;
}

interface ResolvedBucket {
  config: BucketSyncConfig;
  bucketName: string;
}

// Per entry, because entries can publish different builds of the same localDir
type LocalFilesCache = Map<BucketSyncConfig, string[]>;

export class S3FerryCore {
  private readonly provider: AwsProviderExtended;
  private readonly rawConfig: RawS3FerryConfig | RawBucketConfig[];
  private readonly servicePath: string;
  private readonly log: Plugin.Logging['log'];
  private readonly progress: Plugin.Logging['progress'];
  private readonly bucket?: string;
  private readonly stage?: string;
  private offline: boolean;
  private _s3Client: S3Client | null = null;

  constructor(options: S3FerryCoreOptions) {
    this.provider = options.provider;
    this.rawConfig = options.rawConfig;
    this.servicePath = options.servicePath;
    this.log = options.log;
    this.progress = options.progress;
    this.bucket = options.bucket;
    this.stage = options.stage;
    this.offline = options.offline ?? false;
  }

  setOffline(): void {
    this.offline = true;
    this._s3Client = null;
  }

  async performFullSync(): Promise<void> {
    const resolvedBuckets = await this.resolveBuckets();
    if (!resolvedBuckets) {
      this.log.error(
        'serverless-s3-ferry requires at least one configuration entry in custom.s3Ferry',
      );
      return;
    }

    const localFilesCache: LocalFilesCache = new Map();
    await this.sync(undefined, resolvedBuckets, localFilesCache);
    await this.syncMetadata(undefined, resolvedBuckets, localFilesCache);
    await this.syncBucketTags(undefined, resolvedBuckets);
  }

  async sync(
    invokedAsCommand?: boolean,
    preResolved?: ResolvedBucket[],
    localFilesCache: LocalFilesCache = new Map(),
  ): Promise<void> {
    return this.forEachBucket({
      taskMessage: this.bucket
        ? `Syncing directory attached to S3 bucket ${this.bucket}`
        : 'Syncing directories to S3 buckets',
      preResolved,
      invokedAsCommand,
      successMessage: 'Synced files to S3 buckets',
      processAll: (buckets, process) =>
        this.syncInOrder(buckets, localFilesCache, process),
      process: async ({ config, bucketName }) => {
        const localDir = this.getLocalDir(config);

        const bucketProgress = this.progress.create({
          message: `${localDir}: sync with bucket ${bucketName} (0%)`,
        });

        try {
          const localFiles = localFilesCache.get(config);

          // Apply lifecycle rule before upload so incomplete multipart uploads
          // are cleaned up even if the upload fails partway through
          const abortDays =
            config.abortIncompleteMultipartUploadDays ??
            DEFAULT_ABORT_INCOMPLETE_MULTIPART_UPLOAD_DAYS;

          if (abortDays !== false) {
            await ensureAbortIncompleteMultipartUploadRule({
              s3Client: this.getS3Client(),
              bucket: bucketName,
              prefix: config.bucketPrefix,
              daysAfterInitiation: abortDays,
            });
          }

          const paramMatchers = buildParamMatchers(config.params);

          await uploadDirectory({
            s3Client: this.getS3Client(),
            localDir,
            bucket: bucketName,
            prefix: config.bucketPrefix,
            acl: config.acl,
            deleteRemoved: config.deleteRemoved,
            defaultContentType: config.defaultContentType,
            params: paramMatchers,
            maxConcurrency: DEFAULT_MAX_CONCURRENCY,
            multipartThreshold: config.multipartThreshold,
            partSize: config.partSize,
            queueSize: config.queueSize,
            progress: bucketProgress,
            stage: this.stage,
            log: this.log,
            localFiles,
          });
        } finally {
          bucketProgress.remove();
        }
      },
    });
  }

  async clear(): Promise<void> {
    return this.forEachBucket({
      taskMessage: 'Removing objects from S3 buckets',
      nullLog: (msg) => this.log.notice(msg),
      nullMessage:
        'No configuration found for serverless-s3-ferry, skipping removal...',
      successMessage: 'Removed objects from S3 buckets',
      process: async ({ config, bucketName }) => {
        if (!config.enabled) return;

        const bucketProgress = this.progress.create({
          message: `${bucketName}: removing files with prefix ${config.bucketPrefix} (0%)`,
        });

        try {
          await deleteDirectory({
            s3Client: this.getS3Client(),
            bucket: bucketName,
            prefix: config.bucketPrefix,
            progress: bucketProgress,
          });
        } finally {
          bucketProgress.remove();
        }
      },
    });
  }

  async syncMetadata(
    invokedAsCommand?: boolean,
    preResolved?: ResolvedBucket[],
    localFilesCache?: LocalFilesCache,
  ): Promise<void> {
    return this.forEachBucket({
      taskMessage: 'Syncing bucket metadata',
      preResolved,
      invokedAsCommand,
      successMessage: 'Synced bucket metadata',
      process: async ({ config, bucketName }) => {
        if (!config.enabled || config.params.length === 0) return;

        const localDir = this.getLocalDir(config);
        const localFiles = localFilesCache?.get(config);

        const bucketProgress = this.progress.create({
          message: `${localDir}: sync bucket metadata to ${bucketName} (0%)`,
        });

        try {
          await syncDirectoryMetadata({
            s3Client: this.getS3Client(),
            localDir,
            bucket: bucketName,
            bucketPrefix: config.bucketPrefix,
            acl: config.acl,
            defaultContentType: config.defaultContentType,
            params: config.params,
            stage: this.stage,
            progress: bucketProgress,
            log: this.log,
            localFiles,
          });
        } finally {
          bucketProgress.remove();
        }
      },
    });
  }

  async syncBucketTags(
    invokedAsCommand?: boolean,
    preResolved?: ResolvedBucket[],
  ): Promise<void> {
    return this.forEachBucket({
      taskMessage: 'Updating bucket tags',
      preResolved,
      invokedAsCommand,
      successMessage: 'Updated bucket tags',
      process: async ({ config, bucketName }) => {
        if (!config.bucketTags) return;

        const tagsToUpdate: Tag[] = Object.keys(config.bucketTags)
          .map((tagKey) => ({
            Key: tagKey,
            Value: config.bucketTags?.[tagKey],
          }))
          .filter((tag): tag is Tag => !!tag.Value);

        const bucketProgress = this.progress.create({
          message: `${bucketName}: sync bucket tags`,
        });

        try {
          await updateBucketTags({
            s3Client: this.getS3Client(),
            bucket: bucketName,
            tagsToUpdate,
          });
        } finally {
          bucketProgress.remove();
        }
      },
    });
  }

  // Remote objects missing from an entry's file list are deleted when
  // deleteRemoved is enabled, so the list must match what the entry publishes:
  // - entries with a preCommand sync one at a time, before the next command can
  //   change their files
  // - the others sync last, when no command can change their files anymore
  private async syncInOrder(
    buckets: ResolvedBucket[],
    cache: LocalFilesCache,
    process: (resolved: ResolvedBucket) => Promise<void>,
  ): Promise<void> {
    const enabled = buckets.filter(({ config }) => config.enabled);

    for (const resolved of enabled) {
      const { config } = resolved;
      if (!config.preCommand) continue;

      this.runPreCommand(config.preCommand, this.getLocalDir(config));
      this.listLocalFiles(config, cache);
      await process(resolved);
    }

    const remaining = enabled.filter(({ config }) => !config.preCommand);
    for (const { config } of remaining) {
      this.listLocalFiles(config, cache);
    }
    await Promise.all(remaining.map(process));
  }

  private runPreCommand(command: string, localDir: string): void {
    const commandProgress = this.progress.create({
      message: `${localDir}: running pre-command...`,
    });
    try {
      child_process.execSync(command, {
        stdio: 'inherit',
        timeout: PRE_COMMAND_TIMEOUT,
      });
    } finally {
      commandProgress.remove();
    }
  }

  private listLocalFiles(
    config: BucketSyncConfig,
    cache: LocalFilesCache,
  ): void {
    const localDir = this.getLocalDir(config);
    // A missing directory must not count as an empty one
    if (config.deleteRemoved && !isReadableDirectory(localDir)) {
      throw new ConfigValidationError(
        `Invalid custom.s3Ferry: localDir '${localDir}' does not exist or is not a readable directory`,
      );
    }
    cache.set(config, getLocalFiles({ dir: localDir, log: this.log }));
  }

  private getLocalDir(config: BucketSyncConfig): string {
    return path.join(this.servicePath, config.localDir);
  }

  private async forEachBucket(options: {
    taskMessage: string;
    nullMessage?: string;
    nullLog?: (message: string) => void;
    preResolved?: ResolvedBucket[];
    process: (resolved: ResolvedBucket) => Promise<void>;
    processAll?: (
      buckets: ResolvedBucket[],
      process: (resolved: ResolvedBucket) => Promise<void>,
    ) => Promise<unknown>;
    invokedAsCommand?: boolean;
    successMessage: string;
  }): Promise<void> {
    const {
      taskMessage,
      nullMessage = 'serverless-s3-ferry requires at least one configuration entry in custom.s3Ferry',
      nullLog = (msg: string) => this.log.error(msg),
      preResolved,
      process,
      processAll = (buckets, process) => Promise.all(buckets.map(process)),
      invokedAsCommand,
      successMessage,
    } = options;

    const resolvedBuckets = preResolved ?? (await this.resolveBuckets());
    if (!resolvedBuckets) {
      nullLog(nullMessage);
      return;
    }

    const filteredBuckets = this.bucket
      ? resolvedBuckets.filter((rb) => rb.bucketName === this.bucket)
      : resolvedBuckets;

    const taskProgress = this.progress.create({ message: taskMessage });

    try {
      await processAll(filteredBuckets, process);

      if (invokedAsCommand) {
        this.log.success(successMessage);
      } else {
        this.log.verbose(successMessage);
      }
    } finally {
      taskProgress.remove();
    }
  }

  private isOffline(): boolean {
    return this.offline || !!env[IS_OFFLINE_ENV];
  }

  private getS3Client(): S3Client {
    if (!this._s3Client) {
      const endpoint = getEndpoint(this.rawConfig);
      this._s3Client = createS3Client({
        provider: this.provider,
        endpoint,
        offline: this.isOffline(),
      });
    }
    return this._s3Client;
  }

  private async getBucketName(config: BucketSyncConfig): Promise<string> {
    if (config.bucketName) {
      return config.bucketName;
    }

    if (config.bucketNameKey) {
      return resolveStackOutput({
        provider: this.provider,
        outputKey: config.bucketNameKey,
      });
    }

    throw new ConfigValidationError(
      'Unable to find bucketName. Please provide a value for bucketName or bucketNameKey',
    );
  }

  private async resolveBuckets(): Promise<ResolvedBucket[] | null> {
    const rawBuckets = getBucketConfigs(this.rawConfig);
    if (!rawBuckets) return null;

    return Promise.all(
      rawBuckets.map(async (raw) => {
        const config = parseBucketConfig(raw);
        const bucketName = await this.getBucketName(config);
        return { config, bucketName };
      }),
    );
  }
}
