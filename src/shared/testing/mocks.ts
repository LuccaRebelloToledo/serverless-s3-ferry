import { S3Client } from '@aws-sdk/client-s3';
import type { AwsProviderExtended, Plugin } from '@shared';
import { vi } from 'vitest';
import {
  TEST_ACCESS_KEY,
  TEST_REGION,
  TEST_SECRET_KEY,
  TEST_STACK_NAME,
  TEST_STAGE,
} from './constants';

export function createTestS3Client(): S3Client {
  return new S3Client({ region: TEST_REGION });
}

type MockProvider = {
  cachedCredentials?: AwsProviderExtended['cachedCredentials'] | null;
  getRegion: () => string;
  getStage: () => string;
  getCredentials: () =>
    | Record<string, unknown>
    | Promise<Record<string, unknown>>;
  naming: { getStackName: () => string };
};

export function mockProvider(
  overrides: Partial<MockProvider> = {},
): MockProvider {
  return {
    getRegion: () => TEST_REGION,
    getStage: () => TEST_STAGE,
    getCredentials: () => ({}),
    cachedCredentials: undefined,
    naming: { getStackName: () => TEST_STACK_NAME },
    ...overrides,
  };
}

export function mockProgress(): Plugin.Progress {
  return {
    namespace: 'test',
    name: 'test',
    update: vi.fn(),
    info: vi.fn(),
    notice: vi.fn(),
    remove: vi.fn(),
  };
}

export function mockAwsIam() {
  return {
    getAwsOptions: () => ({
      region: TEST_REGION,
      credentials: {
        accessKeyId: TEST_ACCESS_KEY,
        secretAccessKey: TEST_SECRET_KEY,
      },
    }),
  };
}
