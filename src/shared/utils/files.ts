import fs from 'node:fs';
import path from 'node:path';
import { ConfigValidationError, type ErrorLogger } from '@shared';

interface GetLocalFilesOptions {
  dir: string;
  log?: ErrorLogger;
}

export function getLocalFiles(options: GetLocalFilesOptions): string[] {
  const { dir, log } = options;
  // An empty list would make deleteRemoved delete every remote object
  if (!isReadableDirectory(dir)) {
    throw new ConfigValidationError(
      `Invalid custom.s3Ferry: localDir '${dir}' does not exist or is not a readable directory`,
    );
  }

  const files: string[] = [];
  collectFiles({ dir, files, log });
  return files;
}

function isReadableDirectory(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.R_OK);
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

interface CollectFilesOptions {
  dir: string;
  files: string[];
  log?: ErrorLogger;
}

function collectFiles(options: CollectFilesOptions): void {
  const { dir, files, log } = options;

  for (const file of fs.readdirSync(dir)) {
    const fullPath = path.join(dir, file);
    try {
      fs.accessSync(fullPath, fs.constants.R_OK);
    } catch {
      log?.error(`The file ${fullPath} does not exist.`);
      continue;
    }

    const stat = fs.lstatSync(fullPath);

    if (stat.isSymbolicLink()) {
      log?.warning(`Ignoring symbolic link: ${fullPath}`);
      continue;
    }

    if (stat.isDirectory()) {
      collectFiles({ dir: fullPath, files, log });
    } else {
      files.push(fullPath);
    }
  }
}
