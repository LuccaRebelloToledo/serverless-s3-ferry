import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExcludeMatcher } from './exclude';
import { getLocalFiles, scanLocalFiles } from './files';

describe('local files', () => {
  let root: string;
  let dir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'files-test-'));
    dir = path.join(root, 'dist');
    fs.mkdirSync(dir);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(file: string): string {
    const fullPath = path.join(root, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, file);
    return fullPath;
  }

  function link(target: string, name: string): void {
    fs.symlinkSync(target, path.join(dir, name));
  }

  function scan(options: Partial<Parameters<typeof scanLocalFiles>[0]> = {}) {
    const { files, unreadable } = scanLocalFiles({ dir, ...options });
    const relative = (file: string) => path.relative(dir, file);
    return {
      files: files.map(relative).sort(),
      unreadable: unreadable.map(relative).sort(),
    };
  }

  it('lists files recursively', () => {
    write('dist/a.txt');
    write('dist/sub/b.txt');

    expect(scan()).toEqual({ files: ['a.txt', 'sub/b.txt'], unreadable: [] });
  });

  it('leaves out excluded files and does not enter excluded directories', () => {
    write('dist/index.html');
    write('dist/.env');
    write('dist/.git/config');
    fs.chmodSync(path.join(dir, '.git'), 0o000);

    try {
      expect(scan()).toEqual({ files: ['index.html'], unreadable: [] });
    } finally {
      fs.chmodSync(path.join(dir, '.git'), 0o755);
    }
  });

  it('leaves out an excluded link without checking where it ends', () => {
    write('dist/index.html');
    link('/etc', 'config');

    const isExcluded = createExcludeMatcher(['config/']);

    expect(scan({ isExcluded }).files).toEqual(['index.html']);
  });

  it('reports a pipe as unreadable, because opening it would hang', () => {
    execFileSync('mkfifo', [path.join(dir, 'pipe')]);

    expect(scan()).toEqual({ files: [], unreadable: ['pipe'] });
  });

  it('reports files and directories that cannot be read', () => {
    write('dist/index.html');
    fs.chmodSync(write('dist/secret.txt'), 0o000);
    write('dist/private/a.txt');
    fs.chmodSync(path.join(dir, 'private'), 0o000);

    try {
      expect(scan()).toEqual({
        files: ['index.html'],
        unreadable: ['private', 'secret.txt'],
      });
    } finally {
      fs.chmodSync(path.join(dir, 'private'), 0o755);
    }
  });

  it('follows links that stay inside the directory', () => {
    write('dist/real.txt');
    write('dist/folder/a.txt');
    link('real.txt', 'link.txt');
    link('folder', 'linked-folder');

    expect(scan().files).toEqual([
      'folder/a.txt',
      'link.txt',
      'linked-folder/a.txt',
      'real.txt',
    ]);
  });

  it('works when the directory itself is a link', () => {
    write('build/index.html');
    fs.rmdirSync(dir);
    fs.symlinkSync(path.join(root, 'build'), dir);
    link('index.html', 'home.html');

    expect(scan().files).toEqual(['home.html', 'index.html']);
  });

  it('rejects a link that leaves the directory and says how to allow it', () => {
    write('shared/logo.svg');
    link('../shared', 'shared');

    expect(() => scan()).toThrow(
      `'${path.join(dir, 'shared')}' links to '${fs.realpathSync(path.join(root, 'shared'))}'`,
    );
    expect(() => scan()).toThrow('allowedLinkTargets');
  });

  it('follows links to allowed targets, but not to folders next to them', () => {
    write('shared/icons/logo.svg');
    write('shared-private/key.txt');
    const allowedLinkTargets = [path.join(root, 'shared')];
    link('../shared/icons', 'icons');

    expect(scan({ allowedLinkTargets }).files).toEqual(['icons/logo.svg']);

    link('../shared-private', 'private');
    expect(() => scan({ allowedLinkTargets })).toThrow('allowedLinkTargets');
  });

  it('ignores an allowed target that does not exist', () => {
    write('dist/index.html');

    expect(
      scan({ allowedLinkTargets: [path.join(root, 'missing')] }).files,
    ).toEqual(['index.html']);
  });

  it('leaves out links with an innocent name to an excluded file', () => {
    write('dist/.env');
    write('shared/.aws/credentials');
    link('.env', 'config.txt');
    link('../shared/.aws/credentials', 'data.txt');

    expect(
      scan({ allowedLinkTargets: [path.join(root, 'shared')] }).files,
    ).toEqual([]);
  });

  it('reports a broken link as unreadable', () => {
    link('missing.txt', 'broken.txt');

    expect(scan()).toEqual({ files: [], unreadable: ['broken.txt'] });
  });

  it('rejects a link to a folder that contains it', () => {
    write('dist/sub/a.txt');
    fs.symlinkSync(dir, path.join(dir, 'sub', 'loop'));

    expect(() => scan()).toThrow('links to a folder that contains it');
  });

  describe('getLocalFiles', () => {
    it('returns only the files and logs what cannot be read', () => {
      const file = write('dist/index.html');
      link('missing.txt', 'broken.txt');
      const log = { error: vi.fn(), warning: vi.fn() };

      expect(getLocalFiles({ dir, log })).toEqual([file]);
      expect(log.error).toHaveBeenCalledWith(
        expect.stringContaining('broken.txt'),
      );
    });

    it('returns an empty list for a directory that does not exist', () => {
      const log = { error: vi.fn(), warning: vi.fn() };

      expect(getLocalFiles({ dir: '/nonexistent/path', log })).toEqual([]);
      expect(log.error).toHaveBeenCalledWith(
        expect.stringContaining('/nonexistent/path'),
      );
    });
  });
});
