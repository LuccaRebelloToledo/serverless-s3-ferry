import type { ObjectCannedACL } from '@aws-sdk/client-s3';
import type { S3Params } from './s3';

export interface RawS3FerryConfig {
  buckets?: RawBucketConfig[];
  endpoint?: string;
  noSync?: boolean | string;
  hooks?: string[];
  [key: string]: unknown;
}

export interface ParamEntry {
  [glob: string]: S3Params;
}

export interface BucketSyncConfig {
  bucketName?: string;
  bucketNameKey?: string;
  localDir: string;
  bucketPrefix: string;
  acl: ObjectCannedACL;
  enabled: boolean;
  exclude: string[];
  allowedLinkTargets: string[];
  deleteRemoved: boolean;
  defaultContentType?: string;
  preCommand?: string;
  preCommandTimeout: number;
  params: ParamEntry[];
  bucketTags?: S3Params;
  multipartThreshold?: number;
  partSize?: number;
  queueSize?: number;
  abortIncompleteMultipartUploadDays?: number | false;
}

export interface RawBucketConfig extends Partial<BucketSyncConfig> {
  [key: string]: unknown;
}
