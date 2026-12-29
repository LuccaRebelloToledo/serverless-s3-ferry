import { S3Client, type S3ClientConfig } from '@aws-sdk/client-s3';
import { getAwsOptions } from '@core/aws/iam';
import {
  AWS_MAX_ATTEMPTS_DEFAULT,
  AWS_RETRY_MODE_ADAPTIVE,
  type AwsProviderExtended,
} from '@shared';

interface CreateS3ClientOptions {
  provider: AwsProviderExtended;
  endpoint?: string | null;
  offline?: boolean;
  /** Account ID. S3 refuses the requests if it doesn't own the bucket */
  expectedBucketOwner?: string;
}

export function createS3Client(options: CreateS3ClientOptions): S3Client {
  const awsOptions = getAwsOptions(options.provider);

  const config: S3ClientConfig = {
    region: awsOptions.region,
    credentials: awsOptions.credentials,
    retryMode: AWS_RETRY_MODE_ADAPTIVE,
    maxAttempts: AWS_MAX_ATTEMPTS_DEFAULT,
  };

  if (options.endpoint && options.offline) {
    config.endpoint = options.endpoint;
    config.forcePathStyle = true;
  }

  const client = new S3Client(config);
  if (options.expectedBucketOwner) {
    checkBucketOwner(client, options.expectedBucketOwner);
  }
  return client;
}

// In the client, because lib-storage builds some of its requests itself
function checkBucketOwner(client: S3Client, owner: string): void {
  client.middlewareStack.add(
    (next) => (args) => {
      const input: object = args.input;
      if (!('Bucket' in input)) return next(args);

      return next({
        ...args,
        input: {
          ...input,
          ExpectedBucketOwner: owner,
          ...('CopySource' in input && { ExpectedSourceBucketOwner: owner }),
        } as typeof args.input,
      });
    },
    { step: 'initialize', name: 's3FerryBucketOwner' },
  );
}
