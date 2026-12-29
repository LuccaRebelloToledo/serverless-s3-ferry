import { DEFAULT_EXCLUDE, normalizePattern, SECRET_FILES } from '@shared';
import { Minimatch } from 'minimatch';

export type ExcludeMatcher = (relativePath: string) => boolean;

interface Rule {
  matcher: Minimatch;
  allows: boolean;
  onlyDirectories: boolean;
}

// Git ignores patterns such as `./a` and `a//b`. Here that would publish the files
const normalize = (pattern: string) =>
  pattern.startsWith('!')
    ? `!${normalizePattern(pattern.slice(1))}`
    : normalizePattern(pattern);

// Same rules as .gitignore: the last matching pattern wins, `!` allows a path
// again unless its directory is left out, a pattern without a slash matches at
// any depth, and a trailing slash matches only directories
function parseRule(rawPattern: string, ignoreCase: boolean): Rule {
  const pattern = normalize(rawPattern);
  const allows = pattern.startsWith('!');
  const onlyDirectories = pattern.endsWith('/');
  // The same accented name can be stored in two forms, NFC and NFD
  const glob = pattern
    .normalize('NFC')
    .slice(allows ? 1 : 0, onlyDirectories ? -1 : undefined);
  const anchored = glob.includes('/');

  return {
    matcher: new Minimatch(anchored ? glob.replace(/^\//, '') : `**/${glob}`, {
      dot: true,
      nobrace: true,
      nocase: ignoreCase,
      nocomment: true,
      noext: true,
      nonegate: true,
    }),
    allows,
    onlyDirectories,
  };
}

function createMatcher(rules: Rule[]): ExcludeMatcher {
  return (relativePath) => {
    const segments = relativePath
      .normalize('NFC')
      .replace(/\/$/, '')
      .split('/');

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

// `.ENV` and `.env` are the same file on macOS and Windows
const parseBuiltIn = (pattern: string) => parseRule(pattern, true);

/**
 * Returns a function that tells whether a path is left out. Paths are relative
 * to localDir, or to bucketPrefix for remote files. They use `/`, and end with
 * it when they are directories.
 */
export function createExcludeMatcher(patterns: string[] = []): ExcludeMatcher {
  return createMatcher([
    ...DEFAULT_EXCLUDE.map(parseBuiltIn),
    ...patterns.map((pattern) => parseRule(pattern, false)),
  ]);
}

/**
 * Returns a function that sorts paths by how serious it is to publish them:
 * credentials, then `.git`, which can hold tokens, then everything else.
 */
export function createSeverityCompare(): (a: string, b: string) => number {
  const levels = [SECRET_FILES, ['.git']].map((patterns) =>
    createMatcher(patterns.map(parseBuiltIn)),
  );
  const getLevel = (file: string) => {
    const level = levels.findIndex((matches) => matches(file));
    return level === -1 ? levels.length : level;
  };
  return (first, second) => getLevel(first) - getLevel(second);
}

/**
 * Same, for files in the folders of allowedLinkTargets. Patterns that
 * start at the root describe localDir, so they don't apply there.
 */
export function createOutsideExcludeMatcher(
  patterns: string[],
): ExcludeMatcher {
  // Patterns that match in any folder start with `**` or have no folder path
  return createExcludeMatcher(
    patterns.filter((pattern) =>
      /^!?(\/?\*\*(\/|$)|[^/]+\/?$)/.test(normalize(pattern)),
    ),
  );
}
