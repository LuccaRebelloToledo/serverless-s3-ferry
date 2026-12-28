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
    .map((target) => realpath(target))
    // The most specific folder first, when one contains another
    .sort((first, second) => second.length - first.length);

  // `parents` holds the real paths of the directories being listed
  function visit(current: string, parents: string[], viaLink: boolean): void {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      const relativePath = toS3Path(path.relative(dir, fullPath));
      const isDirectory = entry.isSymbolicLink()
        ? isLinkToDirectory(fullPath)
        : entry.isDirectory();
      const suffix = isDirectory ? '/' : '';
      if (isExcluded(relativePath + suffix)) continue;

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
            [...parents, realPath],
            viaLink || entry.isSymbolicLink(),
          );
        } else {
          fs.accessSync(realPath, fs.constants.R_OK);
          // Pipes, sockets and devices can't be uploaded
          const isFile = fs.statSync(realPath).isFile();
          (isFile ? result.files : result.unreadable).push(fullPath);
        }
      } catch {
        result.unreadable.push(fullPath);
      }
    }
  }

  visit(dir, [realDir], false);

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
