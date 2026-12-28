import {
  type AwsCredentials,
  type AwsProviderExtended,
  CREDENTIALS_LIFETIME_MS,
  DEFAULT_REGION,
  S3FerryError,
} from '@shared';

interface AwsClientOptions {
  region: string;
  credentials: AwsCredentials | (() => Promise<AwsCredentials>);
}

export function getAwsOptions(provider: AwsProviderExtended): AwsClientOptions {
  const region = provider.getRegion() || DEFAULT_REGION;
  const { accessKeyId, secretAccessKey, sessionToken } =
    provider.cachedCredentials ?? {};

  if (accessKeyId && secretAccessKey && sessionToken) {
    return {
      region,
      credentials: { accessKeyId, secretAccessKey, sessionToken },
    };
  }

  return { region, credentials: () => resolveCredentials(provider) };
}

// Serverless Framework v4 returns a promise of flat credentials. Older
// releases returned them synchronously under a `credentials` key.
async function resolveCredentials(
  provider: AwsProviderExtended,
): Promise<AwsCredentials> {
  const resolved = await provider.getCredentials();
  const { accessKeyId, secretAccessKey, sessionToken } = (resolved[
    'credentials'
  ] ?? resolved) as Partial<AwsCredentials>;

  // Without this error the SDK would use its default chain, which can belong
  // to a different account than the one the stack was deployed to
  if (!accessKeyId || !secretAccessKey) {
    throw new S3FerryError(
      'Serverless Framework did not return AWS credentials',
    );
  }

  return {
    accessKeyId,
    secretAccessKey,
    sessionToken,
    // Serverless omits the real expiration. Without one the SDK never asks
    // again, and a sync that outlives the session fails
    ...(sessionToken && {
      expiration: new Date(Date.now() + CREDENTIALS_LIFETIME_MS),
    }),
  };
}
