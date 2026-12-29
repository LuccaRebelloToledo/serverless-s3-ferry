import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import {
  CloudFormationClient,
  DescribeStacksCommand,
} from '@aws-sdk/client-cloudformation';
import {
  CopyObjectCommand,
  DeleteObjectsCommand,
  GetBucketLifecycleConfigurationCommand,
  GetBucketTaggingCommand,
  GetBucketVersioningCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutBucketLifecycleConfigurationCommand,
  PutBucketTaggingCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  type AwsProviderExtended,
  ConfigValidationError,
  type Plugin,
  type RawBucketConfig,
  type RawS3FerryConfig,
  S3FerryError,
  type Tag,
} from '@shared';
import {
  mockAwsIam,
  mockProgress,
  mockProvider,
  TEST_BUCKET,
  TEST_ENDPOINT,
} from '@shared/testing';
import { mockClient } from 'aws-sdk-client-mock';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

vi.mock('@core/aws/iam', () => mockAwsIam());

import { S3FerryCore } from './s3-ferry-core';

function mockLogging() {
  return {
    log: {
      error: vi.fn(),
      notice: vi.fn(),
      verbose: vi.fn(),
      success: vi.fn(),
      warning: vi.fn(),
    },
    progress: {
      create: vi.fn(() => mockProgress()),
    },
  } as unknown as Plugin.Logging;
}

// The configuration for a local S3 server
const local = (buckets: RawBucketConfig[]): RawS3FerryConfig => ({
  endpoint: TEST_ENDPOINT,
  buckets,
});

describe('S3FerryCore', () => {
  const s3Mock = mockClient(S3Client);
  let tmpDir: string;

  beforeEach(() => {
    s3Mock.reset();
    s3Mock.on(GetBucketLifecycleConfigurationCommand).resolves({ Rules: [] });
    s3Mock.on(PutBucketLifecycleConfigurationCommand).resolves({});
    s3Mock.on(HeadObjectCommand).resolves({});
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's3ferry-core-test-'));
  });

  afterEach(() => {
    s3Mock.restore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('defaults offline to false when not provided', () => {
    const logging = mockLogging();
    const core = new S3FerryCore({
      provider: mockProvider() as unknown as AwsProviderExtended,
      rawConfig: [] as RawBucketConfig[],
      servicePath: '/tmp',
      log: logging.log,
      progress: logging.progress,
    });

    // offline defaults to false — isOffline() should return false
    expect((core as unknown as { isOffline: () => boolean }).isOffline()).toBe(
      false,
    );
  });

  it('performFullSync applies params in the upload, without a second pass', async () => {
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'content');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});
    s3Mock.on(GetBucketTaggingCommand).resolves({ TagSet: [] });

    const logging = mockLogging();
    const core = new S3FerryCore({
      provider: mockProvider() as unknown as AwsProviderExtended,
      rawConfig: [
        {
          bucketName: TEST_BUCKET,
          localDir: '.',
          deleteRemoved: false,
          params: [{ '**/*.txt': { CacheControl: 'max-age=60' } }],
        },
      ] as RawBucketConfig[],
      servicePath: tmpDir,
      log: logging.log,
      progress: logging.progress,
    });

    await core.performFullSync();

    expect(logging.log.verbose).toHaveBeenCalledWith(
      'Synced files to S3 buckets',
    );
    expect(s3Mock.commandCalls(ListObjectsV2Command)).toHaveLength(1);
    expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(0);
    expect(
      s3Mock.commandCalls(PutObjectCommand)[0]?.args[0].input.CacheControl,
    ).toBe('max-age=60');
  });

  it('uses the stage of Serverless when --stage is not given', async () => {
    fs.writeFileSync(path.join(tmpDir, 'dev.txt'), 'content');
    fs.writeFileSync(path.join(tmpDir, 'prod.txt'), 'content');
    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    const { log, progress } = mockLogging();
    const upload = async (stage?: string) => {
      s3Mock.resetHistory();
      await new S3FerryCore({
        provider: mockProvider() as unknown as AwsProviderExtended,
        rawConfig: [
          {
            bucketName: TEST_BUCKET,
            localDir: '.',
            params: [
              { 'dev.txt': { OnlyForStage: 'dev' } },
              { 'prod.txt': { OnlyForStage: 'prod' } },
            ],
          },
        ],
        servicePath: tmpDir,
        log,
        progress,
        cliOptions: { stage },
      }).sync();
      return s3Mock
        .commandCalls(PutObjectCommand)
        .map((call) => call.args[0].input.Key);
    };

    expect(await upload()).toEqual(['dev.txt']);
    expect(await upload('prod')).toEqual(['prod.txt']);
  });

  it('performFullSync logs error and returns when no bucket configs exist', async () => {
    const logging = mockLogging();
    const core = new S3FerryCore({
      provider: mockProvider() as unknown as AwsProviderExtended,
      rawConfig: {} as unknown as RawBucketConfig[],
      servicePath: '/tmp',
      log: logging.log,
      progress: logging.progress,
    });

    await core.performFullSync();

    expect(logging.log.error).toHaveBeenCalledWith(
      'serverless-s3-ferry requires at least one configuration entry in custom.s3Ferry',
    );
  });

  describe('local files used for deletion', () => {
    function createCore(
      rawConfig: RawBucketConfig[] | RawS3FerryConfig,
      logging = mockLogging(),
    ) {
      return new S3FerryCore({
        provider: mockProvider() as unknown as AwsProviderExtended,
        rawConfig,
        servicePath: tmpDir,
        log: logging.log,
        progress: logging.progress,
      });
    }

    const uploadedKeys = (bucket = TEST_BUCKET) =>
      s3Mock
        .commandCalls(PutObjectCommand)
        .map((call) => call.args[0].input)
        .filter((input) => input.Bucket === bucket)
        .map((input) => input.Key);

    const deletedKeys = () =>
      s3Mock
        .commandCalls(DeleteObjectsCommand)
        .flatMap((call) => call.args[0].input.Delete?.Objects ?? [])
        .map((object) => object.Key);

    beforeEach(() => {
      s3Mock.on(ListObjectsV2Command).resolves({
        Contents: [
          { Key: 'index.html', ETag: '"old"' },
          { Key: 'removed.js', ETag: '"old"' },
        ],
      });
      s3Mock.on(PutObjectCommand).resolves({});
      s3Mock.on(DeleteObjectsCommand).resolves({});
    });

    it('lists local files after preCommand creates them', async () => {
      const core = createCore([
        {
          bucketName: TEST_BUCKET,
          localDir: 'dist',
          preCommand: `mkdir "${tmpDir}/dist" && echo new > "${tmpDir}/dist/index.html"`,
        },
      ]);

      await core.sync();

      expect(uploadedKeys()).toEqual(['index.html']);
      expect(deletedKeys()).toEqual(['removed.js']);
    });

    it('runs every preCommand before listing the files of any entry', async () => {
      fs.mkdirSync(path.join(tmpDir, 'dist'));
      fs.writeFileSync(path.join(tmpDir, 'dist', 'index.html'), 'content');
      const core = createCore([
        {
          bucketName: 'first-bucket',
          localDir: 'dist',
          params: [{ '*.js': { CacheControl: 'no-cache' } }],
        },
        {
          bucketName: TEST_BUCKET,
          localDir: 'dist',
          preCommand: `echo new > "${tmpDir}/dist/removed.js"`,
        },
      ]);

      await core.performFullSync();

      const allFiles = ['index.html', 'removed.js'];
      expect(uploadedKeys('first-bucket').sort()).toEqual(allFiles);
      expect(uploadedKeys().sort()).toEqual(allFiles);
      expect(deletedKeys()).toEqual([]);
    });

    it.each([
      ['does not exist', () => {}],
      ['is a file', (dir: string) => fs.writeFileSync(dir, 'content')],
      ['cannot be traversed', (dir: string) => fs.mkdirSync(dir, 0o444)],
    ])(
      'rejects before calling S3 for any bucket when a localDir %s',
      async (_, setup) => {
        fs.mkdirSync(path.join(tmpDir, 'dist'));
        setup(path.join(tmpDir, 'broken'));
        const core = createCore([
          { bucketName: 'first-bucket', localDir: 'dist' },
          { bucketName: TEST_BUCKET, localDir: 'broken' },
        ]);

        await expect(core.sync()).rejects.toThrow(ConfigValidationError);

        expect(s3Mock.calls()).toHaveLength(0);
      },
    );

    it('neither rejects nor deletes for a missing localDir when offline', async () => {
      const core = createCore(
        local([{ bucketName: TEST_BUCKET, localDir: 'not-built' }]),
      );
      core.setOffline();

      await expect(core.performFullSync()).resolves.toBeUndefined();

      expect(deletedKeys()).toEqual([]);
    });

    it('does not reject a missing localDir when deleteRemoved is false', async () => {
      const core = createCore([
        { bucketName: TEST_BUCKET, localDir: 'optional', deleteRemoved: false },
      ]);

      await expect(core.sync()).resolves.toBeUndefined();

      expect(deletedKeys()).toEqual([]);
    });

    it.each([
      'performFullSync',
      'sync',
      'syncMetadata',
      'syncBucketTags',
      'clear',
    ] as const)(
      '%s does nothing when offline without an endpoint',
      async (method) => {
        const logging = mockLogging();
        const marker = path.join(tmpDir, 'built');
        const core = createCore(
          [
            {
              bucketName: TEST_BUCKET,
              localDir: '.',
              preCommand: `touch "${marker}"`,
              bucketTags: { env: 'dev' },
            },
          ],
          logging,
        );
        core.setOffline();

        await core[method]();

        expect(s3Mock.calls()).toHaveLength(0);
        expect(fs.existsSync(marker)).toBe(false);
        expect(logging.log.warning).toHaveBeenCalledTimes(1);
        expect(logging.log.warning).toHaveBeenCalledWith(
          expect.stringMatching(/offline.*endpoint/),
        );
      },
    );

    it('warns once that endpoint is ignored outside offline', async () => {
      const logging = mockLogging();
      fs.writeFileSync(path.join(tmpDir, 'index.html'), 'content');
      const core = createCore(
        local([
          { bucketName: TEST_BUCKET, localDir: '.', bucketTags: { a: 'b' } },
          {
            bucketName: 'other',
            localDir: '.',
            expectedBucketOwner: '111122223333',
          },
        ]),
        logging,
      );

      await core.performFullSync();

      expect(uploadedKeys()).toEqual(['index.html']);
      expect(logging.log.warning).toHaveBeenCalledTimes(1);
      expect(logging.log.warning).toHaveBeenCalledWith(
        expect.stringMatching(/endpoint.*ignored/),
      );
    });

    it('adds the lifecycle rule only when it is configured', async () => {
      const entry = { bucketName: TEST_BUCKET, localDir: '.' };
      fs.writeFileSync(path.join(tmpDir, 'index.html'), 'content');

      await createCore([entry]).sync();
      expect(
        s3Mock.commandCalls(GetBucketLifecycleConfigurationCommand),
      ).toHaveLength(0);

      await createCore([
        { ...entry, abortIncompleteMultipartUploadDays: 3 },
      ]).sync();
      const [call] = s3Mock.commandCalls(
        PutBucketLifecycleConfigurationCommand,
      );
      expect(
        call?.args[0].input.LifecycleConfiguration?.Rules?.[0]
          ?.AbortIncompleteMultipartUpload?.DaysAfterInitiation,
      ).toBe(3);
    });

    // The local server uses a made-up account
    it('does not check the owner offline', async () => {
      fs.writeFileSync(path.join(tmpDir, 'index.html'), 'content');
      const entry = { bucketName: TEST_BUCKET, localDir: '.' };
      const core = createCore(
        local([
          entry,
          {
            ...entry,
            bucketName: 'second',
            expectedBucketOwner: '111122223333',
          },
        ]),
      );
      core.setOffline();

      await core.sync();

      const clients = s3Mock
        .commandCalls(PutObjectCommand)
        .map((call) => call.thisValue);
      expect(clients).toHaveLength(2);
      expect(clients[0]).toBe(clients[1]);
    });

    it('uses one client per expectedBucketOwner', async () => {
      fs.writeFileSync(path.join(tmpDir, 'index.html'), 'content');
      const entry = { bucketName: TEST_BUCKET, localDir: '.' };
      const owner = { expectedBucketOwner: '111122223333' };

      await createCore([
        entry,
        { ...entry, bucketName: 'second', ...owner },
        { ...entry, bucketName: 'third', ...owner },
      ]).sync();

      const clients = Object.fromEntries(
        s3Mock
          .commandCalls(PutObjectCommand)
          .map((call) => [call.args[0].input.Bucket, call.thisValue]),
      );
      expect(clients['second']).toBe(clients['third']);
      expect(clients['second']).not.toBe(clients[TEST_BUCKET]);
    });

    it('leaves bucket lifecycle rules alone when the abort rule is disabled', async () => {
      fs.writeFileSync(path.join(tmpDir, 'index.html'), 'content');
      const core = createCore([
        {
          bucketName: TEST_BUCKET,
          localDir: '.',
          abortIncompleteMultipartUploadDays: false,
        },
      ]);

      await core.sync();

      expect(uploadedKeys()).toEqual(['index.html']);
      expect(
        s3Mock.commandCalls(PutBucketLifecycleConfigurationCommand),
      ).toHaveLength(0);
    });

    // A build can fill several folders. Without it, old files are uploaded and
    // new ones deleted
    it('runs every build with --bucket, but changes only that bucket', async () => {
      const build = (file: string) =>
        `mkdir -p "$(dirname "${tmpDir}/${file}")" && echo new > "${tmpDir}/${file}"`;
      const logging = mockLogging();
      const core = new S3FerryCore({
        provider: mockProvider() as unknown as AwsProviderExtended,
        rawConfig: [
          { bucketName: 'a', localDir: 'dist', preCommand: build('dist/a.js') },
          {
            bucketName: 'b',
            localDir: 'dist/sub',
            deleteRemoved: false,
          },
          { bucketName: 'c', localDir: 'c', preCommand: build('c/c.js') },
          { bucketName: TEST_BUCKET, localDir: 'dist' },
        ],
        servicePath: tmpDir,
        log: logging.log,
        progress: logging.progress,
        cliOptions: { bucket: TEST_BUCKET },
      });

      await core.sync();

      const puts = s3Mock
        .commandCalls(PutObjectCommand)
        .map((call) => call.args[0].input);
      expect(puts.map(({ Bucket, Key }) => `${Bucket}/${Key}`)).toEqual([
        `${TEST_BUCKET}/a.js`,
      ]);
      expect(fs.existsSync(path.join(tmpDir, 'c', 'c.js'))).toBe(true);
    });

    it('calls S3 for no bucket when a later preCommand fails', async () => {
      const core = createCore([
        {
          bucketName: 'first-bucket',
          localDir: 'first',
          preCommand: `mkdir "${tmpDir}/first"`,
        },
        {
          bucketName: TEST_BUCKET,
          localDir: 'second',
          preCommand: 'TOKEN=secret && exit 3',
        },
      ]);

      const error = await core.sync().catch((err: unknown) => err);

      expect(error).toBeInstanceOf(S3FerryError);
      expect(String(error)).toContain(
        "preCommand for localDir 'second' failed with exit code 3",
      );
      // The command can contain secrets and errors end up in CI logs
      expect(inspect(error)).not.toContain('secret');
      expect(s3Mock.calls()).toHaveLength(0);
    });

    it('stops a preCommand that exceeds preCommandTimeout', async () => {
      const core = createCore([
        {
          bucketName: TEST_BUCKET,
          localDir: 'dist',
          preCommand: 'exec sleep 5',
          preCommandTimeout: 1,
        },
      ]);

      await expect(core.sync()).rejects.toThrow(
        "preCommand for localDir 'dist' exceeded preCommandTimeout (1 seconds)",
      );
    });

    it('reports the signal that stopped a preCommand', async () => {
      const core = createCore([
        {
          bucketName: TEST_BUCKET,
          localDir: 'dist',
          preCommand: 'kill -TERM $$',
        },
      ]);

      await expect(core.sync()).rejects.toThrow('failed with SIGTERM');
    });

    it('runs preCommand in the service directory', async () => {
      const core = createCore([
        {
          bucketName: TEST_BUCKET,
          localDir: 'dist',
          preCommand: 'mkdir dist && echo new > dist/index.html',
        },
      ]);

      await core.sync();

      expect(uploadedKeys()).toEqual(['index.html']);
    });

    it.each([
      ['the same localDir', 'dist', './dist/'],
      ['a localDir inside another', 'dist', 'dist/admin'],
      ['a localDir around another', 'dist/admin', 'dist'],
    ])(
      'rejects before running anything when different preCommands build %s',
      async (_, first, second) => {
        const core = createCore([
          {
            bucketName: 'first-bucket',
            localDir: first,
            preCommand: 'touch first-ran',
          },
          {
            bucketName: TEST_BUCKET,
            localDir: second,
            preCommand: 'touch second-ran',
          },
        ]);

        await expect(core.sync()).rejects.toThrow(
          `different preCommands build '${first}' and '${second}'`,
        );

        expect(fs.readdirSync(tmpDir)).toEqual([]);
        expect(s3Mock.calls()).toHaveLength(0);
      },
    );

    it('accepts different preCommands for directories with a common name start', async () => {
      const core = createCore([
        {
          bucketName: 'first-bucket',
          localDir: 'dist',
          preCommand: 'mkdir dist && echo a > dist/a.js',
        },
        {
          bucketName: TEST_BUCKET,
          localDir: 'dist-admin',
          preCommand: 'mkdir dist-admin && echo b > dist-admin/b.js',
        },
      ]);

      await core.sync();

      expect(uploadedKeys('first-bucket')).toEqual(['a.js']);
      expect(uploadedKeys()).toEqual(['b.js']);
    });

    it('still deletes removed files when entries share the same preCommand', async () => {
      const preCommand = `mkdir -p "${tmpDir}/dist" && echo new > "${tmpDir}/dist/index.html"`;
      const core = createCore([
        { bucketName: 'first-bucket', localDir: 'dist', preCommand },
        { bucketName: TEST_BUCKET, localDir: 'dist', preCommand },
      ]);

      await core.sync();

      expect(deletedKeys()).toEqual(['removed.js', 'removed.js']);
    });

    it('neither runs nor resolves a disabled entry', async () => {
      const getStackName = vi.fn(() => 'stack');
      const logging = mockLogging();
      const core = new S3FerryCore({
        provider: mockProvider({
          naming: { getStackName },
        }) as unknown as AwsProviderExtended,
        rawConfig: [
          {
            bucketNameKey: 'NotDeployed',
            localDir: 'dist',
            enabled: 'false' as unknown as boolean,
            preCommand: 'touch ran',
            bucketTags: { env: 'dev' },
          },
        ],
        servicePath: tmpDir,
        log: logging.log,
        progress: logging.progress,
      });

      await core.performFullSync();
      await core.clear();

      expect(getStackName).not.toHaveBeenCalled();
      expect(fs.readdirSync(tmpDir)).toEqual([]);
      expect(s3Mock.calls()).toHaveLength(0);
    });

    it('does not validate a disabled entry', async () => {
      fs.writeFileSync(path.join(tmpDir, 'index.html'), 'content');
      const core = createCore([
        {
          bucketName: 'first-bucket',
          localDir: '.',
          bucketPrefix: 'uploads//',
          enabled: false,
        },
        { bucketName: TEST_BUCKET, localDir: '.' },
      ]);

      await core.sync();

      expect(uploadedKeys('first-bucket')).toEqual([]);
      expect(uploadedKeys()).toEqual(['index.html']);
    });

    it('keeps sibling prefixes when bucketPrefix has no trailing slash', async () => {
      fs.writeFileSync(path.join(tmpDir, 'index.html'), 'content');
      const core = createCore([
        { bucketName: TEST_BUCKET, localDir: '.', bucketPrefix: 'assets' },
      ]);

      await core.sync();

      expect(uploadedKeys()).toEqual(['assets/index.html']);
      expect(
        s3Mock.commandCalls(ListObjectsV2Command)[0]?.args[0].input.Prefix,
      ).toBe('assets/');
    });

    it('calls S3 for no bucket when a file cannot be read', async () => {
      fs.mkdirSync(path.join(tmpDir, 'dist', 'private'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'dist', 'index.html'), 'content');
      fs.chmodSync(path.join(tmpDir, 'dist', 'private'), 0o000);
      const core = createCore([
        { bucketName: 'first-bucket', localDir: 'dist', exclude: ['private'] },
        { bucketName: TEST_BUCKET, localDir: 'dist' },
      ]);

      try {
        await expect(core.sync()).rejects.toThrow(
          `cannot read ${path.join(tmpDir, 'dist', 'private')}`,
        );
      } finally {
        fs.chmodSync(path.join(tmpDir, 'dist', 'private'), 0o755);
      }

      expect(s3Mock.calls()).toHaveLength(0);
    });

    it('uploads the rest when a file cannot be read and deleteRemoved is false', async () => {
      const logging = mockLogging();
      fs.writeFileSync(path.join(tmpDir, 'index.html'), 'content');
      fs.symlinkSync('missing', path.join(tmpDir, 'broken'));
      const core = createCore(
        [{ bucketName: TEST_BUCKET, localDir: '.', deleteRemoved: false }],
        logging,
      );

      await core.sync();

      expect(uploadedKeys()).toEqual(['index.html']);
      expect(logging.log.error).toHaveBeenCalledWith(
        expect.stringContaining('broken'),
      );
    });

    it('rejects an empty localDir when the bucket has files, before changing any bucket', async () => {
      fs.mkdirSync(path.join(tmpDir, 'full'));
      fs.writeFileSync(path.join(tmpDir, 'full', 'index.html'), 'content');
      fs.mkdirSync(path.join(tmpDir, 'empty'));
      fs.writeFileSync(path.join(tmpDir, 'empty', '.DS_Store'), 'junk');
      const core = createCore([
        { bucketName: 'first-bucket', localDir: 'full' },
        { bucketName: TEST_BUCKET, localDir: 'empty' },
      ]);

      await expect(core.sync()).rejects.toThrow(
        `localDir '${path.join(tmpDir, 'empty')}' has no files to upload`,
      );

      expect(uploadedKeys('first-bucket')).toEqual([]);
      expect(deletedKeys()).toEqual([]);
    });

    it('accepts an empty localDir when the bucket is empty or nothing would be deleted', async () => {
      s3Mock.on(ListObjectsV2Command, { Bucket: TEST_BUCKET }).resolves({
        Contents: [{ Key: '.env', ETag: '"old"' }],
      });
      const core = createCore([
        { bucketName: TEST_BUCKET, localDir: '.' },
        { bucketName: 'first-bucket', localDir: '.', deleteRemoved: false },
      ]);

      await expect(core.sync()).resolves.toBeUndefined();

      expect(deletedKeys()).toEqual([]);
    });

    it('deletes nothing for an empty localDir when offline', async () => {
      const core = createCore(
        local([{ bucketName: TEST_BUCKET, localDir: '.' }]),
      );
      core.setOffline();

      await expect(core.sync()).resolves.toBeUndefined();

      expect(deletedKeys()).toEqual([]);
    });

    it('keeps remote files that match exclude and warns about them', async () => {
      const logging = mockLogging();
      fs.writeFileSync(path.join(tmpDir, 'index.html'), 'content');
      s3Mock.on(ListObjectsV2Command).resolves({
        Contents: ['.env', 'app.js.map', 'old.js'].map((Key) => ({
          Key: `site/${Key}`,
          ETag: '"old"',
        })),
      });
      const core = createCore(
        [
          {
            bucketName: TEST_BUCKET,
            localDir: '.',
            bucketPrefix: 'site',
            exclude: ['*.map'],
          },
        ],
        logging,
      );

      await core.sync();

      expect(deletedKeys()).toEqual(['site/old.js']);
      expect(logging.log.warning).toHaveBeenCalledWith(
        expect.stringMatching(/site\/\.env, site\/app\.js\.map/),
      );
    });

    it('warns about excluded remote files when deleteRemoved is false', async () => {
      const logging = mockLogging();
      fs.writeFileSync(path.join(tmpDir, 'index.html'), 'content');
      s3Mock
        .on(ListObjectsV2Command)
        .resolves({ Contents: [{ Key: '.env', ETag: '"old"' }] });

      await createCore(
        [{ bucketName: TEST_BUCKET, localDir: '.', deleteRemoved: false }],
        logging,
      ).sync();

      expect(logging.log.warning).toHaveBeenCalledWith(
        expect.stringContaining('.env'),
      );
    });

    it('keeps the remote copies of files hidden by the target of their link', async () => {
      const logging = mockLogging();
      fs.mkdirSync(path.join(tmpDir, 'releases', 'v2'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'releases', 'v2', 'a.js'), 'content');
      fs.writeFileSync(path.join(tmpDir, 'index.html'), 'content');
      fs.symlinkSync('releases/v2', path.join(tmpDir, 'latest'));
      s3Mock.on(ListObjectsV2Command).resolves({
        Contents: ['latest/a.js', 'latest-old/a.js'].map((Key) => ({
          Key,
          ETag: '"old"',
        })),
      });

      await createCore(
        [{ bucketName: TEST_BUCKET, localDir: '.', exclude: ['/releases/'] }],
        logging,
      ).sync();

      expect(uploadedKeys()).toEqual(['index.html']);
      expect(deletedKeys()).toEqual(['latest-old/a.js']);
      expect(logging.log.warning).toHaveBeenCalledWith(
        expect.stringContaining('latest/a.js'),
      );
    });

    it('keeps the remote copy of a hidden link stored in another Unicode form', async () => {
      fs.writeFileSync(path.join(tmpDir, 'index.html'), 'content');
      fs.writeFileSync(path.join(tmpDir, '.env'), 'content');
      fs.symlinkSync('.env', path.join(tmpDir, 'relato\u0301rio.txt'));
      s3Mock.on(ListObjectsV2Command).resolves({
        Contents: [{ Key: 'relat\u00f3rio.txt', ETag: '"old"' }],
      });

      await createCore([{ bucketName: TEST_BUCKET, localDir: '.' }]).sync();

      expect(deletedKeys()).toEqual([]);
    });

    it('warns about files hidden by a link even when the bucket is empty', async () => {
      const logging = mockLogging();
      fs.writeFileSync(path.join(tmpDir, 'index.html'), 'content');
      fs.writeFileSync(path.join(tmpDir, '.env'), 'content');
      fs.symlinkSync('.env', path.join(tmpDir, 'config.txt'));
      s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });

      await createCore(
        [{ bucketName: TEST_BUCKET, localDir: '.' }],
        logging,
      ).sync();

      expect(logging.log.warning).toHaveBeenCalledWith(
        expect.stringMatching(/links to excluded files: config\.txt/),
      );
    });

    it('logs a rejected link and deletes nothing when offline', async () => {
      const logging = mockLogging();
      fs.writeFileSync(path.join(tmpDir, 'index.html'), 'content');
      fs.symlinkSync(os.tmpdir(), path.join(tmpDir, 'outside'));
      const core = createCore(
        local([{ bucketName: TEST_BUCKET, localDir: '.' }]),
        logging,
      );
      core.setOffline();

      await core.sync();

      expect(uploadedKeys()).toEqual(['index.html']);
      expect(deletedKeys()).toEqual([]);
      expect(logging.log.error).toHaveBeenCalledWith(
        expect.stringContaining('allowedLinkTargets'),
      );
    });

    it('updates metadata when a file cannot be read, because it deletes nothing', async () => {
      const logging = mockLogging();
      fs.writeFileSync(path.join(tmpDir, 'index.html'), 'content');
      fs.symlinkSync('missing', path.join(tmpDir, 'broken'));
      s3Mock
        .on(ListObjectsV2Command)
        .resolves({ Contents: [{ Key: 'index.html' }] });
      s3Mock.on(HeadObjectCommand).resolves({});

      await createCore(
        [
          {
            bucketName: TEST_BUCKET,
            localDir: '.',
            params: [{ '*.html': { CacheControl: 'no-cache' } }],
          },
        ],
        logging,
      ).syncMetadata();

      expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(1);
      expect(logging.log.error).toHaveBeenCalledWith(
        expect.stringContaining('broken'),
      );
    });

    it('accepts an empty localDir when the bucket only has files of another stage', async () => {
      s3Mock
        .on(ListObjectsV2Command)
        .resolves({ Contents: [{ Key: 'config.prod.json', ETag: '"old"' }] });

      await createCore([
        {
          bucketName: TEST_BUCKET,
          localDir: '.',
          params: [{ '*.prod.json': { OnlyForStage: 'prod' } }],
        },
      ]).sync();

      expect(deletedKeys()).toEqual([]);
    });

    it('accepts an empty localDir when the bucket only has the folder itself', async () => {
      s3Mock
        .on(ListObjectsV2Command)
        .resolves({ Contents: [{ Key: 'assets/', ETag: '"old"' }] });

      await expect(
        createCore([
          { bucketName: TEST_BUCKET, localDir: '.', bucketPrefix: 'assets' },
        ]).sync(),
      ).resolves.toBeUndefined();
    });

    it('applies exclude per entry when entries share a localDir', async () => {
      fs.writeFileSync(path.join(tmpDir, 'app.js'), 'content');
      fs.writeFileSync(path.join(tmpDir, 'app.js.map'), 'content');
      const params = [{ '*': { CacheControl: 'no-cache' } }];
      const core = createCore([
        { bucketName: 'first-bucket', localDir: '.', params },
        { bucketName: TEST_BUCKET, localDir: '.', params, exclude: ['*.map'] },
      ]);

      await core.performFullSync();

      expect(uploadedKeys('first-bucket').sort()).toEqual([
        'app.js',
        'app.js.map',
      ]);
      expect(uploadedKeys()).toEqual(['app.js']);
    });

    it('resolves allowedLinkTargets from the service directory', async () => {
      fs.mkdirSync(path.join(tmpDir, 'dist'));
      fs.mkdirSync(path.join(tmpDir, 'shared'));
      fs.writeFileSync(path.join(tmpDir, 'shared', 'logo.svg'), 'content');
      fs.symlinkSync('../shared', path.join(tmpDir, 'dist', 'img'));
      const entry = { bucketName: TEST_BUCKET, localDir: 'dist' };

      await expect(createCore([entry]).sync()).rejects.toThrow(
        'allowedLinkTargets',
      );
      expect(s3Mock.calls()).toHaveLength(0);

      await createCore([{ ...entry, allowedLinkTargets: ['shared'] }]).sync();
      expect(uploadedKeys()).toEqual(['img/logo.svg']);
    });

    it('ignores a disabled entry whose localDir does not exist', async () => {
      const core = createCore([
        {
          bucketName: TEST_BUCKET,
          localDir: 'not-built',
          enabled: false,
          params: [{ '*.html': { CacheControl: 'no-cache' } }],
        },
      ]);

      await expect(core.performFullSync()).resolves.toBeUndefined();

      expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(0);
      expect(deletedKeys()).toEqual([]);
    });
  });

  describe('several entries', () => {
    const DOCS = {
      bucketName: TEST_BUCKET,
      localDir: 'docs',
      bucketPrefix: 'docs',
    };
    const SITE = { bucketName: TEST_BUCKET, localDir: 'site' };

    function setup(
      rawConfig: RawBucketConfig[] | RawS3FerryConfig,
      bucket?: string,
    ) {
      const logging = mockLogging();
      const core = new S3FerryCore({
        provider: mockProvider() as unknown as AwsProviderExtended,
        rawConfig,
        servicePath: tmpDir,
        log: logging.log,
        progress: logging.progress,
        cliOptions: { bucket },
      });
      return { core, log: logging.log };
    }

    function write(file: string) {
      const fullPath = path.join(tmpDir, file);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, file);
    }

    function setRemote(...keys: string[]) {
      s3Mock.on(ListObjectsV2Command).callsFake(({ Prefix = '' }) => ({
        Contents: keys
          .filter((Key) => Key.startsWith(Prefix))
          .map((Key) => ({ Key, ETag: '"old"' })),
      }));
    }

    const uploaded = () =>
      s3Mock
        .commandCalls(PutObjectCommand)
        .map((call) => call.args[0].input.Key)
        .sort();
    const deleted = () =>
      s3Mock
        .commandCalls(DeleteObjectsCommand)
        .flatMap((call) => call.args[0].input.Delete?.Objects ?? [])
        .map(({ Key }) => Key)
        .sort();

    beforeEach(() => {
      s3Mock.on(PutObjectCommand).resolves({});
      s3Mock.on(DeleteObjectsCommand).resolves({});
      write('site/index.html');
      write('docs/guide.html');
    });

    it('lets each entry delete only in its own folder', async () => {
      setRemote(
        'old.js',
        'docs/guide.html',
        'docs/old.html',
        'docs-old/a.html',
      );

      await setup([SITE, DOCS]).core.sync();

      expect(uploaded()).toEqual(['docs/guide.html', 'index.html']);
      expect(deleted()).toEqual(['docs-old/a.html', 'docs/old.html', 'old.js']);
    });

    it('does not upload or update files in the folder of another entry', async () => {
      write('site/docs/stale.html');
      setRemote();
      const params = [{ '**/*.html': { CacheControl: 'no-cache' } }];
      const { core, log } = setup([{ ...SITE, params }, DOCS]);

      await core.performFullSync();

      expect(uploaded()).toEqual(['docs/guide.html', 'index.html']);

      setRemote('index.html', 'docs/stale.html', 'docs/guide.html');
      s3Mock.on(HeadObjectCommand).resolves({});
      await setup([{ ...SITE, params }, DOCS]).core.syncMetadata();

      expect(
        s3Mock.commandCalls(CopyObjectCommand).map((c) => c.args[0].input.Key),
      ).toEqual(['index.html']);
      expect(log.warning).toHaveBeenCalledWith(
        expect.stringMatching(/belong to another entry.*docs\/stale\.html/),
      );
    });

    it('keeps the folder of a disabled entry, but can publish in it', async () => {
      write('site/docs/new.html');
      setRemote('old.js', 'docs/guide.html');

      await setup([SITE, { ...DOCS, enabled: false }]).core.sync();

      expect(uploaded()).toEqual(['docs/new.html', 'index.html']);
      expect(deleted()).toEqual(['old.js']);
    });

    describe('disabled entry with bucketNameKey', () => {
      const cfnMock = mockClient(CloudFormationClient);
      const KEYED = { ...DOCS, bucketName: undefined, enabled: false };

      function setOutputs(outputs: Record<string, string>) {
        cfnMock.on(DescribeStacksCommand).resolves({
          Stacks: [
            {
              StackName: 'stack',
              StackStatus: 'CREATE_COMPLETE',
              CreationTime: new Date(),
              Outputs: Object.entries(outputs).map(
                ([OutputKey, OutputValue]) => ({ OutputKey, OutputValue }),
              ),
            },
          ],
        });
      }

      beforeEach(() => cfnMock.reset());
      afterAll(() => cfnMock.restore());

      it.each([
        ['the same key', 'Site'],
        ['another key for the same bucket', 'Docs'],
      ])('keeps its folder with %s', async (_, bucketNameKey) => {
        setOutputs({ Site: TEST_BUCKET, Docs: TEST_BUCKET });
        setRemote('old.js', 'docs/guide.html');
        const config = [
          { ...SITE, bucketName: undefined, bucketNameKey: 'Site' },
          { ...KEYED, bucketNameKey },
        ];

        await setup(config).core.sync();
        expect(deleted()).toEqual(['old.js']);

        s3Mock.resetHistory();
        await setup(config).core.clear();
        expect(deleted()).toEqual(['old.js']);
      });

      it('ignores a key that is not in the stack', async () => {
        setOutputs({});
        setRemote('old.js', 'docs/guide.html');
        const { core, log } = setup([
          SITE,
          { ...KEYED, bucketNameKey: 'NotDeployed' },
        ]);

        await core.sync();

        expect(deleted()).toEqual(['docs/guide.html', 'old.js']);
        expect(log.warning).not.toHaveBeenCalled();
        expect(log.notice).toHaveBeenCalledWith(
          expect.stringMatching(/'NotDeployed'.*docs\/ is not protected/),
        );
      });

      it('keeps its folder in every bucket when the key cannot be looked up', async () => {
        cfnMock.on(DescribeStacksCommand).rejects(new Error('AccessDenied'));
        setRemote('old.js', 'docs/guide.html');
        const { core, log } = setup([
          SITE,
          { ...KEYED, bucketNameKey: 'Docs' },
        ]);

        await core.sync();

        expect(uploaded()).toEqual(['index.html']);
        expect(deleted()).toEqual(['old.js']);
        expect(log.warning).toHaveBeenCalledWith(
          expect.stringMatching(/Kept docs\/ in every bucket.*AccessDenied/),
        );
      });

      it('deletes nothing when neither the bucket nor the folder is known', async () => {
        cfnMock.on(DescribeStacksCommand).rejects(new Error('AccessDenied'));
        setRemote('old.js', 'docs/guide.html');
        const { core, log } = setup([
          SITE,
          { ...KEYED, bucketNameKey: 'Docs', bucketPrefix: '//' },
        ]);

        await core.sync();

        expect(uploaded()).toEqual(['index.html']);
        expect(deleted()).toEqual([]);
        expect(log.warning).toHaveBeenCalledWith(
          expect.stringContaining('Kept all files in every bucket'),
        );
      });

      it('keeps its folder without calling CloudFormation when offline', async () => {
        setRemote('old.js', 'docs/guide.html');
        const { core } = setup(
          local([SITE, { ...KEYED, bucketNameKey: 'Docs' }]),
        );
        core.setOffline();

        await core.sync();

        expect(cfnMock.calls()).toHaveLength(0);
        expect(deleted()).toEqual(['old.js']);
      });

      it('deletes nothing when offline and the folder is not valid', async () => {
        setRemote('old.js');
        const { core, log } = setup(
          local([
            SITE,
            { ...KEYED, bucketNameKey: 'Docs', bucketPrefix: '//' },
          ]),
        );
        core.setOffline();

        await core.sync();

        expect(deleted()).toEqual([]);
        expect(log.warning).toHaveBeenCalledWith(
          expect.stringContaining('No files will be deleted in any bucket'),
        );
      });

      it('looks up the key when the enabled entry with it uses bucketName', async () => {
        setOutputs({ Site: 'prod' });
        setRemote('old.js', 'docs/guide.html');

        await setup([
          { ...SITE, bucketName: 'staging', bucketNameKey: 'Site' },
          { ...SITE, bucketName: 'prod' },
          { ...KEYED, bucketNameKey: 'Site' },
        ]).core.sync();

        const inProd = s3Mock
          .commandCalls(DeleteObjectsCommand)
          .map((call) => call.args[0].input)
          .find((input) => input.Bucket === 'prod');
        expect(inProd?.Delete?.Objects).toEqual([{ Key: 'old.js' }]);
      });

      it('does not promise to keep files when neither key nor folder is valid', async () => {
        setOutputs({});
        setRemote('old.js');
        const { core, log } = setup([
          SITE,
          { ...KEYED, bucketNameKey: 'NotDeployed', bucketPrefix: '//' },
        ]);

        await core.sync();

        expect(deleted()).toEqual(['old.js']);
        expect(log.warning).not.toHaveBeenCalled();
        expect(log.notice).toHaveBeenCalledWith(
          expect.stringContaining('its folder is not protected'),
        );
      });

      it('ignores a key when the stack has no outputs at all', async () => {
        cfnMock.on(DescribeStacksCommand).resolves({
          Stacks: [
            {
              StackName: 'stack',
              StackStatus: 'CREATE_COMPLETE',
              CreationTime: new Date(),
            },
          ],
        });
        setRemote('old.js', 'docs/guide.html');
        const { core, log } = setup([
          SITE,
          { ...KEYED, bucketNameKey: 'Docs' },
        ]);

        await core.sync();

        expect(deleted()).toEqual(['docs/guide.html', 'old.js']);
        expect(log.warning).not.toHaveBeenCalled();
      });

      it.each([
        ['alone', undefined],
        ['with a key that is not in the stack', 'NotDeployed'],
      ])(
        'keeps its folder when bucketName is not text, %s',
        async (_, bucketNameKey) => {
          setOutputs({});
          setRemote('old.js', 'docs/guide.html');
          const { core, log } = setup([
            SITE,
            {
              ...KEYED,
              bucketName: { Ref: 'Bucket' } as unknown as string,
              bucketNameKey,
            },
          ]);

          await core.sync();

          expect(deleted()).toEqual(['old.js']);
          expect(log.warning).toHaveBeenCalledWith(
            expect.stringContaining('Kept docs/ in every bucket'),
          );
        },
      );

      it('is not looked up when it covers the whole bucket', async () => {
        setRemote('old.js');
        const { core, log } = setup([
          SITE,
          { ...KEYED, bucketNameKey: 'Docs', bucketPrefix: '' },
        ]);

        await core.sync();

        expect(cfnMock.calls()).toHaveLength(0);
        expect(deleted()).toEqual(['old.js']);
        expect(log.warning).not.toHaveBeenCalled();
      });

      it('keeps its folder when the stack cannot be read', async () => {
        cfnMock.on(DescribeStacksCommand).resolves({ Stacks: [] });
        setRemote('old.js', 'docs/guide.html');
        const { core, log } = setup([
          SITE,
          { ...KEYED, bucketNameKey: 'Docs' },
        ]);

        await core.sync();

        expect(deleted()).toEqual(['old.js']);
        expect(log.warning).toHaveBeenCalledWith(
          expect.stringContaining('Kept docs/ in every bucket'),
        );
      });

      it('keeps its folder when the entry has no bucket name in this run', async () => {
        setRemote('old.js', 'docs/guide.html');
        const { core, log } = setup([SITE, { ...KEYED, bucketName: '' }]);

        await core.sync();

        expect(deleted()).toEqual(['old.js']);
        expect(log.warning).toHaveBeenCalledWith(
          expect.stringMatching(/Kept docs\/ in every bucket.*no bucketName/),
        );
      });
    });

    it('names credentials, then .git, before other excluded files', async () => {
      const maps = Array.from({ length: 8 }, (_, i) => `a/${i}.js.map`);
      setRemote(
        '.DS_Store',
        ...maps,
        'web/.env',
        'web/.git/config',
        'web/.npmrc',
      );
      const { core, log } = setup([{ ...SITE, exclude: ['*.map'] }]);

      await core.sync();

      expect(log.warning).toHaveBeenCalledWith(
        expect.stringMatching(
          /Kept 12 remote files.*: web\/\.env, web\/\.npmrc, web\/\.git\/config, /,
        ),
      );
    });

    it('still warns about excluded files when nothing can be deleted', async () => {
      setRemote('.env', 'docs/.env', 'old.js');
      const { core, log } = setup([
        SITE,
        DOCS,
        { ...DOCS, enabled: false, bucketPrefix: '//' },
      ]);

      await core.sync();

      expect(deleted()).toEqual([]);
      expect(log.warning).toHaveBeenCalledWith(
        expect.stringMatching(/Kept 1 remote files.*: \.env$/),
      );
    });

    it('deletes nothing in a bucket where a disabled entry has an invalid prefix', async () => {
      setRemote('old.js', '2024/a.js');
      const { core, log } = setup([
        SITE,
        { ...SITE, bucketName: 'other' },
        { ...DOCS, enabled: false, bucketPrefix: 2024 as unknown as string },
      ]);

      await core.sync();

      expect(
        s3Mock
          .commandCalls(DeleteObjectsCommand)
          .map((call) => call.args[0].input.Bucket),
      ).toEqual(['other']);
      expect(log.warning).toHaveBeenCalledWith(
        expect.stringMatching(/No files will be deleted.*bucketPrefix/),
      );
    });

    it('does not say that a folder was kept when an enabled entry removes it', async () => {
      setRemote('index.html', 'docs/guide.html');
      const { core, log } = setup([SITE, DOCS, { ...DOCS, enabled: false }]);

      await core.clear();

      expect(deleted()).toEqual(['docs/guide.html', 'index.html']);
      expect(log.warning).not.toHaveBeenCalled();
    });

    it('uploads with params and updates tags of the entries that synced', async () => {
      setRemote();
      s3Mock
        .on(PutObjectCommand, { Bucket: 'broken' })
        .rejects(new Error('AccessDenied'));
      const entry = {
        ...SITE,
        params: [{ '*.html': { CacheControl: 'no-cache' } }],
        bucketTags: { env: 'dev' },
      };

      await expect(
        setup([
          { ...entry, bucketName: 'broken' },
          entry,
        ]).core.performFullSync(),
      ).rejects.toThrow('AccessDenied');

      expect(
        s3Mock
          .commandCalls(PutObjectCommand, { Bucket: TEST_BUCKET })
          .map((call) => call.args[0].input.CacheControl),
      ).toEqual(['no-cache']);
      expect(
        s3Mock
          .commandCalls(PutBucketTaggingCommand)
          .map((call) => call.args[0].input.Bucket),
      ).toEqual([TEST_BUCKET]);
    });

    it('does not report success when an entry of a full sync fails', async () => {
      setRemote();
      s3Mock.on(PutObjectCommand).rejects(new Error('AccessDenied'));
      const { core, log } = setup([SITE]);

      await expect(core.performFullSync(true)).rejects.toThrow('AccessDenied');

      expect(log.success).not.toHaveBeenCalled();
    });

    // S3 replaces the whole list, so two updates at once would lose tags
    it('updates the tags of one bucket one entry at a time', async () => {
      let tags: Tag[] = [];
      s3Mock.on(GetBucketTaggingCommand).callsFake(async () => {
        const TagSet = tags;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { TagSet };
      });
      s3Mock.on(PutBucketTaggingCommand).callsFake(async (input) => {
        if (input.Tagging.TagSet.some(({ Key }: Tag) => Key === 'bad')) {
          throw new Error('InvalidTag');
        }
        tags = input.Tagging.TagSet;
      });

      await expect(
        setup([
          { ...SITE, bucketTags: { a: '1' } },
          { ...SITE, bucketPrefix: 'bad', bucketTags: { bad: '1' } },
          { ...DOCS, bucketTags: { b: '1' } },
        ]).core.syncBucketTags(),
      ).rejects.toThrow('InvalidTag');

      expect(tags.map(({ Key }) => Key)).toEqual(['a', 'b']);
    });

    it('reports failures of different steps together', async () => {
      setRemote();
      s3Mock
        .on(PutObjectCommand, { Bucket: 'first' })
        .rejects(new Error('AccessDenied'));
      s3Mock.on(PutBucketTaggingCommand).rejects(new Error('InvalidTag'));
      const entry = { ...SITE, bucketTags: { env: 'dev' } };

      await expect(
        setup([
          { ...entry, bucketName: 'first' },
          { ...entry, bucketName: 'second' },
        ]).core.performFullSync(),
      ).rejects.toThrow(
        '2 entries failed:\n- first/: AccessDenied\n- second/: InvalidTag',
      );
    });

    it('rejects entries that delete in the same folder', async () => {
      setRemote();
      const other = { ...SITE, localDir: 'docs' };

      await expect(setup([SITE, other]).core.sync()).rejects.toThrow(
        `two entries publish to '${TEST_BUCKET}/'`,
      );
      expect(uploaded()).toEqual([]);

      await setup([
        { ...SITE, deleteRemoved: false },
        { ...other, deleteRemoved: false },
      ]).core.sync();
      expect(uploaded()).toEqual(['guide.html', 'index.html']);
    });

    it('keeps entries with deleteRemoved false on sls remove and warns', async () => {
      setRemote('index.html', 'docs/guide.html');
      const { core, log } = setup([SITE, { ...DOCS, deleteRemoved: false }]);

      await core.clear();

      expect(deleted()).toEqual(['index.html']);
      expect(log.warning).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(`Kept the files in ${TEST_BUCKET}/docs/.*CloudFormation`),
        ),
      );
    });

    it('keeps and warns about the folder of a disabled entry on sls remove', async () => {
      setRemote('index.html', 'docs/guide.html');
      const { core, log } = setup([SITE, { ...DOCS, enabled: false }]);

      await core.clear();

      expect(deleted()).toEqual(['index.html']);
      expect(log.warning).toHaveBeenCalledWith(
        expect.stringContaining(`Kept the files in ${TEST_BUCKET}/docs/`),
      );
    });

    it('warns on sls remove when old versions stay in the bucket', async () => {
      setRemote('index.html');
      s3Mock.on(GetBucketVersioningCommand).resolves({ Status: 'Suspended' });
      const { core, log } = setup([SITE]);

      await core.clear();

      expect(deleted()).toEqual(['index.html']);
      expect(log.warning).toHaveBeenCalledWith(
        expect.stringContaining('old versions'),
      );
    });

    it('warns once per bucket about old versions', async () => {
      setRemote('index.html');
      s3Mock.on(GetBucketVersioningCommand).resolves({ Status: 'Enabled' });
      const { core, log } = setup([SITE, DOCS]);

      await core.clear();

      expect(log.warning).toHaveBeenCalledTimes(1);
    });

    it('removes the files when it may not read the versioning', async () => {
      setRemote('index.html');
      s3Mock.on(GetBucketVersioningCommand).rejects(new Error('AccessDenied'));
      const { core, log } = setup([SITE]);

      await core.clear();

      expect(deleted()).toEqual(['index.html']);
      expect(log.warning).not.toHaveBeenCalled();
    });

    it('rejects an unknown --bucket and lists the known ones', async () => {
      const { core } = setup([SITE, { ...SITE, bucketName: 'other' }], 'typo');

      await expect(core.sync()).rejects.toThrow(
        `bucket 'typo' is not in custom.s3Ferry. Use one of: ${TEST_BUCKET}, other`,
      );
      expect(s3Mock.calls()).toHaveLength(0);
    });

    it('finishes the other buckets when one fails', async () => {
      setRemote();
      s3Mock
        .on(PutObjectCommand, { Bucket: 'broken' })
        .rejects(new Error('AccessDenied'));

      await expect(
        setup([{ ...SITE, bucketName: 'broken' }, SITE]).core.sync(),
      ).rejects.toThrow('AccessDenied');

      expect(uploaded()).toEqual(['index.html', 'index.html']);
    });

    it('reports every bucket that failed', async () => {
      setRemote();
      s3Mock
        .on(PutObjectCommand, { Bucket: 'first' })
        .rejects(new Error('AccessDenied'));
      s3Mock
        .on(PutObjectCommand, { Bucket: 'second' })
        .rejects(new Error('NoSuchBucket'));

      await expect(
        setup([
          { ...SITE, bucketName: 'first' },
          { ...SITE, bucketName: 'second' },
        ]).core.sync(),
      ).rejects.toThrow(
        '2 entries failed:\n- first/: AccessDenied\n- second/: NoSuchBucket',
      );
    });
  });
});
