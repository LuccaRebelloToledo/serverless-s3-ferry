import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { S3Client } from '@aws-sdk/client-s3';
import type { AwsProviderExtended } from '@shared';
import {
  mockProvider,
  TEST_ACCESS_KEY,
  TEST_REGION,
  TEST_SECRET_KEY,
} from '@shared/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAwsOptions } from './credentials';

describe('getAwsOptions', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('uses cachedCredentials when complete', () => {
    const provider = mockProvider({
      cachedCredentials: {
        accessKeyId: TEST_ACCESS_KEY,
        secretAccessKey: TEST_SECRET_KEY,
        sessionToken: 'ST',
      },
    });

    const result = getAwsOptions(provider as unknown as AwsProviderExtended);
    expect(result.credentials).toEqual({
      accessKeyId: TEST_ACCESS_KEY,
      secretAccessKey: TEST_SECRET_KEY,
      sessionToken: 'ST',
    });
    expect(result.region).toBe(TEST_REGION);
  });

  it('uses the credentials resolved by Serverless Framework v4 instead of the environment', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'ENV_KEY');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'ENV_SECRET');
    const provider = mockProvider({
      cachedCredentials: null,
      getCredentials: async () => ({
        accessKeyId: TEST_ACCESS_KEY,
        secretAccessKey: TEST_SECRET_KEY,
        sessionToken: 'ST',
        accountId: '123456789012',
      }),
    });

    const options = getAwsOptions(provider as unknown as AwsProviderExtended);
    const expected = {
      accessKeyId: TEST_ACCESS_KEY,
      secretAccessKey: TEST_SECRET_KEY,
      sessionToken: 'ST',
    };

    for (const client of [
      new S3Client(options),
      new CloudFormationClient(options),
    ]) {
      expect(await client.config.credentials()).toMatchObject(expected);
    }
  });

  it('asks Serverless again before temporary credentials get old', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const getCredentials = vi.fn(async () => ({
      accessKeyId: TEST_ACCESS_KEY,
      secretAccessKey: TEST_SECRET_KEY,
      sessionToken: 'ST',
    }));
    const client = new S3Client(
      getAwsOptions(
        mockProvider({ getCredentials }) as unknown as AwsProviderExtended,
      ),
    );

    await client.config.credentials();
    await client.config.credentials();
    expect(getCredentials).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(15 * 60 * 1000);
    await client.config.credentials();
    expect(getCredentials).toHaveBeenCalledTimes(2);
  });

  it('uses nested credentials when cachedCredentials is incomplete', async () => {
    const provider = mockProvider({
      cachedCredentials: { accessKeyId: TEST_ACCESS_KEY }, // missing secretAccessKey and sessionToken
      getCredentials: () => ({
        credentials: { accessKeyId: 'AK2', secretAccessKey: 'SK2' },
      }),
    });

    const { credentials } = getAwsOptions(
      provider as unknown as AwsProviderExtended,
    );
    const client = new S3Client({ region: TEST_REGION, credentials });

    expect(await client.config.credentials()).toMatchObject({
      accessKeyId: 'AK2',
      secretAccessKey: 'SK2',
    });
  });

  it('rejects instead of using other credentials when Serverless returns none', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'ENV_KEY');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'ENV_SECRET');

    const client = new S3Client(
      getAwsOptions(mockProvider() as unknown as AwsProviderExtended),
    );

    await expect(client.config.credentials()).rejects.toThrow(
      'Serverless Framework did not return AWS credentials',
    );
  });

  it('uses DEFAULT_REGION as fallback', () => {
    const provider = mockProvider({
      getRegion: () => '',
      getCredentials: () => ({}),
    });

    const result = getAwsOptions(provider as unknown as AwsProviderExtended);
    expect(result.region).toBe(TEST_REGION);
  });
});
