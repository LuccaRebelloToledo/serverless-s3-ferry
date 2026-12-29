import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    const { files, unreadable, rejectedLinks, hidden } = scanLocalFiles({
      dir,
      ...options,
    });
    const relative = (file: string) => path.relative(dir, file);
    return {
      files: files.map(relative).sort(),
      unreadable: unreadable.map(relative).sort(),
      rejectedLinks,
      hidden,
    };
  }

  it('lists files recursively', () => {
    write('dist/a.txt');
    write('dist/sub/b.txt');

    expect(scan()).toMatchObject({
      files: ['a.txt', 'sub/b.txt'],
      unreadable: [],
    });
  });

  it('leaves out excluded files and does not enter excluded directories', () => {
    write('dist/index.html');
    write('dist/.env');
    write('dist/.git/config');
    fs.chmodSync(path.join(dir, '.git'), 0o000);

    try {
      expect(scan()).toMatchObject({ files: ['index.html'], unreadable: [] });
    } finally {
      fs.chmodSync(path.join(dir, '.git'), 0o755);
    }
  });

  it('leaves out an excluded link without checking where it ends', () => {
    write('dist/index.html');
    link('/etc', 'config');

    expect(scan({ exclude: ['config/'] }).files).toEqual(['index.html']);
  });

  it('reports a pipe as unreadable, because opening it would hang', () => {
    execFileSync('mkfifo', [path.join(dir, 'pipe')]);

    expect(scan()).toMatchObject({ files: [], unreadable: ['pipe'] });
  });

  it('reports files and directories that cannot be read', () => {
    write('dist/index.html');
    fs.chmodSync(write('dist/secret.txt'), 0o000);
    write('dist/private/a.txt');
    fs.chmodSync(path.join(dir, 'private'), 0o000);

    try {
      expect(scan()).toMatchObject({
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
    write('dist/index.html');
    write('shared/logo.svg');
    link('../shared', 'shared');

    const { files, rejectedLinks } = scan();

    expect(files).toEqual(['index.html']);
    expect(rejectedLinks).toEqual([
      expect.stringMatching(
        new RegExp(
          `'${path.join(dir, 'shared')}' links to '.*/shared'.*allowedLinkTargets`,
        ),
      ),
    ]);
  });

  // Node resolves `..` in a link as text, but the system follows the link first
  it('rejects a link that reaches outside through another link', () => {
    write('secret.txt');
    write('dist/top/keep.txt');
    write('dist/a/b/secret.txt');
    fs.mkdirSync(path.join(dir, 'a/b/c'));
    fs.symlinkSync('../../../top', path.join(dir, 'a/b/c/up'));
    fs.symlinkSync('up/../../secret.txt', path.join(dir, 'a/b/c/x.txt'));
    expect(fs.readFileSync(path.join(dir, 'a/b/c/x.txt'), 'utf8')).toBe(
      'secret.txt',
    );

    const { files, rejectedLinks } = scan();

    expect(files).not.toContain('a/b/c/x.txt');
    expect(rejectedLinks).toHaveLength(1);
  });

  it('follows links to allowed targets, but not to folders next to them', () => {
    write('shared/icons/logo.svg');
    write('shared-private/key.txt');
    const allowedLinkTargets = [path.join(root, 'shared')];
    link('../shared/icons', 'icons');

    expect(scan({ allowedLinkTargets }).files).toEqual(['icons/logo.svg']);

    link('../shared-private', 'private');
    expect(scan({ allowedLinkTargets }).rejectedLinks).toHaveLength(1);
  });

  it('ignores an allowed target that does not exist', () => {
    write('dist/index.html');

    expect(
      scan({ allowedLinkTargets: [path.join(root, 'missing')] }).files,
    ).toEqual(['index.html']);
  });

  it('hides links with an innocent name to an excluded file', () => {
    write('dist/.env');
    write('dist/.aws/credentials');
    write('shared/.aws/credentials');
    link('.env', 'config.txt');
    link('.aws', 'folder');
    link('../shared/.aws/credentials', 'data.txt');

    const { files, hidden } = scan({
      allowedLinkTargets: [path.join(root, 'shared')],
    });

    expect(files).toEqual([]);
    expect(hidden.sort()).toEqual(['config.txt', 'data.txt', 'folder']);
  });

  it('hides an excluded folder reached through a link to its parent', () => {
    write('dist/drafts/private/a.txt');
    write('dist/drafts/public.txt');
    link('drafts', 'pub');

    const { files, hidden } = scan({ exclude: ['/drafts/private/'] });

    expect(files).toEqual(['drafts/public.txt', 'pub/public.txt']);
    expect(hidden).toEqual(['pub/private']);
  });

  it('does not apply patterns for localDir to the path of an allowed folder', () => {
    write('packages/ui/build/logo.svg');
    write('packages/ui/.env');
    write('packages/ui/.env.example');
    link('../packages/ui/build', 'ui');
    link('../packages/ui/.env', 'x.txt');
    link('../packages/ui', 'all');

    const { files, hidden } = scan({
      allowedLinkTargets: [path.join(root, 'packages')],
      exclude: ['/ui/build', '!/.env', '!.env.example'],
    });

    expect(files).toEqual([
      'all/.env.example',
      'all/build/logo.svg',
      'ui/logo.svg',
    ]);
    expect(hidden).toEqual(['x.txt']);
  });

  it('applies patterns without a folder to files in allowed folders', () => {
    write('shared/server.pem');
    write('shared/.env.production');
    write('shared/.env.example');
    link('../shared/server.pem', 'data.txt');
    link('../shared/.env.production', 'config.txt');
    link('../shared/.env.example', 'example.txt');

    const { files, hidden } = scan({
      allowedLinkTargets: [path.join(root, 'shared')],
      exclude: ['**/*.pem', '!.env.*', '.env.production'],
    });

    expect(files).toEqual(['example.txt']);
    expect(hidden.sort()).toEqual(['config.txt', 'data.txt']);
  });

  it.each([
    '*.pem',
    '**/*.pem',
    '/**/*.pem',
    '**/**/*.pem',
    'private/',
    '**/private/',
    '**/private/**',
    '**/private/*',
    '**/private/server.pem',
    '**',
    '/**',
  ])('applies %s to files in allowed folders', (pattern) => {
    write('shared/private/server.pem');
    link('../shared/private/server.pem', 'data.txt');

    // Allows the link's own name, so only the real path can match
    expect(
      scan({
        allowedLinkTargets: [path.join(root, 'shared')],
        exclude: [pattern, '!/data.txt'],
      }),
    ).toMatchObject({ files: [], hidden: ['data.txt'] });
  });

  it.each([
    [['packages', 'packages/ui/dist']],
    [['packages/ui/dist', 'packages']],
  ])('uses the most specific allowed folder of %j', (targets) => {
    write('packages/ui/dist/logo.svg');
    link('../packages/ui/dist', 'ui');

    expect(
      scan({
        allowedLinkTargets: targets.map((target) => path.join(root, target)),
        exclude: ['dist/'],
      }).files,
    ).toEqual(['ui/logo.svg']);
  });

  it('applies an exclusion under one link only to that link', () => {
    write('dist/v2/app.js');
    write('dist/v2/app.js.map');
    link('v2', 'latest');
    link('v2', 'stable');

    expect(scan({ exclude: ['/latest/*.map'] }).files).toEqual([
      'latest/app.js',
      'stable/app.js',
      'stable/app.js.map',
      'v2/app.js',
      'v2/app.js.map',
    ]);
  });

  it('keeps a folder when only a link to it is excluded', () => {
    write('packages/ui/logo.svg');
    link('../packages/ui', 'old');
    link('../packages/ui', 'ui');

    expect(
      scan({
        allowedLinkTargets: [path.join(root, 'packages')],
        exclude: ['/old/'],
      }).files,
    ).toEqual(['ui/logo.svg']);
  });

  it('applies a folder pattern to links by what they point to', () => {
    write('dist/docs.html');
    write('dist/folder/a.txt');
    link('docs.html', 'docs');
    link('folder', 'linked');

    expect(scan({ exclude: ['docs/', 'linked/'] }).files).toEqual([
      'docs',
      'docs.html',
      'folder/a.txt',
    ]);
  });

  it('reports a broken link as unreadable', () => {
    link('missing.txt', 'broken.txt');

    expect(scan()).toMatchObject({ files: [], unreadable: ['broken.txt'] });
  });

  it('reports a link to itself as unreadable', () => {
    link('loop', 'loop');

    expect(scan()).toMatchObject({ files: [], unreadable: ['loop'] });
  });

  it('rejects a link to a folder that contains it', () => {
    write('dist/sub/a.txt');
    fs.symlinkSync(dir, path.join(dir, 'sub', 'loop'));

    const { files, rejectedLinks } = scan();

    expect(files).toEqual(['sub/a.txt']);
    expect(rejectedLinks).toEqual([
      expect.stringContaining('links to a folder that contains it'),
    ]);
  });

  describe('getLocalFiles', () => {
    it('returns only the files and logs what cannot be read', () => {
      const file = write('dist/index.html');
      link('missing.txt', 'broken.txt');
      link('/etc', 'outside');
      const log = { error: vi.fn(), warning: vi.fn() };

      expect(getLocalFiles({ dir, log })).toEqual([file]);
      expect(log.error).toHaveBeenCalledWith(
        expect.stringContaining('broken.txt'),
      );
      expect(log.error).toHaveBeenCalledWith(
        expect.stringContaining('allowedLinkTargets'),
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
