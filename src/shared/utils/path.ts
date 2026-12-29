import path from 'node:path';

const PATH_SEP_RE = new RegExp(`\\${path.sep}`, 'g');

export function toS3Path(osPath: string): string {
  return osPath.replace(PATH_SEP_RE, '/');
}

/**
 * Removes `./` and repeated slashes from a pattern. They usually come from an
 * empty variable, and the pattern would match nothing. `./a` becomes `/a`.
 */
export function normalizePattern(pattern: string): string {
  return pattern.replace(/(^|\/)(\.?\/)+/g, '/');
}

export function isSameOrNested(first: string, second: string): boolean {
  return isInside(first, second) || isInside(second, first);
}

export function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  // Absolute when the paths are on different Windows drives
  return relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative);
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
