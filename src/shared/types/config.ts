import type { ObjectCannedACL } from '@aws-sdk/client-s3';
import type { ObjectParams, ParamMatcher } from './s3';

export interface RawS3FerryConfig {
  buckets?: RawBucketConfig[];
  endpoint?: string;
  noSync?: boolean | string;
  hooks?: string[];
  [key: string]: unknown;
}

export interface ParamEntry {
  [glob: string]: ObjectParams | null;
}

export interface BucketSyncConfig {
  bucketName?: string;
  bucketNameKey?: string;
  localDir: string;
  bucketPrefix: string;
  acl?: ObjectCannedACL;
  enabled: boolean;
  exclude: string[];
  allowedLinkTargets: string[];
  deleteRemoved: boolean;
  defaultContentType?: string;
  preCommand?: string;
  preCommandTimeout: number;
  params: ParamMatcher[];
  bucketTags?: Record<string, string>;
  multipartThreshold?: number;
  partSize?: number;
  queueSize?: number;
  abortIncompleteMultipartUploadDays?: number | false;
  expectedBucketOwner?: string;
}

export interface RawBucketConfig
  extends Partial<Omit<BucketSyncConfig, 'params'>> {
  params?: ParamEntry[];
  [key: string]: unknown;
}
