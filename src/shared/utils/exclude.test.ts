import { describe, expect, it } from 'vitest';
import { createExcludeMatcher, createOutsideExcludeMatcher } from './exclude';

describe('createExcludeMatcher', () => {
  it.each([
    '.env',
    '.env.production',
    'config/.env',
    '.npmrc',
    '.git/config',
    'vendor/.git/HEAD',
    '.git',
    '.aws/credentials',
    '.ssh/id_rsa',
    'img/.DS_Store',
    '.ENV',
    '.Git/config',
  ])('excludes %s by default', (file) => {
    expect(createExcludeMatcher()(file)).toBe(true);
  });

  it.each([
    'index.html',
    '.well-known/security.txt',
    'env.js',
    'docs/git/index.html',
    '.github/readme.md',
    'aws/index.html',
  ])('keeps %s by default', (file) => {
    expect(createExcludeMatcher()(file)).toBe(false);
  });

  it.each([
    ['*.map', 'js/app.js.map', true],
    ['*.map', 'js/app.js', false],
    ['drafts/', 'blog/drafts/post.html', true],
    ['drafts/', 'drafts', false],
    ['/drafts', 'drafts/post.html', true],
    ['/drafts', 'blog/drafts/post.html', false],
    ['./drafts/', 'drafts/post.html', true],
    ['./drafts/', 'blog/drafts/post.html', false],
    ['./*.md', 'post.md', true],
    // Usually an empty variable
    ['.//drafts/', 'drafts/post.html', true],
    ['//drafts/', 'drafts/post.html', true],
    ['././drafts', 'drafts/post.html', true],
    ['blog//drafts/', 'blog/drafts/post.html', true],
    ['blog/./drafts/', 'blog/drafts/post.html', true],
    ['../drafts', 'drafts/post.html', false],
    ['blog/*.md', 'blog/post.md', true],
    ['blog/*.md', 'old/blog/post.md', false],
    ['blog/**', 'blog/a/b.html', true],
    ['*.md', '.notes.md', true],
    ['*.md', 'README.MD', false],
    ['*(1).pdf', 'report(1).pdf', true],
    ['note@(old).md', 'note@(old).md', true],
    ['{a,b}.txt', '{a,b}.txt', true],
    ['{a,b}.txt', 'a.txt', false],
  ])('applies the pattern %s to %s', (pattern, file, expected) => {
    expect(createExcludeMatcher([pattern])(file)).toBe(expected);
  });

  it('allows files again with a pattern that starts with ./', () => {
    const isExcluded = createExcludeMatcher(['*.txt', '!./a.txt']);

    expect(isExcluded('a.txt')).toBe(false);
    expect(isExcluded('b/a.txt')).toBe(true);
  });

  it('applies ./**/ in the folders of allowedLinkTargets, but not ./', () => {
    const isExcluded = createOutsideExcludeMatcher(['./**/private/*', './ui']);

    expect(isExcluded('a/private/b.txt')).toBe(true);
    expect(isExcluded('ui/b.txt')).toBe(false);
  });

  it('matches accented names stored in either Unicode form', () => {
    const composed = 'relat\u00f3rio.pdf';
    const decomposed = 'relato\u0301rio.pdf';

    expect(createExcludeMatcher([composed])(decomposed)).toBe(true);
    expect(createExcludeMatcher([decomposed])(composed)).toBe(true);
  });

  it('does not allow a file whose directory is excluded', () => {
    const isExcluded = createExcludeMatcher(['drafts/', '!public.html']);
    expect(isExcluded('drafts/public.html')).toBe(true);

    expect(createExcludeMatcher(['!.aws/'])('.aws/logo.svg')).toBe(false);
  });

  it('matches a directory by its trailing slash', () => {
    expect(createExcludeMatcher(['drafts/'])('drafts/')).toBe(true);
    expect(createExcludeMatcher(['drafts/'])('drafts')).toBe(false);
  });

  it('allows a file again with !, and the last match wins', () => {
    const isExcluded = createExcludeMatcher([
      '!.env.example',
      '*.map',
      '!vendor.js.map',
    ]);

    expect(isExcluded('.env.example')).toBe(false);
    expect(isExcluded('.env.production')).toBe(true);
    expect(isExcluded('vendor.js.map')).toBe(false);
    expect(isExcluded('app.js.map')).toBe(true);
    expect(createExcludeMatcher(['!a.txt', '*.txt'])('a.txt')).toBe(true);
  });
});
