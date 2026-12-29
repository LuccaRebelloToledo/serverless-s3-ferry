import type { ObjectCannedACL } from '@aws-sdk/client-s3';

/** Options of the S3 upload request, as written in serverless.yml */
export type ObjectParams = Record<string, unknown>;

export interface S3Object {
  Key: string;
  ETag?: string;
  Size?: number;
}

export interface UploadDirOptions {
  localDir: string;
  bucket: string;
  prefix: string;
  acl?: ObjectCannedACL;
  deleteRemoved: boolean;
  defaultContentType?: string;
  params?: ParamMatcher[];
  maxConcurrency?: number;
  multipartThreshold?: number;
  partSize?: number;
  queueSize?: number;
}

export interface ParamMatcher {
  glob: string;
  params: ObjectParams;
}

export interface Tag {
  Key: string;
  Value: string;
}
