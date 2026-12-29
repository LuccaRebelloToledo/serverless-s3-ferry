import child_process from 'node:child_process';
import path from 'node:path';
import { env } from 'node:process';
import type { S3Client } from '@aws-sdk/client-s3';
import { resolveStackOutput } from '@core/aws/cloudformation';
import {
  createObjectOptionsResolver,
  createS3Client,
  deleteDirectory,
  ensureAbortIncompleteMultipartUploadRule,
  keepsOldVersions,
  listAllObjects,
  syncDirectoryMetadata,
  updateBucketTags,
  uploadDirectory,
} from '@core/aws/s3';
import {
  type AwsProviderExtended,
  type BucketSyncConfig,
  ConfigValidationError,
  createExcludeMatcher,
  DEFAULT_MAX_CONCURRENCY,
  type ExcludeMatcher,
  getBucketConfigs,
  getEndpoint,
  IS_OFFLINE_ENV,
  isBucketEnabled,
  isReadableDirectory,
  isSameOrNested,
  MissingStackOutputError,
  type Plugin,
  parseBucketConfig,
  parsePrefix,
  type RawBucketConfig,
  type RawS3FerryConfig,
  S3FerryError,
  type S3FerryOptions,
  scanLocalFiles,
  summarize,
  type Tag,
  toS3Path,
} from '@shared';
import {
  assignFolders,
  type BucketEntry,
  type DisabledFolder,
  isKeptForOthers,
  isUnder,
  type ResolvedBucket,
} from './bucket-folders';

export interface S3FerryCoreOptions {
  provider: AwsProviderExtended;
  rawConfig: RawS3FerryConfig | RawBucketConfig[] | undefined;
  servicePath: string;
  log: Plugin.Logging['log'];
  progress: Plugin.Logging['progress'];
  /**
   * Serverless changes this object after it creates the plugins: it turns `-b`
   * into `bucket`. So it is only read when a command runs.
   */
  cliOptions?: Pick<S3FerryOptions, 'bucket' | 'stage'>;
  offline?: boolean;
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

type Failures = Map<ResolvedBucket, Error>;

/** State shared by the steps of a full sync */
interface FullSync {
  buckets: ResolvedBucket[];
  /** Entries that failed. The next steps skip them */
  failures: Failures;
}

export class S3FerryCore {
  private readonly provider: AwsProviderExtended;
  private readonly rawConfig: RawS3FerryConfig | RawBucketConfig[] | undefined;
  private readonly servicePath: string;
  private readonly log: Plugin.Logging['log'];
  private readonly progress: Plugin.Logging['progress'];
  private readonly cliOptions: Pick<S3FerryOptions, 'bucket' | 'stage'>;
  private offline: boolean;
  // By expectedBucketOwner
  private readonly s3Clients = new Map<string | undefined, S3Client>();
  private hasWarnedEndpoint = false;
  private readonly bucketUpdates = new Map<string, Promise<void>>();

  constructor(options: S3FerryCoreOptions) {
    this.provider = options.provider;
    this.rawConfig = options.rawConfig;
    this.servicePath = options.servicePath;
    this.log = options.log;
    this.progress = options.progress;
    this.cliOptions = options.cliOptions ?? {};
    this.offline = options.offline ?? false;
  }

  setOffline(): void {
    this.offline = true;
    this.s3Clients.clear();
  }

  async performFullSync(invokedAsCommand?: boolean): Promise<void> {
    if (this.skipsOffline()) return;

    const resolvedBuckets = await this.resolveBuckets();
    if (!resolvedBuckets) {
      this.log.error(
        'serverless-s3-ferry requires at least one configuration entry in custom.s3Ferry',
      );
      return;
    }

    const run: FullSync = {
      buckets: resolvedBuckets,
      failures: new Map(),
    };
    await this.sync(invokedAsCommand, run);
    await this.syncBucketTags(invokedAsCommand, run);
    throwFailures(run.failures);
  }

  async sync(invokedAsCommand?: boolean, run?: FullSync): Promise<void> {
    const localFilesCache: LocalFilesCache = new Map();

    return this.forEachBucket({
      prepare: (buckets, allBuckets) =>
        this.prepareLocalFiles(buckets, allBuckets, localFilesCache),
      taskMessage: 'Syncing directories to S3 buckets',
      run,
      invokedAsCommand,
      successMessage: 'Synced files to S3 buckets',
      process: async (resolved) => {
        const { config, bucketName } = resolved;
        const localDir = this.getLocalDir(config);

        const bucketProgress = this.progress.create({
          message: `${localDir}: sync with bucket ${bucketName} (0%)`,
        });

        try {
          // prepareLocalFiles has set it for every entry
          const { files, canDelete, isExcluded } = localFilesCache.get(config)!;

          // Apply lifecycle rule before upload so incomplete multipart uploads
          // are cleaned up even if the upload fails partway through
          if (config.abortIncompleteMultipartUploadDays) {
            const daysAfterInitiation =
              config.abortIncompleteMultipartUploadDays;
            await this.updateBucket(bucketName, () =>
              ensureAbortIncompleteMultipartUploadRule({
                s3Client: this.getS3Client(config),
                bucket: bucketName,
                prefix: config.bucketPrefix,
                daysAfterInitiation,
              }),
            );
          }

          await uploadDirectory({
            s3Client: this.getS3Client(config),
            localDir,
            bucket: bucketName,
            prefix: config.bucketPrefix,
            acl: config.acl,
            deleteRemoved: config.deleteRemoved && canDelete,
            isExcluded,
            isForeign: (relativePath) =>
              isUnder(
                resolved.foreignPrefixes,
                relativePath,
                config.bucketPrefix,
              ),
            isKept: (relativePath) => isKeptForOthers(resolved, relativePath),
            defaultContentType: config.defaultContentType,
            params: config.params,
            maxConcurrency: DEFAULT_MAX_CONCURRENCY,
            multipartThreshold: config.multipartThreshold,
            partSize: config.partSize,
            queueSize: config.queueSize,
            progress: bucketProgress,
            stage: this.getStage(),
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
    const checkedBuckets = new Set<string>();

    return this.forEachBucket({
      taskMessage: 'Removing objects from S3 buckets',
      nullLog: (msg) => this.log.notice(msg),
      nullMessage:
        'No configuration found for serverless-s3-ferry, skipping removal...',
      successMessage: 'Removed objects from S3 buckets',
      process: async (resolved) => {
        const { config, bucketName, disabledPrefixes } = resolved;
        const keptPrefixes = config.deleteRemoved
          ? disabledPrefixes
          : [config.bucketPrefix];
        for (const prefix of keptPrefixes) {
          this.log.warning(
            `Kept the files in ${bucketName}/${prefix}, because its entry is disabled or has deleteRemoved: false. CloudFormation can't remove a bucket that has files`,
          );
        }
        if (!config.deleteRemoved) return;

        const bucketProgress = this.progress.create({
          message: `${bucketName}: removing files with prefix ${config.bucketPrefix} (0%)`,
        });

        try {
          await deleteDirectory({
            s3Client: this.getS3Client(config),
            bucket: bucketName,
            prefix: config.bucketPrefix,
            progress: bucketProgress,
            isKept: (relativePath) => isKeptForOthers(resolved, relativePath),
          });

          if (checkedBuckets.has(bucketName)) return;
          checkedBuckets.add(bucketName);
          if (
            await keepsOldVersions({
              s3Client: this.getS3Client(config),
              bucket: bucketName,
            })
          ) {
            this.log.warning(
              `${bucketName} has versioning, so old versions of the files are still in it. CloudFormation can't remove the bucket until they are deleted`,
            );
          }
        } finally {
          bucketProgress.remove();
        }
      },
    });
  }

  /** For the metadata command. sync() already updates the metadata */
  async syncMetadata(invokedAsCommand?: boolean): Promise<void> {
    return this.forEachBucket({
      taskMessage: 'Syncing bucket metadata',
      invokedAsCommand,
      successMessage: 'Synced bucket metadata',
      process: async (resolved) => {
        const { config, bucketName } = resolved;
        const localDir = this.getLocalDir(config);
        // Nothing is deleted here, so an incomplete list is only logged
        const { files } = this.listLocalFiles({
          ...resolved,
          config: { ...config, deleteRemoved: false },
        });

        const bucketProgress = this.progress.create({
          message: `${localDir}: sync bucket metadata to ${bucketName} (0%)`,
        });

        try {
          await syncDirectoryMetadata({
            s3Client: this.getS3Client(config),
            localDir,
            bucket: bucketName,
            prefix: config.bucketPrefix,
            acl: config.acl,
            defaultContentType: config.defaultContentType,
            params: config.params,
            stage: this.getStage(),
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
    run?: FullSync,
  ): Promise<void> {
    return this.forEachBucket({
      taskMessage: 'Updating bucket tags',
      run,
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
          await this.updateBucket(bucketName, () =>
            updateBucketTags({
              s3Client: this.getS3Client(config),
              bucket: bucketName,
              tagsToUpdate,
            }),
          );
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
    allBuckets: ResolvedBucket[],
    cache: LocalFilesCache,
  ): Promise<void> {
    // Also with --bucket, because one build can fill several directories
    this.rejectConflictingBuilds(allBuckets);
    for (const { config } of allBuckets) {
      if (config.preCommand) this.runPreCommand(config, config.preCommand);
    }

    for (const resolved of buckets) {
      cache.set(resolved.config, this.listLocalFiles(resolved));
    }
    await Promise.all(
      buckets.map((resolved) => this.rejectEmptyBuild(resolved, cache)),
    );
  }

  private listLocalFiles(resolved: ResolvedBucket): PreparedFiles {
    const { config, bucketName, foreignPrefixes } = resolved;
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

    const foreignFiles: string[] = [];
    const ownFiles = files.filter((file) => {
      const relativePath = toS3Path(path.relative(localDir, file));
      const isForeign = isUnder(
        foreignPrefixes,
        relativePath,
        config.bucketPrefix,
      );
      if (isForeign) foreignFiles.push(relativePath);
      return !isForeign;
    });
    if (foreignFiles.length > 0) {
      this.log.warning(
        `Not uploaded from ${localDir}, because these folders in ${bucketName} belong to another entry: ${summarize(foreignFiles)}`,
      );
    }

    return {
      files: ownFiles,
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
    resolved: ResolvedBucket,
    cache: LocalFilesCache,
  ): Promise<void> {
    const { config, bucketName } = resolved;
    const prepared = cache.get(config);
    if (!prepared || prepared.files.length > 0) return;
    if (!prepared.canDelete || !config.deleteRemoved) return;

    const remoteObjects = await listAllObjects({
      s3Client: this.getS3Client(config),
      bucket: bucketName,
      prefix: config.bucketPrefix,
    });
    const resolver = createObjectOptionsResolver({
      params: config.params,
      stage: this.getStage(),
    });
    const hasFilesToLose = remoteObjects.some(({ Key }) => {
      const relativePath = Key.slice(config.bucketPrefix.length);
      // The S3 console creates an object for the folder itself
      return (
        relativePath !== '' &&
        !prepared.isExcluded(relativePath) &&
        !isKeptForOthers(resolved, relativePath) &&
        // Null when the file belongs to another stage
        resolver.resolve(relativePath) !== null
      );
    });
    if (!hasFilesToLose) return;

    this.reportIncompleteList(
      config,
      `localDir '${this.getLocalDir(config)}' has no files to upload, and syncing it would delete every file in ${bucketName}/${config.bucketPrefix}`,
    );
    cache.set(config, { ...prepared, canDelete: false });
  }

  private async forEachBucket(options: {
    prepare?: (
      buckets: ResolvedBucket[],
      allBuckets: ResolvedBucket[],
    ) => Promise<void>;
    taskMessage: string;
    nullMessage?: string;
    nullLog?: (message: string) => void;
    run?: FullSync;
    process: (resolved: ResolvedBucket) => Promise<void>;
    invokedAsCommand?: boolean;
    successMessage: string;
  }): Promise<void> {
    const {
      prepare,
      taskMessage,
      nullMessage = 'serverless-s3-ferry requires at least one configuration entry in custom.s3Ferry',
      nullLog = (msg: string) => this.log.error(msg),
      run,
      process,
      invokedAsCommand,
      successMessage,
    } = options;

    const bucket = this.getSelectedBucket(invokedAsCommand);
    if (!run && this.skipsOffline()) return;

    const resolvedBuckets = run?.buckets ?? (await this.resolveBuckets());
    if (!resolvedBuckets) {
      nullLog(nullMessage);
      return;
    }

    const filteredBuckets = bucket
      ? resolvedBuckets.filter((rb) => rb.bucketName === bucket)
      : resolvedBuckets;
    if (bucket && filteredBuckets.length === 0) {
      const names = new Set(resolvedBuckets.map((rb) => rb.bucketName));
      throw new ConfigValidationError(
        `bucket '${bucket}' is not in custom.s3Ferry. Use one of: ${[...names].join(', ')}`,
      );
    }

    const taskProgress = this.progress.create({ message: taskMessage });

    try {
      await prepare?.(filteredBuckets, resolvedBuckets);
      // Waits for every entry, so nothing keeps changing a bucket after an error
      const failures: Failures = run?.failures ?? new Map();
      await Promise.all(
        filteredBuckets
          .filter((resolved) => !failures.has(resolved))
          .map(async (resolved) => {
            try {
              await process(resolved);
            } catch (err: unknown) {
              failures.set(resolved, err as Error);
            }
          }),
      );
      if (!run) throwFailures(failures);
      if (failures.size > 0) return;

      if (invokedAsCommand) {
        this.log.success(successMessage);
      } else {
        this.log.verbose(successMessage);
      }
    } finally {
      taskProgress.remove();
    }
  }

  private getSelectedBucket(invokedAsCommand?: boolean): string | undefined {
    const { bucket } = this.cliOptions;
    // Usually an unset variable. Without the filter, every bucket would change.
    // Not checked in deploy and remove, which have a --bucket of Serverless
    if (invokedAsCommand && bucket !== undefined && !bucket) {
      throw new ConfigValidationError(
        '--bucket is empty. Give it the name of a bucket, or omit it to use every bucket',
      );
    }
    return bucket;
  }

  // Other values count as offline, because a mistake there changes nothing
  private isOffline(): boolean {
    return this.offline || !/^(false|0)?$/i.test(env[IS_OFFLINE_ENV] ?? '');
  }

  // Tags and lifecycle rules are read, changed and written as a whole, so two
  // entries at the same time would undo each other
  private updateBucket(
    bucketName: string,
    update: () => Promise<void>,
  ): Promise<void> {
    const previous = this.bucketUpdates.get(bucketName) ?? Promise.resolve();
    const current = previous.then(update, update);
    this.bucketUpdates.set(bucketName, current);
    return current;
  }

  // Also knows the stage of serverless.yml, and the default one
  private getStage(): string {
    return this.cliOptions.stage ?? this.provider.getStage();
  }

  // Without a local server, the sync would change the real bucket
  private skipsOffline(): boolean {
    if (!this.isOffline() || getEndpoint(this.rawConfig)) return false;
    this.log.warning(
      'serverless-s3-ferry does nothing when offline, because custom.s3Ferry.endpoint is not set. Set it to the URL of your local S3 server',
    );
    return true;
  }

  private getS3Client(config: BucketSyncConfig): S3Client {
    const offline = this.isOffline();
    // A local server uses a made-up account
    const expectedBucketOwner = offline
      ? undefined
      : config.expectedBucketOwner;
    const existing = this.s3Clients.get(expectedBucketOwner);
    if (existing) return existing;

    const endpoint = getEndpoint(this.rawConfig);
    if (endpoint && !offline && !this.hasWarnedEndpoint) {
      this.hasWarnedEndpoint = true;
      this.log.warning(
        'custom.s3Ferry.endpoint is ignored, because it is only used offline. Syncing with Amazon S3',
      );
    }

    const client = createS3Client({
      provider: this.provider,
      endpoint,
      offline,
      expectedBucketOwner,
    });
    this.s3Clients.set(expectedBucketOwner, client);
    return client;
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

    const entries = await Promise.all(
      rawBuckets
        .filter(isBucketEnabled)
        .map(parseBucketConfig)
        .map(async (config) => ({
          config,
          bucketName: await this.getBucketName(config),
        })),
    );
    return assignFolders(
      entries,
      await this.findDisabledFolders(rawBuckets, entries),
    );
  }

  // The other entries must not delete these folders
  private async findDisabledFolders(
    rawBuckets: RawBucketConfig[],
    entries: BucketEntry[],
  ): Promise<DisabledFolder[]> {
    if (!entries.some(({ config }) => config.deleteRemoved)) return [];

    const disabled = rawBuckets.filter((raw) => !isBucketEnabled(raw));
    const folders = await Promise.all(
      disabled.map(async (raw) => {
        const { prefix, problem } = readDisabledPrefix(raw);
        // Only a folder inside another entry can be deleted by it
        if (prefix === '') return [];

        try {
          const bucketName = await this.findDisabledBucket(raw, entries);
          if (problem) {
            this.log.warning(
              `No files will be deleted in ${bucketName ?? 'any bucket'}, because the folder of a disabled entry is not known: ${problem}`,
            );
          }
          return [{ bucketName, prefix }];
        } catch (err: unknown) {
          // Usually an entry that was never deployed. Keeping its folder would
          // stop `sls remove` from emptying the bucket
          if (err instanceof MissingStackOutputError) {
            this.log.notice(
              `The bucketNameKey '${raw.bucketNameKey}' of a disabled entry is not in the stack, so ${prefix ?? 'its folder'} is not protected from other entries`,
            );
            return [];
          }

          this.log.warning(
            `Kept ${prefix ?? 'all files'} in every bucket, because the bucket of a disabled entry is not known: ${(err as Error).message}`,
          );
          return [{ bucketName: undefined, prefix }];
        }
      }),
    );
    return folders.flat();
  }

  /** Undefined when offline, because the key can't be looked up */
  private async findDisabledBucket(
    raw: RawBucketConfig,
    entries: BucketEntry[],
  ): Promise<string | undefined> {
    if (raw.bucketName) {
      if (typeof raw.bucketName === 'string') return raw.bucketName;
      throw new ConfigValidationError('its bucketName is not text');
    }
    if (!raw.bucketNameKey) {
      throw new ConfigValidationError('it has no bucketName or bucketNameKey');
    }

    // An entry with both options uses bucketName, which can be another bucket
    const sameKey = entries.find(
      ({ config }) =>
        !config.bucketName && config.bucketNameKey === raw.bucketNameKey,
    );
    if (sameKey) return sameKey.bucketName;
    if (this.isOffline()) return undefined;

    return resolveStackOutput({
      provider: this.provider,
      outputKey: raw.bucketNameKey,
    });
  }
}

function readDisabledPrefix(raw: RawBucketConfig): {
  prefix?: string;
  problem?: string;
} {
  try {
    return { prefix: parsePrefix(raw.bucketPrefix) };
  } catch (err: unknown) {
    return { problem: (err as Error).message };
  }
}

function throwFailures(failures: Failures): void {
  const [first] = failures.values();
  if (!first) return;
  if (failures.size === 1) throw first;

  const lines = [...failures].map(
    ([{ bucketName, config }, error]) =>
      `- ${bucketName}/${config.bucketPrefix}: ${error.message}`,
  );
  throw new S3FerryError(
    [`${failures.size} entries failed:`, ...lines.sort()].join('\n'),
  );
}
