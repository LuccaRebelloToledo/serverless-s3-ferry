import fs from 'node:fs';
import path from 'node:path';
import type { ErrorLogger } from '@shared';
import { createExcludeMatcher, createOutsideExcludeMatcher } from './exclude';
import { isInside, toS3Path } from './path';

// Unlike realpathSync, it follows links as the system does when a file is
// opened, and returns names with the letter case they have on disk
const realpath = fs.realpathSync.native;

interface ScanLocalFilesOptions {
  dir: string;
  exclude?: string[];
  /** Absolute paths outside `dir` that links may point to */
  allowedLinkTargets?: string[];
}

export interface LocalFiles {
  files: string[];
  /** Files and directories that exist, or should, but can't be read */
  unreadable: string[];
  /** Explains each link that can't be followed */
  rejectedLinks: string[];
  /**
   * Paths left out because of where a link ends, relative to `dir` with `/`.
   * Their own names don't match `exclude`.
   */
  hidden: string[];
}

export function scanLocalFiles(options: ScanLocalFilesOptions): LocalFiles {
  const { dir, exclude = [], allowedLinkTargets = [] } = options;
  const result: LocalFiles = {
    files: [],
    unreadable: [],
    rejectedLinks: [],
    hidden: [],
  };
  const isExcluded = createExcludeMatcher(exclude);
  const isExcludedOutside = createOutsideExcludeMatcher(exclude);
  const realDir = realpath(dir);
  const allowedRoots = allowedLinkTargets
    .filter((target) => fs.existsSync(target))
    .map((target) => realpath(target));

  // Real paths of what `exclude` leaves out by its path through a link. Another
  // link can reach them by a different path
  const excludedRealPaths: string[] = [];
  const linkedFiles: { fullPath: string; realPath: string }[] = [];

  // `parents` holds the real paths of the directories being listed
  function visit(
    current: string,
    realCurrent: string,
    parents: string[],
    viaLink: boolean,
  ): void {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      const relativePath = toS3Path(path.relative(dir, fullPath));
      const isDirectory = entry.isSymbolicLink()
        ? isLinkToDirectory(fullPath)
        : entry.isDirectory();
      const suffix = isDirectory ? '/' : '';
      if (isExcluded(relativePath + suffix)) {
        if (viaLink && !entry.isSymbolicLink()) {
          excludedRealPaths.push(path.join(realCurrent, entry.name));
        }
        continue;
      }

      try {
        const realPath = realpath(fullPath);

        // A name reached through a link says nothing about the real file
        if (viaLink || entry.isSymbolicLink()) {
          const root = [realDir, ...allowedRoots].find((allowed) =>
            isInside(allowed, realPath),
          );
          if (!root) {
            result.rejectedLinks.push(
              `'${fullPath}' links to '${realPath}', outside localDir. If its content can be published, add that folder to allowedLinkTargets`,
            );
            continue;
          }
          const realRelative = toS3Path(path.relative(root, realPath));
          const matches = root === realDir ? isExcluded : isExcludedOutside;
          if (realRelative && matches(realRelative + suffix)) {
            result.hidden.push(relativePath);
            continue;
          }
          if (parents.includes(realPath)) {
            result.rejectedLinks.push(
              `'${fullPath}' links to a folder that contains it`,
            );
            continue;
          }
        }

        if (isDirectory) {
          fs.accessSync(realPath, fs.constants.X_OK);
          visit(
            fullPath,
            realPath,
            [...parents, realPath],
            viaLink || entry.isSymbolicLink(),
          );
        } else {
          fs.accessSync(realPath, fs.constants.R_OK);
          // Pipes, sockets and devices can't be uploaded
          const isFile = fs.statSync(realPath).isFile();
          if (!isFile) {
            result.unreadable.push(fullPath);
          } else if (viaLink || entry.isSymbolicLink()) {
            linkedFiles.push({ fullPath, realPath });
          } else {
            result.files.push(fullPath);
          }
        }
      } catch {
        result.unreadable.push(fullPath);
      }
    }
  }

  visit(dir, realDir, [realDir], false);

  for (const { fullPath, realPath } of linkedFiles) {
    if (excludedRealPaths.some((excluded) => isInside(excluded, realPath))) {
      result.hidden.push(toS3Path(path.relative(dir, fullPath)));
    } else {
      result.files.push(fullPath);
    }
  }
  return result;
}

function isLinkToDirectory(link: string): boolean {
  try {
    return fs.statSync(link).isDirectory();
  } catch {
    // Broken links are reported when they are read
    return false;
  }
}

interface GetLocalFilesOptions {
  dir: string;
  log?: ErrorLogger;
}

export function getLocalFiles(options: GetLocalFilesOptions): string[] {
  const { dir, log } = options;
  if (!isReadableDirectory(dir)) {
    log?.error(`The directory ${dir} does not exist or cannot be read.`);
    return [];
  }

  const { files, unreadable, rejectedLinks } = scanLocalFiles({ dir });
  for (const file of unreadable) {
    log?.error(`The file ${file} cannot be read.`);
  }
  for (const problem of rejectedLinks) {
    log?.error(problem);
  }
  return files;
}

export function isReadableDirectory(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK);
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}
