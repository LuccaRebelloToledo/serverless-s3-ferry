import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CopyObjectCommand,
  HeadObjectCommand,
  ListBucketsCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import type { AwsProviderExtended } from '@shared';
import {
  mockAwsIam,
  mockProgress,
  mockProvider,
  TEST_ACCESS_KEY,
  TEST_ENDPOINT,
  TEST_REGION,
  TEST_SECRET_KEY,
} from '@shared/testing';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@core/aws/iam', () => mockAwsIam());

import { createS3Client } from './client';
import { uploadDirectory } from './upload';

describe('createS3Client', () => {
  it('creates client with endpoint and forcePathStyle when offline', () => {
    const client = createS3Client({
      provider: mockProvider() as unknown as AwsProviderExtended,
      endpoint: TEST_ENDPOINT,
      offline: true,
    });

    const config = client.config;
    expect(config.forcePathStyle).toBe(true);
  });

  it('creates client without forcePathStyle when no endpoint', () => {
    const client = createS3Client({
      provider: mockProvider() as unknown as AwsProviderExtended,
    });

    const config = client.config;
    expect(config.forcePathStyle).toBeFalsy();
  });

  it('creates client with correct region and credentials', async () => {
    const client = createS3Client({
      provider: mockProvider() as unknown as AwsProviderExtended,
    });

    const config = client.config;
    const region = await config.region();
    const credentials = await config.credentials();
    expect(region).toBe(TEST_REGION);
    expect(credentials.accessKeyId).toBe(TEST_ACCESS_KEY);
    expect(credentials.secretAccessKey).toBe(TEST_SECRET_KEY);
  });

  it('does not set forcePathStyle when endpoint exists but not offline', () => {
    const client = createS3Client({
      provider: mockProvider() as unknown as AwsProviderExtended,
      endpoint: TEST_ENDPOINT,
      offline: false,
    });

    const config = client.config;
    expect(config.forcePathStyle).toBeFalsy();
  });

  describe('expectedBucketOwner', () => {
    const OWNER = '111122223333';

    type Request = {
      method: string;
      query: Record<string, unknown>;
      headers: Record<string, string>;
    };

    // Below the SDK commands, to see what is really sent
    function record(
      client: S3Client,
      answer: (r: Request) => [number, string],
    ) {
      const requests: Request[] = [];
      client.config.requestHandler = {
        handle: async (request: Request) => {
          requests.push(request);
          const [statusCode, body] = answer(request);
          return {
            response: { statusCode, headers: {}, body: Buffer.from(body) },
          };
        },
      } as unknown as typeof client.config.requestHandler;
      return requests;
    }

    const create = (expectedBucketOwner?: string) =>
      createS3Client({
        provider: mockProvider() as unknown as AwsProviderExtended,
        expectedBucketOwner,
      });

    const HEADER = 'x-amz-expected-bucket-owner';
    const object = { Bucket: 'site', Key: 'a.txt' };

    it('is sent only when it is configured', async () => {
      const client = create();
      const requests = record(client, () => [200, '']);

      await client.send(new HeadObjectCommand(object));

      expect(requests[0]?.headers).not.toHaveProperty(HEADER);
    });

    it('is also checked for the source of a copy', async () => {
      const client = create(OWNER);
      const requests = record(client, () => [
        200,
        '<CopyObjectResult><ETag>"a"</ETag></CopyObjectResult>',
      ]);

      await client.send(
        new CopyObjectCommand({ ...object, CopySource: 'site/a.txt' }),
      );

      expect(requests[0]?.headers).toMatchObject({
        [HEADER]: OWNER,
        'x-amz-source-expected-bucket-owner': OWNER,
      });
    });

    it('is not sent in requests without a bucket', async () => {
      const client = create(OWNER);
      const requests = record(client, () => [
        200,
        '<ListAllMyBucketsResult></ListAllMyBucketsResult>',
      ]);

      await client.send(new ListBucketsCommand({}));

      expect(requests[0]?.headers).not.toHaveProperty(HEADER);
    });

    // lib-storage does not pass its own params to this request
    it('is sent in every request of an upload, also when it is aborted', async () => {
      const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-test-'));
      fs.writeFileSync(
        path.join(localDir, 'large.bin'),
        Buffer.alloc(6 * 1024 * 1024),
      );
      const client = create(OWNER);
      const requests = record(client, ({ method }) => {
        if (method === 'GET') {
          return [200, '<ListBucketResult></ListBucketResult>'];
        }
        if (method === 'POST') {
          return [
            200,
            '<InitiateMultipartUploadResult><UploadId>id</UploadId></InitiateMultipartUploadResult>',
          ];
        }
        if (method === 'PUT') {
          return [400, '<Error><Code>BadDigest</Code></Error>'];
        }
        return [204, ''];
      });

      try {
        await expect(
          uploadDirectory({
            s3Client: client,
            localDir,
            bucket: 'site',
            prefix: '',
            deleteRemoved: false,
            multipartThreshold: 0,
            partSize: 5 * 1024 * 1024,
            progress: mockProgress(),
          }),
        ).rejects.toThrow();
      } finally {
        fs.rmSync(localDir, { recursive: true, force: true });
      }

      expect(new Set(requests.map(({ method }) => method))).toEqual(
        new Set(['GET', 'POST', 'PUT', 'DELETE']),
      );
      for (const { headers } of requests) {
        expect(headers[HEADER]).toBe(OWNER);
      }
    });
  });
});
