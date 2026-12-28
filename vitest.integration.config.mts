import { defineConfig } from 'vitest/config';

const endpoint = process.env['TEST_AWS_ENDPOINT'] ?? 'http://127.0.0.1:5055';

// These tests delete objects, so they must never reach a real AWS account.
// The SDK uses path-style URLs, which local servers need, for IP addresses.
if (new URL(endpoint).hostname !== '127.0.0.1') {
  throw new Error(`TEST_AWS_ENDPOINT must use 127.0.0.1, got ${endpoint}`);
}

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    fileParallelism: false,
    env: {
      AWS_ENDPOINT_URL: endpoint,
      AWS_ENDPOINT_URL_S3: endpoint,
      AWS_ENDPOINT_URL_CLOUDFORMATION: endpoint,
      AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'false',
      AWS_CONFIG_FILE: '/dev/null',
      AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
      AWS_ACCESS_KEY_ID: 'test',
      AWS_SECRET_ACCESS_KEY: 'test',
      AWS_REGION: 'us-east-1',
    },
  },
});
