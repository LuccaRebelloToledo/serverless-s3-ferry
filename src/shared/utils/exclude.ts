import { DEFAULT_EXCLUDE } from '@shared';
import { Minimatch } from 'minimatch';

export type ExcludeMatcher = (relativePath: string) => boolean;

interface Rule {
  matcher: Minimatch;
  allows: boolean;
  onlyDirectories: boolean;
}

// Same rules as .gitignore: the last matching pattern wins, `!` allows a path
// again unless its directory is left out, a pattern without a slash matches at
// any depth, and a trailing slash matches only directories
function parseRule(pattern: string): Rule {
  const allows = pattern.startsWith('!');
  const onlyDirectories = pattern.endsWith('/');
  const glob = pattern.slice(
    allows ? 1 : 0,
    onlyDirectories ? -1 : pattern.length,
  );
  const anchored = glob.includes('/');

  return {
    matcher: new Minimatch(anchored ? glob.replace(/^\//, '') : `**/${glob}`, {
      dot: true,
      nocomment: true,
      nonegate: true,
    }),
    allows,
    onlyDirectories,
  };
}

/**
 * Returns a function that tells whether a path is left out. Paths are relative
 * to localDir, or to bucketPrefix for remote files. They use `/`, and end with
 * it when they are directories.
 */
export function createExcludeMatcher(patterns: string[] = []): ExcludeMatcher {
  const rules = [...DEFAULT_EXCLUDE, ...patterns].map(parseRule);

  return (relativePath) => {
    const segments = relativePath.replace(/\/$/, '').split('/');

    return segments.some((_, index) => {
      const isDirectory =
        index < segments.length - 1 || relativePath.endsWith('/');
      const candidate = segments.slice(0, index + 1).join('/');
      const rule = rules.findLast(
        ({ matcher, onlyDirectories }) =>
          (isDirectory || !onlyDirectories) && matcher.match(candidate),
      );
      return rule !== undefined && !rule.allows;
    });
  };
}
