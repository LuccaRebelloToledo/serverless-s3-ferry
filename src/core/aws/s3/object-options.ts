import crypto from 'node:crypto';
import type { ObjectCannedACL } from '@aws-sdk/client-s3';
import {
  DEFAULT_CONTENT_TYPE,
  type ObjectParams,
  ONLY_FOR_STAGE_KEY,
  type ParamMatcher,
  S3_CONFIG_HASH_METADATA_KEY,
  S3_CONTENT_MD5_METADATA_KEY,
} from '@shared';
import mime from 'mime';
import { Minimatch } from 'minimatch';

export interface ObjectOptions {
  /** Options for the S3 request, such as ACL, ContentType and CacheControl */
  params: ObjectParams;
  /**
   * Summary of the configured options, stored in the object to tell whether
   * they changed. Missing when nothing is configured for the file.
   */
  configHash?: string;
}

interface ResolverSettings {
  acl?: ObjectCannedACL;
  defaultContentType?: string;
  params?: ParamMatcher[];
  stage?: string;
}

// Same rule as `exclude`: without a slash it matches in any folder
function createMatcher(glob: string): Minimatch {
  const pattern = glob.normalize('NFC');
  return new Minimatch(
    pattern.includes('/') ? pattern.replace(/^\.?\//, '') : `**/${pattern}`,
    { dot: true, nocomment: true, nonegate: true },
  );
}

/**
 * Returns a function that gives the options of a file, by its path in localDir
 * with `/`. The result is null when the file belongs to another stage.
 */
export function createObjectOptionsResolver(
  settings: ResolverSettings,
): (relativePath: string) => ObjectOptions | null {
  const { acl, defaultContentType, params = [], stage } = settings;
  const rules = params.map((rule) => ({
    matcher: createMatcher(rule.glob),
    params: rule.params,
  }));

  return (relativePath) => {
    const name = relativePath.normalize('NFC');
    const matching = rules.filter(({ matcher }) => matcher.match(name));
    const { [ONLY_FOR_STAGE_KEY]: onlyForStage, ...merged } = Object.assign(
      { ACL: acl },
      ...matching.map((rule) => rule.params),
    ) as ObjectParams;
    if (onlyForStage !== undefined && onlyForStage !== stage) return null;

    const detectedType = mime.getType(relativePath);
    if (!detectedType) merged['ContentType'] ??= defaultContentType;

    const configured = Object.fromEntries(
      Object.entries(merged).filter(([, value]) => value != null),
    );
    return {
      params: {
        ContentType: detectedType ?? DEFAULT_CONTENT_TYPE,
        ...configured,
      },
      configHash: hashConfig(configured),
    };
  };
}

function hashConfig(configured: ObjectParams): string | undefined {
  if (Object.keys(configured).length === 0) return undefined;

  return crypto
    .createHash('sha256')
    .update(JSON.stringify(sortKeys(configured)))
    .digest('hex')
    .slice(0, 32);
}

function sortKeys(params: object): unknown[] {
  return Object.entries(params)
    .sort(([first], [second]) => (first < second ? -1 : 1))
    .map(([key, value]) => [
      key,
      value?.constructor === Object ? sortKeys(value) : value,
    ]);
}

/** Metadata of an object: what is configured, and what the plugin needs */
export function buildMetadata(
  { params, configHash }: ObjectOptions,
  contentMD5?: string,
): Record<string, string> {
  return {
    ...(params['Metadata'] as Record<string, string> | undefined),
    ...(contentMD5 && { [S3_CONTENT_MD5_METADATA_KEY]: contentMD5 }),
    ...(configHash && { [S3_CONFIG_HASH_METADATA_KEY]: configHash }),
  };
}
