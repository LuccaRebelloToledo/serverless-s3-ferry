import { S3FerryCore } from '@core/s3-ferry-core';
import {
  type AwsProviderExtended,
  getCustomHooks,
  getNoSync,
  PLUGIN_KEY,
  type Plugin,
  PROVIDER_NAME,
  type RawBucketConfig,
  type RawS3FerryConfig,
  type S3FerryOptions,
  type Serverless,
  TRUE_STRING,
} from '@shared';

const COMMAND_NAME = 's3ferry';

// Not typed in @types/serverless. Set after the plugins are created
type WithProcessedInput = Serverless & {
  processedInput?: { commands: string[] };
};

class ServerlessS3Ferry implements Plugin {
  private readonly core: S3FerryCore;

  public commands: Plugin.Commands;
  public hooks: Plugin.Hooks;

  constructor(
    serverless: Serverless,
    options: S3FerryOptions,
    logging: Plugin.Logging,
  ) {
    const rawConfig = serverless.service.custom?.[PLUGIN_KEY] as
      | RawS3FerryConfig
      | RawBucketConfig[]
      | undefined;
    const servicePath = serverless.service.serverless.config.servicePath;
    const offline = String(options.offline).toUpperCase() === TRUE_STRING;

    const getCommandName = () =>
      (serverless as WithProcessedInput).processedInput?.commands[0];

    this.core = new S3FerryCore({
      provider: serverless.getProvider(PROVIDER_NAME) as AwsProviderExtended,
      rawConfig,
      servicePath,
      log: logging.log,
      progress: logging.progress,
      cliOptions: {
        get stage() {
          return options.stage;
        },
        // Serverless v4 has its own --bucket for deploy and remove
        get bucket() {
          const command = getCommandName() ?? COMMAND_NAME;
          return command === COMMAND_NAME ? options.bucket : undefined;
        },
      },
      offline,
    });

    // Serverless refuses options that the command itself does not declare
    const bucketOption = {
      bucket: {
        usage: 'Only the entries of this bucket (e.g. "-b my-bucket")',
        shortcut: 'b',
        type: 'string',
      },
    } satisfies Plugin.Commands[string]['options'];

    this.commands = {
      s3ferry: {
        usage: 'Sync files and bucket tags',
        lifecycleEvents: ['sync'],
        options: bucketOption,
        commands: {
          sync: {
            usage: 'Sync files, without the bucket tags',
            lifecycleEvents: ['sync'],
            options: bucketOption,
          },
          metadata: {
            usage: 'Update the options of files that are in the bucket',
            lifecycleEvents: ['metadata'],
            options: bucketOption,
          },
          tags: {
            usage: 'Update the bucket tags',
            lifecycleEvents: ['tags'],
            options: bucketOption,
          },
        },
      },
      deploy: {
        options: {
          nos3ferry: {
            type: 'boolean',
            usage: 'Disable sync to S3 during deploy',
          },
        },
      },
      remove: {
        options: {
          nos3ferry: {
            type: 'boolean',
            usage: 'Disable sync to S3 during remove',
          },
        },
      },
      offline: {
        options: {
          nos3ferry: {
            type: 'boolean',
            usage: 'Disable sync to S3 for serverless offline',
          },
        },
        commands: {
          start: {
            options: {
              nos3ferry: {
                type: 'boolean',
                usage:
                  'Disable sync to S3 for serverless offline start command',
              },
            },
          },
        },
      },
    };

    // Read in the hooks, so an invalid value doesn't break unrelated commands
    const isSyncDisabled = () =>
      getNoSync({ rawConfig, optionNoSync: options.nos3ferry });
    const customHooks = getCustomHooks(rawConfig);
    // Not disabled by noSync, which is used to replace the default hooks
    const runCustomHook = async () => {
      if (options.nos3ferry) return;
      // This hook can replace, or run before, the one that calls setOffline
      if (getCommandName() === 'offline') {
        this.core.setOffline();
      }
      await this.core.performFullSync();
    };
    const customHookEntries = Object.fromEntries(
      customHooks.map((hook) => [hook, runCustomHook]),
    );

    this.hooks = {
      'after:deploy:deploy': async () => {
        if (isSyncDisabled()) return;
        await this.core.performFullSync();
      },
      'after:offline:start:init': async () => {
        if (isSyncDisabled()) return;
        await this.core.performFullSync();
      },
      'after:offline:start': async () => {
        if (isSyncDisabled()) return;
        await this.core.performFullSync();
      },
      'before:offline:start': async () => {
        this.core.setOffline();
      },
      'before:offline:start:init': async () => {
        this.core.setOffline();
      },
      'before:remove:remove': async () => {
        if (isSyncDisabled()) return;
        await this.core.clear();
      },
      // `sls s3ferry`. The others are its subcommands, as in `sls s3ferry sync`
      's3ferry:sync': async () => {
        await this.core.performFullSync(true);
      },
      's3ferry:sync:sync': async () => {
        await this.core.sync(true);
      },
      's3ferry:metadata:metadata': async () => {
        await this.core.syncMetadata(true);
      },
      's3ferry:tags:tags': async () => {
        await this.core.syncBucketTags(true);
      },
      ...customHookEntries,
    };
  }

  async sync(invokedAsCommand?: boolean): Promise<void> {
    return this.core.sync(invokedAsCommand);
  }

  async clear(): Promise<void> {
    return this.core.clear();
  }

  async syncMetadata(invokedAsCommand?: boolean): Promise<void> {
    return this.core.syncMetadata(invokedAsCommand);
  }

  async syncBucketTags(invokedAsCommand?: boolean): Promise<void> {
    return this.core.syncBucketTags(invokedAsCommand);
  }
}

module.exports = ServerlessS3Ferry;
