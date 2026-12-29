import crypto from 'node:crypto';
import {
  type BucketLifecycleConfiguration,
  GetBucketLifecycleConfigurationCommand,
  type LifecycleRule,
  PutBucketLifecycleConfigurationCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import {
  S3_FERRY_LIFECYCLE_RULE_ID,
  S3_NO_SUCH_LIFECYCLE_CONFIGURATION,
  sendWithExpectedError,
} from '@shared';

interface EnsureAbortIncompleteMultipartUploadRuleOptions {
  s3Client: S3Client;
  bucket: string;
  prefix?: string;
  daysAfterInitiation: number;
}

export async function ensureAbortIncompleteMultipartUploadRule(
  options: EnsureAbortIncompleteMultipartUploadRuleOptions,
): Promise<void> {
  const { s3Client, bucket, prefix = '', daysAfterInitiation } = options;

  const data = await sendWithExpectedError(
    () =>
      s3Client.send(
        new GetBucketLifecycleConfigurationCommand({ Bucket: bucket }),
      ),
    S3_NO_SUCH_LIFECYCLE_CONFIGURATION,
  );
  const existingRules: LifecycleRule[] = data?.Rules ?? [];

  // Each entry of a bucket has its own prefix, and so its own rule
  const existingRuleIndex = existingRules.findIndex(
    (rule) =>
      rule.ID?.startsWith(S3_FERRY_LIFECYCLE_RULE_ID) &&
      rule.Filter?.Prefix === prefix,
  );
  const isIdTaken = existingRules.some(
    (rule) => rule.ID === S3_FERRY_LIFECYCLE_RULE_ID,
  );
  const newId = isIdTaken
    ? `${S3_FERRY_LIFECYCLE_RULE_ID}-${crypto.createHash('sha256').update(prefix).digest('hex').slice(0, 8)}`
    : S3_FERRY_LIFECYCLE_RULE_ID;

  const abortRule: LifecycleRule = {
    ID: existingRules[existingRuleIndex]?.ID ?? newId,
    Status: 'Enabled',
    Filter: { Prefix: prefix },
    AbortIncompleteMultipartUpload: {
      DaysAfterInitiation: daysAfterInitiation,
    },
  };

  if (existingRuleIndex >= 0) {
    existingRules[existingRuleIndex] = abortRule;
  } else {
    existingRules.push(abortRule);
  }

  const lifecycleConfig: BucketLifecycleConfiguration = {
    Rules: existingRules,
  };

  await s3Client.send(
    new PutBucketLifecycleConfigurationCommand({
      Bucket: bucket,
      LifecycleConfiguration: lifecycleConfig,
    }),
  );
}
