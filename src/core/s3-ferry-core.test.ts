import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import {
  CopyObjectCommand,
  DeleteObjectsCommand,
  GetBucketLifecycleConfigurationCommand,
  GetBucketTaggingCommand,
  ListObjectsV2Command,
  PutBucketLifecycleConfigurationCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  type AwsProviderExtended,
  ConfigValidationError,
  type Plugin,
  type RawBucketConfig,
  S3FerryError,
} from '@shared';
import {
  mockAwsIam,
  mockProgress,
  mockProvider,
  TEST_BUCKET,
} from '@shared/testing';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

describe('S3FerryCore', () => {
  const s3Mock = mockClient(S3Client);
  let tmpDir: string;

  beforeEach(() => {
    s3Mock.reset();
    s3Mock.on(GetBucketLifecycleConfigurationCommand).resolves({ Rules: [] });
    s3Mock.on(PutBucketLifecycleConfigurationCommand).resolves({});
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

  it('performFullSync caches local files across sync and metadata phases', async () => {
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
    expect(logging.log.verbose).toHaveBeenCalledWith('Synced bucket metadata');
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
    function createCore(rawConfig: RawBucketConfig[], logging = mockLogging()) {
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
      const core = createCore([
        { bucketName: TEST_BUCKET, localDir: 'not-built' },
      ]);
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
});
