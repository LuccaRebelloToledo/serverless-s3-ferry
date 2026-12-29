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
  /**
   * Read when a command runs, because Serverless turns `-b` into `bucket` after
   * it creates the plugin.
   */
  getBucket?: () => string | undefined;
  stage?: string;
  offline?: boolean;
}

interface ResolvedBucket {
  config: BucketSyncConfig;
  bucketName: string;
}

export class S3FerryCore {
  private readonly provider: AwsProviderExtended;
  private readonly rawConfig: RawS3FerryConfig | RawBucketConfig[];
  private readonly servicePath: string;
  private readonly log: Plugin.Logging['log'];
  private readonly progress: Plugin.Logging['progress'];
  private readonly getBucket: () => string | undefined;
  private readonly stage?: string;
  private offline: boolean;
  private _s3Client: S3Client | null = null;

  constructor(options: S3FerryCoreOptions) {
    this.provider = options.provider;
    this.rawConfig = options.rawConfig;
    this.servicePath = options.servicePath;
    this.log = options.log;
    this.progress = options.progress;
    this.getBucket = options.getBucket ?? (() => undefined);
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

    const localFilesCache = new Map<string, string[]>();
    await this.sync(undefined, resolvedBuckets, localFilesCache);
    await this.syncMetadata(undefined, resolvedBuckets, localFilesCache);
    await this.syncBucketTags(undefined, resolvedBuckets);
  }

  async sync(
    invokedAsCommand?: boolean,
    preResolved?: ResolvedBucket[],
    localFilesCache = new Map<string, string[]>(),
  ): Promise<void> {
    // Local directories that can't tell which remote files were removed
    let keepRemoteDirs = new Set<string>();

    return this.forEachBucket({
      prepare: (buckets) => {
        keepRemoteDirs = this.findAmbiguousDirs(buckets);
        this.prepareLocalFiles(buckets, localFilesCache, keepRemoteDirs);
      },
      taskMessage: 'Syncing directories to S3 buckets',
      preResolved,
      invokedAsCommand,
      successMessage: 'Synced files to S3 buckets',
      process: async ({ config, bucketName }) => {
        if (!config.enabled) return;

        const localDir = this.getLocalDir(config);

        const bucketProgress = this.progress.create({
          message: `${localDir}: sync with bucket ${bucketName} (0%)`,
        });

        try {
          const localFiles = this.getCachedLocalFiles({
            localDir,
            cache: localFilesCache,
          });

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
            deleteRemoved:
              config.deleteRemoved && !keepRemoteDirs.has(localDir),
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
    localFilesCache?: Map<string, string[]>,
  ): Promise<void> {
    return this.forEachBucket({
      taskMessage: 'Syncing bucket metadata',
      preResolved,
      invokedAsCommand,
      successMessage: 'Synced bucket metadata',
      process: async ({ config, bucketName }) => {
        if (!config.enabled || config.params.length === 0) return;

        const localDir = this.getLocalDir(config);
        const localFiles = this.getCachedLocalFiles({
          localDir,
          cache: localFilesCache,
        });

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

  // When different preCommands build the same localDir, only the last build is
  // left. Deleting what it lacks would remove the files of the other builds.
  private findAmbiguousDirs(buckets: ResolvedBucket[]): Set<string> {
    const commandByDir = new Map<string, string>();
    const ambiguousDirs = new Set<string>();

    for (const { config } of buckets) {
      if (!config.enabled || !config.preCommand) continue;

      const localDir = this.getLocalDir(config);
      const command = commandByDir.get(localDir) ?? config.preCommand;
      commandByDir.set(localDir, command);
      if (command !== config.preCommand) ambiguousDirs.add(localDir);
    }

    for (const localDir of ambiguousDirs) {
      this.log.warning(
        `Different preCommands build ${localDir}, so every bucket gets the last build. No remote files will be deleted. Use a different localDir for each build`,
      );
    }
    return ambiguousDirs;
  }

  private getLocalDir(config: BucketSyncConfig): string {
    return path.resolve(path.join(this.servicePath, config.localDir));
  }

  // Runs before any S3 call. Remote objects missing from these lists are deleted
  // when deleteRemoved is enabled, so every preCommand must finish first and a
  // missing directory must not count as an empty one.
  private prepareLocalFiles(
    buckets: ResolvedBucket[],
    cache: Map<string, string[]>,
    keepRemoteDirs: Set<string>,
  ): void {
    const entries = buckets
      .filter(({ config }) => config.enabled)
      .map(({ config }) => ({
        config,
        localDir: this.getLocalDir(config),
      }));

    for (const { config, localDir } of entries) {
      if (!config.preCommand) continue;

      const commandProgress = this.progress.create({
        message: `${localDir}: running pre-command...`,
      });
      try {
        child_process.execSync(config.preCommand, {
          stdio: 'inherit',
          timeout: PRE_COMMAND_TIMEOUT,
        });
      } finally {
        commandProgress.remove();
      }
    }

    for (const { config, localDir } of entries) {
      if (config.deleteRemoved && !isReadableDirectory(localDir)) {
        // `sls offline start` must keep working before the first build
        if (!this.isOffline()) {
          throw new ConfigValidationError(
            `Invalid custom.s3Ferry: localDir '${localDir}' does not exist or is not a readable directory`,
          );
        }
        keepRemoteDirs.add(localDir);
      }
      this.getCachedLocalFiles({ localDir, cache });
    }
  }

  private async forEachBucket(options: {
    prepare?: (buckets: ResolvedBucket[]) => void;
    taskMessage: string;
    nullMessage?: string;
    nullLog?: (message: string) => void;
    preResolved?: ResolvedBucket[];
    process: (resolved: ResolvedBucket) => Promise<void>;
    invokedAsCommand?: boolean;
    successMessage: string;
  }): Promise<void> {
    const {
      prepare,
      taskMessage,
      nullMessage = 'serverless-s3-ferry requires at least one configuration entry in custom.s3Ferry',
      nullLog = (msg: string) => this.log.error(msg),
      preResolved,
      process,
      invokedAsCommand,
      successMessage,
    } = options;

    const bucket = this.getBucket();
    // Usually an unset variable. Without the filter, every bucket would change.
    // Not checked in deploy and remove, which have a --bucket of Serverless
    if (invokedAsCommand && bucket !== undefined && !bucket) {
      throw new ConfigValidationError(
        '--bucket is empty. Give it the name of a bucket',
      );
    }

    const resolvedBuckets = preResolved ?? (await this.resolveBuckets());
    if (!resolvedBuckets) {
      nullLog(nullMessage);
      return;
    }

    const filteredBuckets = bucket
      ? resolvedBuckets.filter((rb) => rb.bucketName === bucket)
      : resolvedBuckets;
    if (invokedAsCommand && bucket && filteredBuckets.length === 0) {
      const names = new Set(resolvedBuckets.map((rb) => rb.bucketName));
      throw new ConfigValidationError(
        `bucket '${bucket}' is not in custom.s3Ferry. Use one of: ${[...names].join(', ')}`,
      );
    }

    const taskProgress = this.progress.create({ message: taskMessage });

    try {
      prepare?.(filteredBuckets);
      await Promise.all(filteredBuckets.map(process));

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

  private getCachedLocalFiles(options: {
    localDir: string;
    cache?: Map<string, string[]>;
  }): string[] {
    const { localDir, cache } = options;
    if (cache) {
      let files = cache.get(localDir);
      if (!files) {
        files = getLocalFiles({ dir: localDir, log: this.log });
        cache.set(localDir, files);
      }
      return files;
    }
    return getLocalFiles({ dir: localDir, log: this.log });
  }
}
