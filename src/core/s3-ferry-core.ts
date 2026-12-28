import child_process from 'node:child_process';
import path from 'node:path';
import { env } from 'node:process';
import type { S3Client } from '@aws-sdk/client-s3';
import { resolveStackOutput } from '@core/aws/cloudformation';
import {
  createS3Client,
  deleteDirectory,
  ensureAbortIncompleteMultipartUploadRule,
  listAllObjects,
  syncDirectoryMetadata,
  updateBucketTags,
  uploadDirectory,
} from '@core/aws/s3';
import {
  type AwsProviderExtended,
  type BucketSyncConfig,
  buildParamMatchers,
  ConfigValidationError,
  createExcludeMatcher,
  DEFAULT_ABORT_INCOMPLETE_MULTIPART_UPLOAD_DAYS,
  DEFAULT_MAX_CONCURRENCY,
  type ExcludeMatcher,
  getBucketConfigs,
  getEndpoint,
  IS_OFFLINE_ENV,
  isBucketEnabled,
  isReadableDirectory,
  isSameOrNested,
  type Plugin,
  parseBucketConfig,
  type RawBucketConfig,
  type RawS3FerryConfig,
  S3FerryError,
  scanLocalFiles,
  summarize,
  type Tag,
} from '@shared';

export interface S3FerryCoreOptions {
  provider: AwsProviderExtended;
  rawConfig: RawS3FerryConfig | RawBucketConfig[] | undefined;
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

interface PreparedFiles {
  files: string[];
  /** False when the list can't tell which remote files were removed */
  canDelete: boolean;
  /** Tells whether a remote file, relative to bucketPrefix, must be kept */
  isExcluded: ExcludeMatcher;
}

// Per entry, because entries can share a localDir and exclude different files
type LocalFilesCache = Map<BucketSyncConfig, PreparedFiles>;

export class S3FerryCore {
  private readonly provider: AwsProviderExtended;
  private readonly rawConfig: RawS3FerryConfig | RawBucketConfig[] | undefined;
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

    const localFilesCache = new Map() as LocalFilesCache;
    await this.sync(undefined, resolvedBuckets, localFilesCache);
    await this.syncMetadata(undefined, resolvedBuckets, localFilesCache);
    await this.syncBucketTags(undefined, resolvedBuckets);
  }

  async sync(
    invokedAsCommand?: boolean,
    preResolved?: ResolvedBucket[],
    localFilesCache = new Map() as LocalFilesCache,
  ): Promise<void> {
    return this.forEachBucket({
      prepare: (buckets) => this.prepareLocalFiles(buckets, localFilesCache),
      taskMessage: this.bucket
        ? `Syncing directory attached to S3 bucket ${this.bucket}`
        : 'Syncing directories to S3 buckets',
      preResolved,
      invokedAsCommand,
      successMessage: 'Synced files to S3 buckets',
      process: async ({ config, bucketName }) => {
        const localDir = this.getLocalDir(config);

        const bucketProgress = this.progress.create({
          message: `${localDir}: sync with bucket ${bucketName} (0%)`,
        });

        try {
          // prepareLocalFiles has set it for every entry
          const { files, canDelete, isExcluded } = localFilesCache.get(config)!;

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
            deleteRemoved: config.deleteRemoved && canDelete,
            isExcluded,
            defaultContentType: config.defaultContentType,
            params: paramMatchers,
            maxConcurrency: DEFAULT_MAX_CONCURRENCY,
            multipartThreshold: config.multipartThreshold,
            partSize: config.partSize,
            queueSize: config.queueSize,
            progress: bucketProgress,
            stage: this.stage,
            log: this.log,
            localFiles: files,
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
        if (config.params.length === 0) return;

        const localDir = this.getLocalDir(config);
        // Nothing is deleted here, so an incomplete list is only logged
        const { files } =
          localFilesCache?.get(config) ??
          this.listLocalFiles({ ...config, deleteRemoved: false });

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
            localFiles: files,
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

  // Only the last build is left in a directory, so the other buckets would get
  // the wrong files and lose their own
  private rejectConflictingBuilds(buckets: ResolvedBucket[]): void {
    const builds = buckets.filter(({ config }) => config.preCommand);

    for (const [index, { config: first }] of builds.entries()) {
      for (const { config: second } of builds.slice(index + 1)) {
        if (
          first.preCommand !== second.preCommand &&
          isSameOrNested(this.getLocalDir(first), this.getLocalDir(second))
        ) {
          throw new ConfigValidationError(
            `Invalid custom.s3Ferry: different preCommands build '${first.localDir}' and '${second.localDir}'. Use separate directories or a single command`,
          );
        }
      }
    }
  }

  private runPreCommand(config: BucketSyncConfig, command: string): void {
    const commandProgress = this.progress.create({
      message: `${this.getLocalDir(config)}: running pre-command...`,
    });
    try {
      child_process.execSync(command, {
        cwd: this.servicePath,
        stdio: 'inherit',
        timeout: config.preCommandTimeout * 1000,
      });
    } catch (err: unknown) {
      // The original error repeats the command, which can contain secrets
      const { code, signal, status } = err as {
        code?: string;
        signal?: string | null;
        status?: number | null;
      };
      const reason =
        code === 'ETIMEDOUT'
          ? `exceeded preCommandTimeout (${config.preCommandTimeout} seconds)`
          : `failed with ${signal ?? `exit code ${status}`}`;
      throw new S3FerryError(
        `preCommand for localDir '${config.localDir}' ${reason}`,
      );
    } finally {
      commandProgress.remove();
    }
  }

  private getLocalDir(config: BucketSyncConfig): string {
    return path.resolve(path.join(this.servicePath, config.localDir));
  }

  // Runs before any change in S3. Remote objects missing from these lists are
  // deleted when deleteRemoved is enabled, so every preCommand must finish first
  // and a list that is not complete must stop the sync.
  private async prepareLocalFiles(
    buckets: ResolvedBucket[],
    cache: LocalFilesCache,
  ): Promise<void> {
    this.rejectConflictingBuilds(buckets);
    for (const { config } of buckets) {
      if (config.preCommand) this.runPreCommand(config, config.preCommand);
    }

    for (const { config } of buckets) {
      cache.set(config, this.listLocalFiles(config));
    }
    await Promise.all(
      buckets.map((resolved) => this.rejectEmptyBuild(resolved, cache)),
    );
  }

  private listLocalFiles(config: BucketSyncConfig): PreparedFiles {
    const localDir = this.getLocalDir(config);
    const isExcludedByName = createExcludeMatcher(config.exclude);
    if (!isReadableDirectory(localDir)) {
      this.reportIncompleteList(
        config,
        `localDir '${localDir}' does not exist or is not a readable directory`,
      );
      return { files: [], canDelete: false, isExcluded: isExcludedByName };
    }

    const { files, unreadable, rejectedLinks, hidden } = scanLocalFiles({
      dir: localDir,
      exclude: config.exclude,
      allowedLinkTargets: config.allowedLinkTargets.map((target) =>
        path.resolve(this.servicePath, target),
      ),
    });
    if (rejectedLinks.length > 0) {
      const problem = rejectedLinks.join('\n');
      if (!this.isOffline()) {
        throw new ConfigValidationError(`Invalid custom.s3Ferry: ${problem}`);
      }
      this.log.error(`serverless-s3-ferry: ${problem}`);
    }
    if (hidden.length > 0) {
      this.log.warning(
        `Left out of ${localDir}, because they are links to excluded files: ${summarize(hidden)}`,
      );
    }
    if (unreadable.length > 0) {
      this.reportIncompleteList(config, `cannot read ${summarize(unreadable)}`);
    }

    return {
      files,
      canDelete: unreadable.length === 0 && rejectedLinks.length === 0,
      isExcluded: (relativePath) =>
        isExcludedByName(relativePath) ||
        hidden.some((item) =>
          // The same name can be stored in two Unicode forms
          `${relativePath}/`
            .normalize('NFC')
            .startsWith(`${item}/`.normalize('NFC')),
        ),
    };
  }

  // `sls offline start` must keep working before the first build
  private reportIncompleteList(config: BucketSyncConfig, problem: string) {
    if (config.deleteRemoved && !this.isOffline()) {
      throw new ConfigValidationError(
        `Sync stopped before any change: ${problem}`,
      );
    }
    this.log.error(`serverless-s3-ferry: ${problem}`);
  }

  // Usually a build that failed or wrote its files somewhere else
  private async rejectEmptyBuild(
    { config, bucketName }: ResolvedBucket,
    cache: LocalFilesCache,
  ): Promise<void> {
    const prepared = cache.get(config);
    if (!prepared || prepared.files.length > 0) return;
    if (!prepared.canDelete || !config.deleteRemoved) return;

    const remoteObjects = await listAllObjects({
      s3Client: this.getS3Client(),
      bucket: bucketName,
      prefix: config.bucketPrefix,
    });
    const hasFilesToLose = remoteObjects.some(({ Key }) => {
      const relativePath = Key.slice(config.bucketPrefix.length);
      // The S3 console creates an object for the folder itself
      return relativePath !== '' && !prepared.isExcluded(relativePath);
    });
    if (!hasFilesToLose) return;

    this.reportIncompleteList(
      config,
      `localDir '${this.getLocalDir(config)}' has no files to upload, and syncing it would delete every file in ${bucketName}/${config.bucketPrefix}`,
    );
    cache.set(config, { ...prepared, canDelete: false });
  }

  private async forEachBucket(options: {
    prepare?: (buckets: ResolvedBucket[]) => Promise<void>;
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
      await prepare?.(filteredBuckets);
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
      rawBuckets
        .filter(isBucketEnabled)
        .map(parseBucketConfig)
        .map(async (config) => ({
          config,
          bucketName: await this.getBucketName(config),
        })),
    );
  }
}
