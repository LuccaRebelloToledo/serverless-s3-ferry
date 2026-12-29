import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CopyObjectCommand,
  HeadObjectCommand,
  type HeadObjectCommandOutput,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createTestS3Client, mockProgress, TEST_BUCKET } from '@shared/testing';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncDirectoryMetadata } from './metadata';

describe('syncDirectoryMetadata', () => {
  const s3Mock = mockClient(S3Client);
  let tmpDir: string;

  beforeEach(() => {
    s3Mock.reset();
    s3Mock.on(CopyObjectCommand).resolves({});
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metadata-test-'));
  });

  afterEach(() => {
    s3Mock.restore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function write(...files: string[]): void {
    for (const file of files) {
      const fullPath = path.join(tmpDir, file);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, file);
    }
  }

  function setRemote(
    objects: Record<string, Partial<HeadObjectCommandOutput>>,
  ) {
    s3Mock
      .on(ListObjectsV2Command)
      .resolves({ Contents: Object.keys(objects).map((Key) => ({ Key })) });
    for (const [Key, head] of Object.entries(objects)) {
      s3Mock.on(HeadObjectCommand, { Key }).resolves(head);
    }
  }

  const NO_CACHE = [{ glob: '*', params: { CacheControl: 'no-cache' } }];

  function sync(
    overrides: Partial<Parameters<typeof syncDirectoryMetadata>[0]> = {},
  ) {
    return syncDirectoryMetadata({
      s3Client: createTestS3Client(),
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      params: NO_CACHE,
      progress: mockProgress(),
      ...overrides,
    });
  }

  const copies = () =>
    s3Mock.commandCalls(CopyObjectCommand).map((call) => call.args[0].input);
  const copiedKeys = () =>
    copies()
      .map(({ Key }) => Key)
      .sort();

  it('updates files under the prefix, in any folder', async () => {
    write('index.html', 'a/b/file name.txt');
    setRemote({ 'static/index.html': {}, 'static/a/b/file name.txt': {} });

    await sync({ prefix: 'static/' });

    expect(copiedKeys()).toEqual([
      'static/a/b/file name.txt',
      'static/index.html',
    ]);
    expect(copies()[0]).toMatchObject({
      Bucket: TEST_BUCKET,
      CacheControl: 'no-cache',
    });
  });

  it('copies nothing the second time', async () => {
    write('index.html');
    setRemote({ 'index.html': {} });
    await sync();
    const Metadata = copies()[0]?.Metadata;
    s3Mock.resetHistory();
    setRemote({ 'index.html': { Metadata } });

    await sync();

    expect(copies()).toEqual([]);
  });

  it('removes options that are no longer configured', async () => {
    write('index.html', 'never-configured.html');
    setRemote({
      'index.html': { Metadata: { 's3-ferry-config': 'old' } },
      'never-configured.html': {},
    });

    await sync({ params: [] });

    expect(copiedKeys()).toEqual(['index.html']);
    expect(copies()[0]?.Metadata).toEqual({});
  });

  it('keeps the content hash of the remote file', async () => {
    write('video.bin');
    setRemote({
      'video.bin': {
        ETag: '"a-2"',
        Metadata: { 'content-md5': '"remote"' },
        StorageClass: 'STANDARD_IA',
      },
    });

    await sync();

    expect(copies()[0]?.Metadata?.['content-md5']).toBe('"remote"');
    expect(copies()[0]?.StorageClass).toBe('STANDARD_IA');
    expect(copies()[0]?.CopySourceIfMatch).toBe('"a-2"');
  });

  it('ignores files that are not in the bucket and files of other stages', async () => {
    write('index.html', 'new.html', 'prod.html');
    setRemote({ 'index.html': {}, 'prod.html': {} });

    await sync({
      stage: 'dev',
      params: [
        ...NO_CACHE,
        { glob: 'prod.html', params: { OnlyForStage: 'prod' } },
      ],
    });

    expect(copiedKeys()).toEqual(['index.html']);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  it('explains when a file is too large to copy', async () => {
    write('video.bin');
    setRemote({ 'video.bin': { ContentLength: 5 * 1024 ** 3 + 1 } });

    await expect(sync()).rejects.toThrow(/video\.bin.*larger than 5 GiB/);
    expect(copies()).toEqual([]);
  });

  it('leaves archived files alone and updates the others', async () => {
    write('backup.zip', 'index.html');
    setRemote({
      'backup.zip': { StorageClass: 'DEEP_ARCHIVE' },
      'index.html': {},
    });
    const log = { error: vi.fn(), warning: vi.fn() };

    await sync({ log });

    expect(copiedKeys()).toEqual(['index.html']);
    expect(log.warning).toHaveBeenCalledWith(
      expect.stringMatching(/archived.*backup\.zip/),
    );
  });

  it('explains when a file cannot be read', async () => {
    write('index.html');
    setRemote({ 'index.html': {} });
    s3Mock.on(HeadObjectCommand).rejects(new Error('UnknownError'));

    await expect(sync()).rejects.toThrow(/index\.html.*s3:GetObject/);
  });

  it('runs at most 5 operations at a time', async () => {
    const files = Array.from({ length: 12 }, (_, i) => `file${i}.txt`);
    write(...files);
    setRemote(Object.fromEntries(files.map((file) => [file, {}])));
    let active = 0;
    let maxActive = 0;
    s3Mock.on(CopyObjectCommand).callsFake(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return {};
    });

    await sync();

    expect(copies()).toHaveLength(files.length);
    expect(maxActive).toBeLessThanOrEqual(5);
  });

  it('reports progress only when there are files', async () => {
    setRemote({});
    const progress = mockProgress();
    await sync({ progress });
    expect(progress.update).not.toHaveBeenCalled();

    write('index.html');
    setRemote({ 'index.html': {} });
    await sync({ progress });
    expect(progress.update).toHaveBeenCalledWith(
      expect.stringContaining('100%'),
    );
  });
});
