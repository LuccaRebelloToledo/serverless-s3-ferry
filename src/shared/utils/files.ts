import fs from 'node:fs';
import path from 'node:path';
import { ConfigValidationError, type ErrorLogger } from '@shared';
import { createExcludeMatcher, type ExcludeMatcher } from './exclude';
import { isInside, toS3Path } from './path';

interface ScanLocalFilesOptions {
  dir: string;
  isExcluded?: ExcludeMatcher;
  /** Absolute paths outside `dir` that links may point to */
  allowedLinkTargets?: string[];
}

export interface LocalFiles {
  files: string[];
  /** Files and directories that exist, or should, but can't be read */
  unreadable: string[];
}

export function scanLocalFiles(options: ScanLocalFilesOptions): LocalFiles {
  const {
    dir,
    isExcluded = createExcludeMatcher(),
    allowedLinkTargets = [],
  } = options;
  const files: string[] = [];
  const unreadable: string[] = [];
  const realDir = fs.realpathSync(dir);
  const linkRoots = [
    realDir,
    ...allowedLinkTargets
      .filter(fs.existsSync)
      .map((target) => fs.realpathSync(target)),
  ];

  function isPathExcluded(root: string, target: string, isFile: boolean) {
    const relative = toS3Path(path.relative(root, target));
    return isExcluded(relative) || (!isFile && isExcluded(`${relative}/`));
  }

  // A link's own name says nothing about its content, so check where it ends
  function isTargetExcluded(link: string, target: string): boolean {
    const root = linkRoots.find((linkRoot) => isInside(linkRoot, target));
    if (!root) {
      throw new ConfigValidationError(
        `Invalid custom.s3Ferry: '${link}' links to '${target}', outside localDir. If its content can be published, add that folder to allowedLinkTargets`,
      );
    }
    return (
      target !== root &&
      isPathExcluded(root, target, fs.statSync(target).isFile())
    );
  }

  // `parents` holds the real paths of the directories being listed
  function visit(current: string, parents: string[]): void {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (isPathExcluded(dir, fullPath, entry.isFile())) continue;

      try {
        const realPath = fs.realpathSync(fullPath);
        if (entry.isSymbolicLink() && isTargetExcluded(fullPath, realPath)) {
          continue;
        }

        const stat = fs.statSync(realPath);
        if (stat.isDirectory()) {
          if (parents.includes(realPath)) {
            throw new ConfigValidationError(
              `Invalid custom.s3Ferry: '${fullPath}' links to a folder that contains it`,
            );
          }
          fs.accessSync(realPath, fs.constants.X_OK);
          visit(fullPath, [...parents, realPath]);
        } else {
          fs.accessSync(realPath, fs.constants.R_OK);
          // Pipes, sockets and devices can't be uploaded
          (stat.isFile() ? files : unreadable).push(fullPath);
        }
      } catch (err: unknown) {
        if (err instanceof ConfigValidationError) throw err;
        unreadable.push(fullPath);
      }
    }
  }

  visit(dir, [realDir]);
  return { files, unreadable };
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

  const { files, unreadable } = scanLocalFiles({ dir });
  for (const file of unreadable) {
    log?.error(`The file ${file} cannot be read.`);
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
