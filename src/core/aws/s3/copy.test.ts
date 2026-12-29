import { CopyObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createTestS3Client, TEST_BUCKET } from '@shared/testing';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyObjectOptions, isArchived } from './copy';

describe('isArchived', () => {
  it.each([
    { StorageClass: 'GLACIER' },
    { StorageClass: 'DEEP_ARCHIVE' },
    { StorageClass: 'GLACIER', Restore: 'ongoing-request="true"' },
    { StorageClass: 'INTELLIGENT_TIERING', ArchiveStatus: 'ARCHIVE_ACCESS' },
  ] as const)('is true for %j', (head) => {
    expect(isArchived(head)).toBe(true);
  });

  it.each([
    {},
    { StorageClass: 'GLACIER_IR' },
    { StorageClass: 'INTELLIGENT_TIERING' },
    {
      StorageClass: 'GLACIER',
      Restore: 'ongoing-request="false", expiry-date="Fri, 1 Jan 2027"',
    },
  ] as const)('is false for %j', (head) => {
    expect(isArchived(head)).toBe(false);
  });
});

describe('applyObjectOptions', () => {
  const s3Mock = mockClient(S3Client);

  beforeEach(() => {
    s3Mock.reset();
    s3Mock.on(CopyObjectCommand).resolves({});
  });

  afterEach(() => {
    s3Mock.restore();
  });

  async function copy(
    overrides: Partial<Parameters<typeof applyObjectOptions>[0]> = {},
  ) {
    await applyObjectOptions({
      s3Client: createTestS3Client(),
      bucket: TEST_BUCKET,
      key: 'key.txt',
      options: { params: { ContentType: 'text/plain' }, configHash: 'abc' },
      ...overrides,
    });
    return s3Mock.commandCalls(CopyObjectCommand)[0]?.args[0].input;
  }

  it('replaces the options of the object and keeps its content', async () => {
    expect(await copy({ etag: '"etag"', contentMD5: '"md5"' })).toEqual({
      Bucket: TEST_BUCKET,
      Key: 'key.txt',
      CopySource: `${TEST_BUCKET}/key.txt`,
      CopySourceIfMatch: '"etag"',
      MetadataDirective: 'REPLACE',
      ContentType: 'text/plain',
      Metadata: { 'content-md5': '"md5"', 's3-ferry-config': 'abc' },
    });
  });

  it('keeps the storage class, unless params set one', async () => {
    const storageClass = 'STANDARD_IA';
    expect((await copy({ storageClass }))?.StorageClass).toBe('STANDARD_IA');

    s3Mock.resetHistory();
    const options = { params: { StorageClass: 'GLACIER_IR' } };
    expect((await copy({ storageClass, options }))?.StorageClass).toBe(
      'GLACIER_IR',
    );
  });

  it('names the file when the copy fails', async () => {
    s3Mock.on(CopyObjectCommand).rejects(new Error('AccessDenied'));

    await expect(copy()).rejects.toThrow(
      `Cannot update the options of ${TEST_BUCKET}/key.txt: AccessDenied`,
    );
  });

  it('encodes the name only in CopySource', async () => {
    const input = await copy({ key: 'fotos/verão 1+2.jpg' });

    expect(input?.Key).toBe('fotos/verão 1+2.jpg');
    expect(input?.CopySource).toBe(
      `${TEST_BUCKET}/fotos/ver%C3%A3o%201%2B2.jpg`,
    );
  });

  it('replaces the object tags only when they are configured', async () => {
    const input = await copy({ options: { params: { Tagging: 'team=web' } } });

    expect(input?.Tagging).toBe('team=web');
    expect(input?.TaggingDirective).toBe('REPLACE');
  });

  it('does not let params change what is copied', async () => {
    const input = await copy({
      options: {
        params: { Bucket: 'other', Key: 'other', CopySource: 'other/key' },
      },
    });

    expect(input).toMatchObject({
      Bucket: TEST_BUCKET,
      Key: 'key.txt',
      CopySource: `${TEST_BUCKET}/key.txt`,
    });
  });
});
