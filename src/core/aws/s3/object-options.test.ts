import type { ObjectParams } from '@shared';
import { describe, expect, it } from 'vitest';
import { buildMetadata, createObjectOptionsResolver } from './object-options';

type Rules = Record<string, ObjectParams>;

function resolve(
  file: string,
  rules: Rules = {},
  settings: Partial<Parameters<typeof createObjectOptionsResolver>[0]> = {},
) {
  const params = Object.entries(rules).map(([glob, value]) => ({
    glob,
    params: value,
  }));
  return createObjectOptionsResolver({ params, ...settings }).resolve(file);
}

const RULE = { CacheControl: 'no-cache' };
const matches = (file: string, glob: string) =>
  resolve(file, { [glob]: RULE })?.params['CacheControl'] === 'no-cache';

describe('createObjectOptionsResolver', () => {
  describe('patterns', () => {
    it.each([
      ['app.js', '*.js'],
      ['js/deep/app.js', '*.js'],
      ['docs/index.html', 'index.html'],
      ['js/app.css', '*.{js,css}'],
      ['index.html', '/index.html'],
      ['index.html', './index.html'],
      ['index.html', './/index.html'],
      ['js/app.js', 'js//*.js'],
      ['js/app.js', 'js/*.js'],
      ['js/deep/app.js', 'js/**/*.js'],
      ['app.js', '**/*.js'],
      ['.well-known/app.json', '*.json'],
      ['.config.json', '*.json'],
      ['!a.txt', '!a.txt'],
      ['#a.txt', '#a.txt'],
      ['private/deep/a.pdf', 'private/'],
      ['docs/private/a.pdf', 'private/'],
      ['private/a.pdf', '/private/'],
      ['docs/private/a.pdf', 'docs/private/'],
      // The same accented name in NFD and NFC
      ['cafe\u0301.txt', 'caf\u00e9.txt'],
    ])('matches %j with %j', (file, glob) => {
      expect(matches(file, glob)).toBe(true);
    });

    it.each([
      ['docs/index.html', '/index.html'],
      ['docs/index.html', './index.html'],
      ['other/js/app.js', 'js/*.js'],
      ['js/deep/app.js', 'js/*.js'],
      ['app.jsx', '*.js'],
      ['a.txt', '!b.txt'],
      ['docs/private/a.pdf', '/private/'],
      ['private.pdf', 'private/'],
    ])('does not match %j with %j', (file, glob) => {
      expect(matches(file, glob)).toBe(false);
    });
  });

  it('merges every rule that matches, and the last one wins', () => {
    expect(
      resolve('index.html', {
        '*.html': { CacheControl: 'no-cache', ContentLanguage: 'pt' },
        'index.html': { CacheControl: 'no-store' },
      })?.params,
    ).toEqual({
      CacheControl: 'no-store',
      ContentLanguage: 'pt',
      ContentType: 'text/html',
    });
  });

  it('lets params win over acl and the detected content type', () => {
    const settings = {
      acl: 'private',
      defaultContentType: 'text/plain',
    } as const;

    expect(resolve('a.html', {}, settings)?.params).toEqual({
      ACL: 'private',
      ContentType: 'text/html',
    });
    expect(
      resolve(
        'a.html',
        { '*': { ACL: 'public-read', ContentType: 'text/x-custom' } },
        settings,
      )?.params,
    ).toEqual({ ACL: 'public-read', ContentType: 'text/x-custom' });
  });

  it('sends no ACL when none is configured', () => {
    expect(resolve('a.html')?.params).not.toHaveProperty('ACL');
  });

  it('uses defaultContentType only for unknown extensions', () => {
    const settings = { defaultContentType: 'text/plain' };

    expect(resolve('a.zzz', {}, settings)?.params['ContentType']).toBe(
      'text/plain',
    );
    expect(resolve('a.css', {}, settings)?.params['ContentType']).toBe(
      'text/css',
    );
    expect(resolve('a.zzz')?.params['ContentType']).toBe(
      'application/octet-stream',
    );
  });

  // The mime package reads a bare name as an extension
  it('does not take the name of a file for its extension', () => {
    const settings = { defaultContentType: 'text/html' };

    expect(resolve('doc', {}, settings)?.params['ContentType']).toBe(
      'text/html',
    );
  });

  it('lists the patterns that matched no file', () => {
    const resolver = createObjectOptionsResolver({
      params: ['*.html', 'private', '*.zip'].map((glob) => ({
        glob,
        params: {},
      })),
    });
    resolver.resolve('index.html');
    resolver.resolve('private/a.pdf');

    expect(resolver.unusedPatterns()).toEqual(['private', '*.zip']);
  });

  it('drops empty values, so a later rule can remove an earlier one', () => {
    expect(
      resolve('a.html', { '*': RULE, '*.html': { CacheControl: null } })
        ?.params,
    ).toEqual({ ContentType: 'text/html' });
  });

  describe('OnlyForStage', () => {
    it('returns nothing for the files of another stage', () => {
      const rules = { '*.html': { OnlyForStage: 'prod' } };

      expect(resolve('a.html', rules, { stage: 'dev' })).toBeNull();
      expect(resolve('a.html', rules)).toBeNull();
      expect(resolve('a.css', rules, { stage: 'dev' })).not.toBeNull();
    });

    it('never sends it to S3', () => {
      const options = resolve(
        'a.html',
        { '*.html': { OnlyForStage: 'prod', ...RULE } },
        { stage: 'prod' },
      );

      expect(options?.params).toEqual({ ...RULE, ContentType: 'text/html' });
    });

    it('stays when a later rule does not set it', () => {
      const rules = { '*.html': { OnlyForStage: 'prod' }, '*': RULE };

      expect(resolve('a.html', rules, { stage: 'dev' })).toBeNull();
    });

    it('uses the last rule that sets it', () => {
      const rules = {
        '*': { OnlyForStage: 'prod' },
        'dev.html': { OnlyForStage: 'dev' },
      };

      expect(resolve('dev.html', rules, { stage: 'dev' })).not.toBeNull();
      expect(resolve('dev.html', rules, { stage: 'prod' })).toBeNull();
    });
  });

  describe('configHash', () => {
    const hash = (
      rules: Rules = {},
      settings: Parameters<typeof resolve>[2] = {},
      file = 'a.html',
    ) => resolve(file, rules, settings)?.configHash;

    it('is missing when nothing is configured for the file', () => {
      expect(hash()).toBeUndefined();
      expect(hash({ '*.css': RULE })).toBeUndefined();
      expect(hash({ '*': {} })).toBeUndefined();
      expect(
        hash({ '*': { OnlyForStage: 'dev' } }, { stage: 'dev' }),
      ).toBeUndefined();
      // The detected type wins, so this option changes nothing
      expect(hash({}, { defaultContentType: 'text/plain' })).toBeUndefined();
    });

    it('changes with every option that reaches S3', () => {
      const hashes = [
        hash({ '*': RULE }),
        hash({ '*': { CacheControl: 'no-store' } }),
        hash({ '*': { ...RULE, Metadata: { a: '1' } } }),
        hash({ '*': { ...RULE, Metadata: { a: '2' } } }),
        hash({}, { acl: 'public-read' }),
        hash({}, { acl: 'private' }),
        hash({}, { defaultContentType: 'text/plain' }, 'a.zzz'),
        hash({}, { defaultContentType: 'text/csv' }, 'a.zzz'),
      ];

      expect(hashes).not.toContain(undefined);
      expect(new Set(hashes).size).toBe(hashes.length);
    });

    it('does not depend on how the same options are written', () => {
      expect(hash({ '*': { ACL: 'private' } })).toBe(
        hash({}, { acl: 'private' }),
      );
      expect(hash({ '*': { ...RULE, Metadata: { a: '1', b: '2' } } })).toBe(
        hash({
          '*.html': { Metadata: { b: '2', a: '1' } },
          'a.html': RULE,
        }),
      );
    });
  });
});

describe('buildMetadata', () => {
  it('keeps the configured metadata next to its own', () => {
    const options = {
      params: { Metadata: { owner: 'web' } },
      configHash: 'abc',
    };

    expect(buildMetadata(options, '"md5"')).toEqual({
      owner: 'web',
      'content-md5': '"md5"',
      's3-ferry-config': 'abc',
    });
  });

  it('adds nothing that is not known', () => {
    expect(buildMetadata({ params: {} })).toEqual({});
  });
});
