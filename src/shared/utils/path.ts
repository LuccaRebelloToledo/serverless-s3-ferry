import path from 'node:path';

const PATH_SEP_RE = new RegExp(`\\${path.sep}`, 'g');

export function toS3Path(osPath: string): string {
  return osPath.replace(PATH_SEP_RE, '/');
}

export function isSameOrNested(first: string, second: string): boolean {
  return isInside(first, second) || isInside(second, first);
}

function isInside(parent: string, child: string): boolean {
  return `${child}${path.sep}`.startsWith(`${parent}${path.sep}`);
}

/**
 * Encodes characters that S3 does not handle well in object keys.
 * Required because AWS SDK v3 does not auto-encode CopySource/Key parameters.
 */
export function encodeSpecialCharacters(filename: string): string {
  return filename
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}
