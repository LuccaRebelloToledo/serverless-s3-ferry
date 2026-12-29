import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { createTestS3Client, mockProgress, TEST_BUCKET } from '@shared/testing';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { uploadDirectory } from './upload';

function md5Etag(content: string): string {
  return `"${crypto.createHash('md5').update(content).digest('hex')}"`;
}

describe('uploadDirectory', () => {
  const s3Mock = mockClient(S3Client);
  let tmpDir: string;

  beforeEach(() => {
    s3Mock.reset();
    s3Mock.on(HeadObjectCommand).resolves({});
    s3Mock.on(CopyObjectCommand).resolves({});
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-test-'));
  });

  afterEach(() => {
    s3Mock.restore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('uploads new files', async () => {
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<h1>hello</h1>');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      progress: mockProgress(),
    });

    const putCalls = s3Mock.commandCalls(PutObjectCommand);
    expect(putCalls).toHaveLength(1);
    const putCall = putCalls[0];
    if (!putCall) throw new Error('Expected PutObjectCommand call');
    expect(putCall.args[0].input.Key).toBe('index.html');
    expect(putCall.args[0].input.ContentType).toBe('text/html');
    expect(putCall.args[0].input.Bucket).toBe(TEST_BUCKET);
    expect(putCall.args[0].input.ACL).toBe('private');
  });

  it('uploads files in subdirectories with correct S3 keys', async () => {
    fs.mkdirSync(path.join(tmpDir, 'assets', 'images'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'assets', 'images', 'logo.png'), 'img');
    fs.writeFileSync(path.join(tmpDir, 'assets', 'style.css'), 'body{}');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      progress: mockProgress(),
    });

    const putCalls = s3Mock.commandCalls(PutObjectCommand);
    const keys = putCalls.map((c) => c.args[0].input.Key).sort();
    expect(keys).toEqual(['assets/images/logo.png', 'assets/style.css']);
  });

  it('skips unchanged files (MD5 matches ETag)', async () => {
    const content = 'unchanged content';
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), content);

    s3Mock.on(ListObjectsV2Command).resolves({
      Contents: [{ Key: 'file.txt', ETag: md5Etag(content) }],
    });

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      progress: mockProgress(),
    });

    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  it('deletes removed files when deleteRemoved is true', async () => {
    // No local files, but remote has one
    s3Mock.on(ListObjectsV2Command).resolves({
      Contents: [{ Key: 'old.txt', ETag: '"abc"' }],
    });
    s3Mock.on(DeleteObjectsCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: true,
      progress: mockProgress(),
    });

    const deleteCalls = s3Mock.commandCalls(DeleteObjectsCommand);
    expect(deleteCalls).toHaveLength(1);
    const deleteCall = deleteCalls[0];
    if (!deleteCall) throw new Error('Expected DeleteObjectsCommand call');
    expect(deleteCall.args[0].input.Delete?.Objects).toEqual([
      { Key: 'old.txt' },
    ]);
  });

  it('does not delete when deleteRemoved is false', async () => {
    s3Mock.on(ListObjectsV2Command).resolves({
      Contents: [{ Key: 'old.txt', ETag: '"abc"' }],
    });

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      progress: mockProgress(),
    });

    expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
  });

  it('uses prefix in s3 key', async () => {
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'data');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: 'static/',
      acl: 'private',
      deleteRemoved: false,
      progress: mockProgress(),
    });

    const putCalls = s3Mock.commandCalls(PutObjectCommand);
    const putCall = putCalls[0];
    if (!putCall) throw new Error('Expected PutObjectCommand call');
    expect(putCall.args[0].input.Key).toBe('static/file.txt');
  });

  it('handles pagination for listing remote objects', async () => {
    fs.writeFileSync(path.join(tmpDir, 'new.txt'), 'new');

    s3Mock
      .on(ListObjectsV2Command)
      .resolvesOnce({
        Contents: [{ Key: 'existing1.txt', ETag: '"aaa"' }],
        IsTruncated: true,
        NextContinuationToken: 'token',
      })
      .resolvesOnce({
        Contents: [{ Key: 'existing2.txt', ETag: '"bbb"' }],
        IsTruncated: false,
      });
    s3Mock.on(PutObjectCommand).resolves({});
    s3Mock.on(DeleteObjectsCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: true,
      progress: mockProgress(),
    });

    // Should have listed twice
    expect(s3Mock.commandCalls(ListObjectsV2Command)).toHaveLength(2);
    // Should upload the new file
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
    // Should delete the two remote-only files
    const deleteCalls = s3Mock.commandCalls(DeleteObjectsCommand);
    expect(deleteCalls).toHaveLength(1);
    const deleteCall = deleteCalls[0];
    if (!deleteCall) throw new Error('Expected DeleteObjectsCommand call');
    expect(deleteCall.args[0].input.Delete?.Objects).toHaveLength(2);
  });

  it('batches delete in groups of 1000', async () => {
    // Create remote objects > 1000 with no local files
    const remoteContents = Array.from({ length: 1500 }, (_, i) => ({
      Key: `file-${i}.txt`,
      ETag: '"aaa"',
    }));
    s3Mock.on(ListObjectsV2Command).resolves({
      Contents: remoteContents,
      IsTruncated: false,
    });
    s3Mock.on(DeleteObjectsCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: true,
      progress: mockProgress(),
    });

    const deleteCalls = s3Mock.commandCalls(DeleteObjectsCommand);
    expect(deleteCalls).toHaveLength(2);
    const deleteCall0 = deleteCalls[0];
    const deleteCall1 = deleteCalls[1];
    if (!deleteCall0 || !deleteCall1)
      throw new Error('Expected DeleteObjectsCommand calls');
    expect(deleteCall0.args[0].input.Delete?.Objects).toHaveLength(1000);
    expect(deleteCall1.args[0].input.Delete?.Objects).toHaveLength(500);
  });

  it('includes file when OnlyForStage matches current stage', async () => {
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<h1>hello</h1>');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      params: [
        {
          glob: '*.html',
          params: { CacheControl: 'max-age=300', OnlyForStage: 'prod' },
        },
      ],
      stage: 'prod',
      progress: mockProgress(),
    });

    const putCalls = s3Mock.commandCalls(PutObjectCommand);
    expect(putCalls).toHaveLength(1);
    const putCall = putCalls[0];
    if (!putCall) throw new Error('Expected PutObjectCommand call');
    // OnlyForStage should be stripped from the params sent to S3
    expect(
      (putCall.args[0].input as unknown as Record<string, unknown>)[
        'OnlyForStage'
      ],
    ).toBeUndefined();
    expect(putCall.args[0].input.CacheControl).toBe('max-age=300');
  });

  it('skips file when OnlyForStage does not match current stage', async () => {
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<h1>hello</h1>');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      params: [{ glob: '*.html', params: { OnlyForStage: 'prod' } }],
      stage: 'dev',
      progress: mockProgress(),
    });

    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  it('skips file when OnlyForStage is set but stage is undefined', async () => {
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<h1>hello</h1>');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      params: [{ glob: '*.html', params: { OnlyForStage: 'prod' } }],
      stage: undefined,
      progress: mockProgress(),
    });

    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  it('applies default content type for unknown extensions', async () => {
    fs.writeFileSync(path.join(tmpDir, 'data.unknownext123'), 'stuff');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      defaultContentType: 'text/plain',
      progress: mockProgress(),
    });

    const putCalls = s3Mock.commandCalls(PutObjectCommand);
    const putCall = putCalls[0];
    if (!putCall) throw new Error('Expected PutObjectCommand call');
    expect(putCall.args[0].input.ContentType).toBe('text/plain');
  });

  it('falls back to application/octet-stream when mime and defaultContentType are both null', async () => {
    fs.writeFileSync(path.join(tmpDir, 'data.unknownext123'), 'stuff');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      progress: mockProgress(),
    });

    const putCalls = s3Mock.commandCalls(PutObjectCommand);
    const putCall = putCalls[0];
    if (!putCall) throw new Error('Expected PutObjectCommand call');
    expect(putCall.args[0].input.ContentType).toBe('application/octet-stream');
  });

  it('does not delete remote keys that exist locally when deleteRemoved is true', async () => {
    const content = 'hello';
    fs.writeFileSync(path.join(tmpDir, 'exists.txt'), content);

    s3Mock.on(ListObjectsV2Command).resolves({
      Contents: [
        { Key: 'exists.txt', ETag: '"different"' },
        { Key: 'orphan.txt', ETag: '"abc"' },
      ],
    });
    s3Mock.on(PutObjectCommand).resolves({});
    s3Mock.on(DeleteObjectsCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: true,
      progress: mockProgress(),
    });

    const deleteCalls = s3Mock.commandCalls(DeleteObjectsCommand);
    expect(deleteCalls).toHaveLength(1);
    const deleteCall = deleteCalls[0];
    if (!deleteCall) throw new Error('Expected DeleteObjectsCommand call');
    // Only orphan.txt should be deleted, not exists.txt
    expect(deleteCall.args[0].input.Delete?.Objects).toEqual([
      { Key: 'orphan.txt' },
    ]);
  });

  it('applies matching params without OnlyForStage', async () => {
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<h1>hello</h1>');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      params: [{ glob: '*.html', params: { CacheControl: 'max-age=300' } }],
      progress: mockProgress(),
    });

    const putCalls = s3Mock.commandCalls(PutObjectCommand);
    expect(putCalls).toHaveLength(1);
    const putCall = putCalls[0];
    if (!putCall) throw new Error('Expected PutObjectCommand call');
    expect(putCall.args[0].input.CacheControl).toBe('max-age=300');
  });

  it('applies params only to matching files and ignores non-matching globs', async () => {
    fs.writeFileSync(path.join(tmpDir, 'style.css'), 'body{}');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      params: [{ glob: '*.html', params: { CacheControl: 'max-age=300' } }],
      progress: mockProgress(),
    });

    const putCalls = s3Mock.commandCalls(PutObjectCommand);
    expect(putCalls).toHaveLength(1);
    const putCall = putCalls[0];
    if (!putCall) throw new Error('Expected PutObjectCommand call');
    // CacheControl should NOT be applied since style.css doesn't match *.html
    expect(putCall.args[0].input.CacheControl).toBeUndefined();
  });

  it('preserves prior OnlyForStage via || fallback when later param has no OnlyForStage', async () => {
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<h1>hello</h1>');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      params: [
        { glob: '*.html', params: { OnlyForStage: 'prod' } },
        { glob: '**/*', params: { CacheControl: 'max-age=60' } },
      ],
      stage: 'prod',
      progress: mockProgress(),
    });

    const putCalls = s3Mock.commandCalls(PutObjectCommand);
    expect(putCalls).toHaveLength(1);
    const putCall = putCalls[0];
    if (!putCall) throw new Error('Expected PutObjectCommand call');
    expect(putCall.args[0].input.CacheControl).toBe('max-age=60');
  });

  it('sets content-md5 metadata on uploaded files', async () => {
    const content = 'hello metadata';
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), content);

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      progress: mockProgress(),
    });

    const putCalls = s3Mock.commandCalls(PutObjectCommand);
    expect(putCalls).toHaveLength(1);
    const putCall = putCalls[0];
    if (!putCall) throw new Error('Expected PutObjectCommand call');
    expect(putCall.args[0].input.Metadata?.['content-md5']).toBe(
      md5Etag(content),
    );
  });

  it('uses multipart upload for files above threshold', async () => {
    const largeContent = Buffer.alloc(6 * 1024 * 1024, 'x'); // 6MB
    fs.writeFileSync(path.join(tmpDir, 'large.bin'), largeContent);

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock
      .on(CreateMultipartUploadCommand)
      .resolves({ UploadId: 'test-upload-id' });
    s3Mock.on(UploadPartCommand).resolves({ ETag: '"part-etag"' });
    s3Mock.on(CompleteMultipartUploadCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      multipartThreshold: 5 * 1024 * 1024,
      partSize: 5 * 1024 * 1024,
      progress: mockProgress(),
    });

    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
    expect(
      s3Mock.commandCalls(CreateMultipartUploadCommand).length,
    ).toBeGreaterThan(0);
    expect(s3Mock.commandCalls(UploadPartCommand).length).toBeGreaterThan(0);
    expect(
      s3Mock.commandCalls(CompleteMultipartUploadCommand).length,
    ).toBeGreaterThan(0);
  });

  it('uses PutObjectCommand for files below multipart threshold', async () => {
    fs.writeFileSync(path.join(tmpDir, 'small.txt'), 'hello');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      multipartThreshold: 5 * 1024 * 1024,
      progress: mockProgress(),
    });

    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
    expect(s3Mock.commandCalls(CreateMultipartUploadCommand)).toHaveLength(0);
  });

  it('respects custom partSize for multipart uploads', async () => {
    const largeContent = Buffer.alloc(11 * 1024 * 1024, 'x'); // 11MB
    fs.writeFileSync(path.join(tmpDir, 'large.bin'), largeContent);

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: 'test-id' });
    s3Mock.on(UploadPartCommand).resolves({ ETag: '"part-etag"' });
    s3Mock.on(CompleteMultipartUploadCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      multipartThreshold: 5 * 1024 * 1024,
      partSize: 5 * 1024 * 1024,
      queueSize: 1,
      progress: mockProgress(),
    });

    // 11MB file with 5MB parts = 3 parts (5 + 5 + 1)
    expect(s3Mock.commandCalls(UploadPartCommand)).toHaveLength(3);
  });

  it('cleans up incomplete multipart upload on failure', async () => {
    const largeContent = Buffer.alloc(6 * 1024 * 1024, 'x');
    fs.writeFileSync(path.join(tmpDir, 'large.bin'), largeContent);

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: 'test-id' });
    s3Mock.on(UploadPartCommand).rejects(new Error('Network error'));
    s3Mock.on(AbortMultipartUploadCommand).resolves({});

    const client = createTestS3Client();
    await expect(
      uploadDirectory({
        s3Client: client,
        localDir: tmpDir,
        bucket: TEST_BUCKET,
        prefix: '',
        acl: 'private',
        deleteRemoved: false,
        multipartThreshold: 5 * 1024 * 1024,
        partSize: 5 * 1024 * 1024,
        progress: mockProgress(),
      }),
    ).rejects.toThrow();

    expect(
      s3Mock.commandCalls(AbortMultipartUploadCommand).length,
    ).toBeGreaterThan(0);
  });

  it('skips unchanged multipart-uploaded file via content-md5 metadata', async () => {
    const content = 'unchanged multipart content';
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), content);

    // Simulate a multipart ETag (contains a dash)
    s3Mock.on(ListObjectsV2Command).resolves({
      Contents: [{ Key: 'file.txt', ETag: '"abc123-2"' }],
    });
    // HeadObject returns matching content-md5 metadata
    s3Mock.on(HeadObjectCommand).resolves({
      Metadata: { 'content-md5': md5Etag(content) },
    });

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      progress: mockProgress(),
    });

    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(1);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(CreateMultipartUploadCommand)).toHaveLength(0);
  });

  it('re-uploads when multipart metadata does not match', async () => {
    const content = 'changed content';
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), content);

    s3Mock.on(ListObjectsV2Command).resolves({
      Contents: [{ Key: 'file.txt', ETag: '"abc123-2"' }],
    });
    s3Mock.on(HeadObjectCommand).resolves({
      Metadata: { 'content-md5': '"old-md5-hash"' },
    });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      progress: mockProgress(),
    });

    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(1);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
  });

  it('re-uploads when HeadObject fails for multipart ETag', async () => {
    const content = 'some content';
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), content);

    s3Mock.on(ListObjectsV2Command).resolves({
      Contents: [{ Key: 'file.txt', ETag: '"abc123-2"' }],
    });
    s3Mock.on(HeadObjectCommand).rejects(
      Object.assign(new Error('AccessDenied'), {
        $metadata: { httpStatusCode: 403 },
      }),
    );
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      progress: mockProgress(),
    });

    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
  });

  it('re-uploads when HeadObject returns no Metadata', async () => {
    const content = 'some content';
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), content);

    s3Mock.on(ListObjectsV2Command).resolves({
      Contents: [{ Key: 'file.txt', ETag: '"abc123-2"' }],
    });
    s3Mock.on(HeadObjectCommand).resolves({
      Metadata: undefined,
    });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      progress: mockProgress(),
    });

    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
  });

  it('uploads empty file (0 bytes) correctly', async () => {
    fs.writeFileSync(path.join(tmpDir, 'empty.txt'), '');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      progress: mockProgress(),
    });

    const putCalls = s3Mock.commandCalls(PutObjectCommand);
    expect(putCalls).toHaveLength(1);
    const putCall = putCalls[0];
    if (!putCall) throw new Error('Expected PutObjectCommand call');
    expect(putCall.args[0].input.Key).toBe('empty.txt');
  });

  it('multipartThreshold 0 forces streaming path for small file', async () => {
    fs.writeFileSync(path.join(tmpDir, 'tiny.txt'), 'hello');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      multipartThreshold: 0,
      partSize: 5 * 1024 * 1024,
      progress: mockProgress(),
    });

    // Upload class uses PutObjectCommand for files < partSize even with streaming body
    const putCalls = s3Mock.commandCalls(PutObjectCommand);
    expect(putCalls).toHaveLength(1);
    const putCall = putCalls[0];
    if (!putCall) throw new Error('Expected PutObjectCommand call');
    // ContentLength is set when streaming path is used (threshold: 0 forces it)
    expect(putCall.args[0].input.ContentLength).toBe(5);
  });

  it('s3Params cannot override critical fields like Bucket or Key', async () => {
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'data');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    s3Mock.on(PutObjectCommand).resolves({});

    const client = createTestS3Client();
    await uploadDirectory({
      s3Client: client,
      localDir: tmpDir,
      bucket: TEST_BUCKET,
      prefix: '',
      acl: 'private',
      deleteRemoved: false,
      params: [
        {
          glob: '*.txt',
          params: { Bucket: 'malicious-bucket', Key: 'malicious-key' },
        },
      ],
      progress: mockProgress(),
    });

    const putCalls = s3Mock.commandCalls(PutObjectCommand);
    expect(putCalls).toHaveLength(1);
    const putCall = putCalls[0];
    if (!putCall) throw new Error('Expected PutObjectCommand call');
    expect(putCall.args[0].input.Bucket).toBe(TEST_BUCKET);
    expect(putCall.args[0].input.Key).toBe('file.txt');
  });

  it('throws when file exceeds maximum S3 object size', async () => {
    fs.writeFileSync(path.join(tmpDir, 'huge.txt'), 'data');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });

    // Capture the original before spying to avoid infinite recursion
    const originalOpen = fs.promises.open;
    const openSpy = vi.spyOn(fs.promises, 'open');
    openSpy.mockImplementation(async (...args) => {
      const fh = await originalOpen.call(
        fs.promises,
        ...(args as Parameters<typeof fs.promises.open>),
      );
      const originalStat = fh.stat.bind(fh);
      (fh.stat as unknown) = async () => {
        const realStat = await originalStat();
        return { ...realStat, size: 50 * 1024 * 1024 * 1024 * 1024 }; // 50 TiB
      };
      return fh;
    });

    const client = createTestS3Client();
    await expect(
      uploadDirectory({
        s3Client: client,
        localDir: tmpDir,
        bucket: TEST_BUCKET,
        prefix: '',
        acl: 'private',
        deleteRemoved: false,
        progress: mockProgress(),
      }),
    ).rejects.toThrow('exceeds the maximum S3 object size');

    openSpy.mockRestore();
  });

  it('throws when file requires too many parts', async () => {
    fs.writeFileSync(path.join(tmpDir, 'big.txt'), 'data');

    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });

    // Capture the original before spying to avoid infinite recursion
    const originalOpen = fs.promises.open;
    const openSpy = vi.spyOn(fs.promises, 'open');
    openSpy.mockImplementation(async (...args) => {
      const fh = await originalOpen.call(
        fs.promises,
        ...(args as Parameters<typeof fs.promises.open>),
      );
      const originalStat = fh.stat.bind(fh);
      (fh.stat as unknown) = async () => {
        const realStat = await originalStat();
        return { ...realStat, size: 10_001 * 5 * 1024 * 1024 }; // exceeds 10,000 parts at 5MB
      };
      return fh;
    });

    const client = createTestS3Client();
    await expect(
      uploadDirectory({
        s3Client: client,
        localDir: tmpDir,
        bucket: TEST_BUCKET,
        prefix: '',
        acl: 'private',
        deleteRemoved: false,
        partSize: 5 * 1024 * 1024,
        progress: mockProgress(),
      }),
    ).rejects.toThrow('exceeding the S3 limit of 10000 parts');

    openSpy.mockRestore();
  });

  describe('options of unchanged files', () => {
    const content = 'content';
    const httpError = (httpStatusCode?: number) =>
      Object.assign(new Error('UnknownError'), {
        $metadata: { httpStatusCode },
      });
    const NO_CACHE = [{ glob: '*', params: { CacheControl: 'no-cache' } }];

    function sync(
      overrides: Partial<Parameters<typeof uploadDirectory>[0]> = {},
    ) {
      return uploadDirectory({
        s3Client: createTestS3Client(),
        localDir: tmpDir,
        bucket: TEST_BUCKET,
        prefix: '',
        deleteRemoved: true,
        progress: mockProgress(),
        ...overrides,
      });
    }

    const puts = () =>
      s3Mock.commandCalls(PutObjectCommand).map((call) => call.args[0].input);
    const copies = () =>
      s3Mock.commandCalls(CopyObjectCommand).map((call) => call.args[0].input);

    function setRemote(ETag = md5Etag(content)): void {
      s3Mock
        .on(ListObjectsV2Command)
        .resolves({ Contents: [{ Key: 'a.html', ETag }] });
    }

    beforeEach(() => {
      fs.writeFileSync(path.join(tmpDir, 'a.html'), content);
      s3Mock.on(PutObjectCommand).resolves({});
      s3Mock.on(ListObjectsV2Command).resolves({ Contents: [] });
    });

    it('sends no ACL and no config hash when nothing is configured', async () => {
      await sync();

      expect(puts()[0]).not.toHaveProperty('ACL');
      expect(puts()[0]?.Metadata).toEqual({ 'content-md5': md5Etag(content) });
    });

    it('applies new options with a copy, and only once', async () => {
      setRemote();

      await sync({ params: NO_CACHE, acl: 'public-read' });

      expect(puts()).toEqual([]);
      expect(copies()).toHaveLength(1);
      expect(copies()[0]).toMatchObject({
        Key: 'a.html',
        ACL: 'public-read',
        CacheControl: 'no-cache',
        ContentType: 'text/html',
      });

      const Metadata = copies()[0]?.Metadata;
      s3Mock.on(HeadObjectCommand).resolves({ Metadata });
      await sync({ params: NO_CACHE, acl: 'public-read' });
      expect(copies()).toHaveLength(1);
    });

    it('stores the same hash when it uploads', async () => {
      await sync({ params: NO_CACHE });
      setRemote();
      s3Mock.on(HeadObjectCommand).resolves({ Metadata: puts()[0]?.Metadata });

      await sync({ params: NO_CACHE });

      expect(copies()).toEqual([]);
      expect(puts()).toHaveLength(1);
    });

    it('makes a file private again when acl is removed', async () => {
      setRemote();
      s3Mock.on(HeadObjectCommand).resolves({
        Metadata: { 's3-ferry-config': 'hash-of-public-read' },
      });

      await sync();

      // S3 gives a copy the default private ACL when none is sent
      expect(copies()).toHaveLength(1);
      expect(copies()[0]).not.toHaveProperty('ACL');
    });

    it('leaves files that never had options alone', async () => {
      setRemote();
      s3Mock.on(HeadObjectCommand).resolves({ Metadata: { other: 'tool' } });

      await sync();

      expect(copies()).toEqual([]);
      expect(puts()).toEqual([]);
    });

    // A new upload would delete their tags and change their storage class
    it('keeps unchanged files, with one warning, when the metadata cannot be read', async () => {
      fs.writeFileSync(path.join(tmpDir, 'b.html'), content);
      s3Mock.on(ListObjectsV2Command).resolves({
        Contents: ['a.html', 'b.html'].map((Key) => ({
          Key,
          ETag: md5Etag(content),
        })),
      });
      s3Mock.on(HeadObjectCommand).rejects(httpError(403));
      const log = { error: vi.fn(), warning: vi.fn() };

      await sync({ log });

      expect(puts()).toEqual([]);
      expect(copies()).toEqual([]);
      expect(log.warning).toHaveBeenCalledTimes(1);
      expect(log.warning).toHaveBeenCalledWith(
        expect.stringMatching(/options of 2 files.*s3:GetObject.*a\.html/),
      );
    });

    // Otherwise the deploy would succeed and leave the file public
    it('uploads again when options are configured and the metadata cannot be read', async () => {
      setRemote();
      s3Mock.on(HeadObjectCommand).rejects(httpError(403));
      const log = { error: vi.fn(), warning: vi.fn() };

      await sync({ log, acl: 'private' });

      expect(puts()[0]?.ACL).toBe('private');
      expect(log.warning).toHaveBeenCalledWith(
        expect.stringMatching(/Uploaded 1 files.*s3:GetObject/),
      );
    });

    it('keeps the storage class when the metadata cannot be read', async () => {
      s3Mock.on(ListObjectsV2Command).resolves({
        Contents: [
          {
            Key: 'a.html',
            ETag: md5Etag(content),
            StorageClass: 'STANDARD_IA',
          },
        ],
      });
      s3Mock.on(HeadObjectCommand).rejects(httpError(403));

      await sync({ acl: 'private' });

      expect(puts()[0]?.StorageClass).toBe('STANDARD_IA');
    });

    it('leaves archived files alone when the metadata cannot be read', async () => {
      s3Mock.on(ListObjectsV2Command).resolves({
        Contents: [
          { Key: 'a.html', ETag: md5Etag(content), StorageClass: 'GLACIER' },
        ],
      });
      s3Mock.on(HeadObjectCommand).rejects(httpError(403));
      const log = { error: vi.fn(), warning: vi.fn() };

      await sync({ log, acl: 'private' });

      expect(puts()).toEqual([]);
      expect(log.warning).toHaveBeenCalledWith(
        expect.stringMatching(/ACL.*archived.*s3:GetObject.*a\.html/),
      );
    });

    // A new upload would delete the tags of files that did not change
    it.each([
      [503, 'S3 answered with status 503'],
      [undefined, 'UnknownError'],
    ])(
      'fails without changes when S3 answers with status %s',
      async (status, reason) => {
        setRemote();
        s3Mock.on(HeadObjectCommand).rejects(httpError(status));

        await expect(sync({ acl: 'private' })).rejects.toThrow(
          `Cannot read the metadata of my-bucket/a.html: ${reason}`,
        );

        expect(puts()).toEqual([]);
        expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
      },
    );

    it('uploads a file that was deleted during the sync', async () => {
      setRemote();
      s3Mock.on(HeadObjectCommand).rejects(httpError(404));
      const log = { error: vi.fn(), warning: vi.fn() };

      await sync({ log });

      expect(puts()).toHaveLength(1);
      expect(log.warning).not.toHaveBeenCalled();
    });

    it('uploads again, with a warning, when the content cannot be compared', async () => {
      setRemote('"multipart-2"');
      s3Mock.on(HeadObjectCommand).rejects(httpError(403));
      const log = { error: vi.fn(), warning: vi.fn() };

      await sync({ log });

      expect(puts()).toHaveLength(1);
      expect(log.warning).toHaveBeenCalledWith(
        expect.stringMatching(/Uploaded 1 files.*s3:GetObject.*a\.html/),
      );
    });

    // Their ETag is not the MD5 of the content
    it.each([
      ['aws:kms', md5Etag(content), 0],
      ['aws:kms:dsse', md5Etag(content), 0],
      ['aws:kms', md5Etag('old'), 1],
      // Here the ETag can be trusted, and it says that the content changed
      ['AES256', md5Etag(content), 1],
    ] as const)(
      'compares the stored hash with %s encryption (%s): %i uploads',
      async (ServerSideEncryption, md5, uploads) => {
        setRemote('"0123456789abcdef0123456789abcdef"');
        s3Mock.on(HeadObjectCommand).resolves({
          ServerSideEncryption,
          Metadata: { 'content-md5': md5 },
        });

        await sync();

        expect(puts()).toHaveLength(uploads);
      },
    );

    it('uploads files that are too large to copy', async () => {
      setRemote();
      s3Mock.on(HeadObjectCommand).resolves({
        ContentLength: 5 * 1024 ** 3 + 1,
        StorageClass: 'STANDARD_IA',
      });

      await sync({ params: NO_CACHE });

      expect(copies()).toEqual([]);
      expect(puts()).toHaveLength(1);
      expect(puts()[0]?.StorageClass).toBe('STANDARD_IA');
    });

    // A new upload would delete their tags
    it('leaves archived files alone and warns about them', async () => {
      setRemote();
      s3Mock.on(HeadObjectCommand).resolves({ StorageClass: 'GLACIER' });
      const log = { error: vi.fn(), warning: vi.fn() };

      await sync({ params: NO_CACHE, log });

      expect(copies()).toEqual([]);
      expect(puts()).toEqual([]);
      expect(log.warning).toHaveBeenCalledWith(
        expect.stringMatching(/ACL.*archived.*public.*a\.html/),
      );
    });

    it('keeps the storage class of a copied file', async () => {
      setRemote();
      s3Mock.on(HeadObjectCommand).resolves({ StorageClass: 'GLACIER_IR' });

      await sync({ params: NO_CACHE });

      expect(copies()[0]?.StorageClass).toBe('GLACIER_IR');
    });

    it('warns about patterns that match no file', async () => {
      const log = { error: vi.fn(), warning: vi.fn() };

      await sync({
        log,
        params: [...NO_CACHE, { glob: 'private', params: {} }],
      });

      expect(log.warning).toHaveBeenCalledTimes(1);
      expect(log.warning).toHaveBeenCalledWith(
        expect.stringMatching(/match no file.*private/),
      );
    });

    it('does not delete a file of another stage that this build lacks', async () => {
      s3Mock.on(DeleteObjectsCommand).resolves({});
      s3Mock.on(ListObjectsV2Command).resolves({
        Contents: ['config.prod.json', 'old.js'].map((Key) => ({
          Key,
          ETag: '"old"',
        })),
      });
      const log = { error: vi.fn(), warning: vi.fn() };

      await sync({
        log,
        stage: 'dev',
        params: [{ glob: '*.prod.json', params: { OnlyForStage: 'prod' } }],
      });

      expect(
        s3Mock
          .commandCalls(DeleteObjectsCommand)
          .flatMap((call) => call.args[0].input.Delete?.Objects),
      ).toEqual([{ Key: 'old.js' }]);
      expect(log.warning).toHaveBeenCalledWith(
        expect.stringMatching(/another stage.*config\.prod\.json/),
      );
    });

    it('never touches the remote file of another stage', async () => {
      setRemote('"other"');
      const log = { error: vi.fn(), warning: vi.fn() };

      await sync({
        log,
        stage: 'dev',
        params: [{ glob: '*', params: { OnlyForStage: 'prod' } }],
      });

      expect(copies()).toEqual([]);
      expect(puts()).toEqual([]);
      expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
      expect(log.warning).toHaveBeenCalledWith(
        expect.stringMatching(/another stage.*a\.html/),
      );
    });
  });
});
