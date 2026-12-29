import {
  ConfigValidationError,
  getBucketConfigs,
  getCustomHooks,
  getEndpoint,
  getNoSync,
  parseBucketConfig,
  type RawBucketConfig,
} from '@shared';
import { describe, expect, it } from 'vitest';

describe('getBucketConfigs', () => {
  it('returns null when custom.s3Ferry is missing', () => {
    expect(getBucketConfigs(undefined)).toBeNull();
  });

  it('returns array input as-is', () => {
    const input = [{ bucketName: 'bucket-a', localDir: '.' }];
    expect(getBucketConfigs(input)).toBe(input);
  });

  it('extracts buckets from object config', () => {
    const buckets = [{ bucketName: 'bucket-a', localDir: '.' }];
    expect(getBucketConfigs({ buckets })).toBe(buckets);
  });

  it('returns null when object has no buckets', () => {
    expect(getBucketConfigs({ endpoint: 'http://localhost' })).toBeNull();
  });
});

describe('parseBucketConfig', () => {
  it('parses minimal valid config', () => {
    const result = parseBucketConfig({
      bucketName: 'my-bucket',
      localDir: './dist',
    });
    expect(result.bucketName).toBe('my-bucket');
    expect(result.localDir).toBe('./dist');
  });

  it('applies defaults', () => {
    const result = parseBucketConfig({
      bucketName: 'bucket-b',
      localDir: '.',
    });
    expect(result.bucketPrefix).toBe('');
    expect(result.acl).toBeUndefined();
    expect(result.enabled).toBe(true);
    expect(result.deleteRemoved).toBe(true);
    expect(result.params).toEqual([]);
  });

  it('throws ConfigValidationError without bucketName and bucketNameKey', () => {
    expect(() => parseBucketConfig({ localDir: '.' })).toThrow(
      ConfigValidationError,
    );
  });

  it('throws ConfigValidationError without localDir', () => {
    expect(() => parseBucketConfig({ bucketName: 'bucket-b' })).toThrow(
      ConfigValidationError,
    );
  });

  it('accepts bucketNameKey instead of bucketName', () => {
    const result = parseBucketConfig({
      bucketNameKey: 'MyOutputKey',
      localDir: '.',
    });
    expect(result.bucketNameKey).toBe('MyOutputKey');
  });

  it('passes through multipart options', () => {
    const result = parseBucketConfig({
      bucketName: 'bucket',
      localDir: '.',
      multipartThreshold: 10 * 1024 * 1024,
      partSize: 10 * 1024 * 1024,
      queueSize: 2,
      abortIncompleteMultipartUploadDays: 14,
    });
    expect(result.multipartThreshold).toBe(10 * 1024 * 1024);
    expect(result.partSize).toBe(10 * 1024 * 1024);
    expect(result.queueSize).toBe(2);
    expect(result.abortIncompleteMultipartUploadDays).toBe(14);
  });

  it('defaults multipart options to undefined when not provided', () => {
    const result = parseBucketConfig({
      bucketName: 'bucket',
      localDir: '.',
    });
    expect(result.multipartThreshold).toBeUndefined();
    expect(result.partSize).toBeUndefined();
    expect(result.queueSize).toBeUndefined();
  });

  it('throws ConfigValidationError when partSize is below 5 MiB', () => {
    expect(() =>
      parseBucketConfig({
        bucketName: 'bucket',
        localDir: '.',
        partSize: 1024 * 1024, // 1 MiB
      }),
    ).toThrow(ConfigValidationError);
  });

  it('throws ConfigValidationError when partSize exceeds 5 GiB', () => {
    expect(() =>
      parseBucketConfig({
        bucketName: 'bucket',
        localDir: '.',
        partSize: 6 * 1024 * 1024 * 1024, // 6 GiB
      }),
    ).toThrow(ConfigValidationError);
  });

  it('accepts partSize at exact boundaries', () => {
    expect(() =>
      parseBucketConfig({
        bucketName: 'bucket',
        localDir: '.',
        partSize: 5 * 1024 * 1024, // 5 MiB (min)
      }),
    ).not.toThrow();

    expect(() =>
      parseBucketConfig({
        bucketName: 'bucket',
        localDir: '.',
        partSize: 5 * 1024 * 1024 * 1024, // 5 GiB (max)
      }),
    ).not.toThrow();
  });

  it('throws ConfigValidationError when queueSize is less than 1', () => {
    expect(() =>
      parseBucketConfig({
        bucketName: 'bucket',
        localDir: '.',
        queueSize: 0,
      }),
    ).toThrow(ConfigValidationError);
  });

  it('throws ConfigValidationError when multipartThreshold is negative', () => {
    expect(() =>
      parseBucketConfig({
        bucketName: 'bucket',
        localDir: '.',
        multipartThreshold: -1,
      }),
    ).toThrow(ConfigValidationError);
  });

  it('accepts multipartThreshold of 0', () => {
    const result = parseBucketConfig({
      bucketName: 'bucket',
      localDir: '.',
      multipartThreshold: 0,
    });
    expect(result.multipartThreshold).toBe(0);
  });

  it('throws ConfigValidationError when abortIncompleteMultipartUploadDays is less than 1', () => {
    expect(() =>
      parseBucketConfig({
        bucketName: 'bucket',
        localDir: '.',
        abortIncompleteMultipartUploadDays: 0,
      }),
    ).toThrow(ConfigValidationError);
  });

  it('accepts abortIncompleteMultipartUploadDays of 1', () => {
    const result = parseBucketConfig({
      bucketName: 'bucket',
      localDir: '.',
      abortIncompleteMultipartUploadDays: 1,
    });
    expect(result.abortIncompleteMultipartUploadDays).toBe(1);
  });

  it('accepts abortIncompleteMultipartUploadDays: false to disable lifecycle rule', () => {
    const result = parseBucketConfig({
      bucketName: 'bucket',
      localDir: '.',
      abortIncompleteMultipartUploadDays: false,
    });
    expect(result.abortIncompleteMultipartUploadDays).toBe(false);
  });

  it('throws ConfigValidationError when partSize is not an integer', () => {
    expect(() =>
      parseBucketConfig({
        bucketName: 'bucket',
        localDir: '.',
        partSize: 5242880.5,
      }),
    ).toThrow(ConfigValidationError);
  });

  it('throws ConfigValidationError when queueSize is not an integer', () => {
    expect(() =>
      parseBucketConfig({
        bucketName: 'bucket',
        localDir: '.',
        queueSize: 1.7,
      }),
    ).toThrow(ConfigValidationError);
  });

  it('throws ConfigValidationError when multipartThreshold is not an integer', () => {
    expect(() =>
      parseBucketConfig({
        bucketName: 'bucket',
        localDir: '.',
        multipartThreshold: 100.5,
      }),
    ).toThrow(ConfigValidationError);
  });

  it('throws ConfigValidationError when abortIncompleteMultipartUploadDays is not an integer', () => {
    expect(() =>
      parseBucketConfig({
        bucketName: 'bucket',
        localDir: '.',
        abortIncompleteMultipartUploadDays: 3.5,
      }),
    ).toThrow(ConfigValidationError);
  });

  it.each([
    ['assets', 'assets/'],
    ['assets/', 'assets/'],
    ['assets/js', 'assets/js/'],
    ['', ''],
    [null, ''],
  ])('normalizes bucketPrefix %j to %j', (bucketPrefix, expected) => {
    const result = parseBucketConfig({
      bucketName: 'bucket-b',
      localDir: '.',
      bucketPrefix: bucketPrefix as string,
    });
    expect(result.bucketPrefix).toBe(expected);
  });

  // An empty variable in the middle of a prefix must not widen what is deleted
  it.each(['/', '//', '/assets/', 'uploads//', 'uploads//js'])(
    'rejects bucketPrefix %j',
    (bucketPrefix) => {
      expect(() =>
        parseBucketConfig({
          bucketName: 'bucket-b',
          localDir: '.',
          bucketPrefix,
        }),
      ).toThrow(`bucketPrefix '${bucketPrefix}' has an empty folder name`);
    },
  );

  // YAML reads an unquoted 1.10 as 1.1, which is a different folder
  it.each([1.1, false, {}, []])('rejects %j as bucketPrefix', (value) => {
    expect(() =>
      parseBucketConfig({
        bucketName: 'bucket-b',
        localDir: '.',
        bucketPrefix: value as unknown as string,
      }),
    ).toThrow('bucketPrefix must be text');
  });

  // Values from `--param` and `${env:}` are always strings
  it.each([
    [true, true],
    [false, false],
    ['true', true],
    ['false', false],
    ['False', false],
  ])('reads %j as the boolean %j', (value, expected) => {
    const result = parseBucketConfig({
      bucketName: 'bucket-b',
      localDir: '.',
      enabled: value as boolean,
      deleteRemoved: value as boolean,
    });
    expect(result.enabled).toBe(expected);
    expect(result.deleteRemoved).toBe(expected);
  });

  it.each(['no', '', 0, {}])('rejects %j as a boolean', (value) => {
    const base = { bucketName: 'bucket-b', localDir: '.' };
    expect(() =>
      parseBucketConfig({ ...base, deleteRemoved: value as boolean }),
    ).toThrow('deleteRemoved must be true or false');
    expect(() =>
      parseBucketConfig({ ...base, enabled: value as boolean }),
    ).toThrow('enabled must be true or false');
  });

  it.each(['exclude', 'allowedLinkTargets'])(
    'reads %s as a list of text',
    (option) => {
      const base = { bucketName: 'bucket-b', localDir: '.' };
      expect(parseBucketConfig(base)).toHaveProperty(option, []);
      expect(parseBucketConfig({ ...base, [option]: ['a'] })).toHaveProperty(
        option,
        ['a'],
      );
      for (const value of ['a', [1], ['']]) {
        expect(() => parseBucketConfig({ ...base, [option]: value })).toThrow(
          `${option} must be a list of text values`,
        );
      }
    },
  );

  it('defaults preCommandTimeout to 10 minutes', () => {
    const base = { bucketName: 'bucket-b', localDir: '.' };
    expect(parseBucketConfig(base).preCommandTimeout).toBe(600);
    expect(
      parseBucketConfig({ ...base, preCommandTimeout: 30 }).preCommandTimeout,
    ).toBe(30);
  });

  it.each([0, 1.5, '60'])('rejects preCommandTimeout %j', (value) => {
    expect(() =>
      parseBucketConfig({
        bucketName: 'bucket-b',
        localDir: '.',
        preCommandTimeout: value as number,
      }),
    ).toThrow('preCommandTimeout must be a whole number of seconds');
  });
});

describe('expectedBucketOwner', () => {
  const parse = (expectedBucketOwner: unknown) =>
    parseBucketConfig({
      bucketName: 'bucket-b',
      localDir: '.',
      expectedBucketOwner,
    } as RawBucketConfig).expectedBucketOwner;

  it('accepts an account ID', () => {
    expect(parse('012345678901')).toBe('012345678901');
    expect(parse(undefined)).toBeUndefined();
    expect(parse(null)).toBeUndefined();
  });

  // An empty variable must not turn the check off, and YAML drops the first
  // zero of a number
  it.each(['', '123', 'my-account', 12345678901, 123456789012])(
    'rejects %j',
    (value) => {
      expect(() => parse(value)).toThrow(
        'expectedBucketOwner must be an AWS account ID of 12 digits, in quotes',
      );
    },
  );
});

describe('acl and params', () => {
  const parse = (options: Record<string, unknown>) =>
    parseBucketConfig({
      bucketName: 'bucket-b',
      localDir: '.',
      ...options,
    } as RawBucketConfig);

  it('accepts only the ACL names of S3', () => {
    expect(parse({ acl: 'public-read' }).acl).toBe('public-read');
    expect(parse({ acl: null }).acl).toBeUndefined();
    for (const acl of ['', 'public', 1]) {
      expect(() => parse({ acl })).toThrow(/acl must be one of.*public-read/);
    }
    expect(() => parse({ params: [{ '*': { ACL: 'public' } }] })).toThrow(
      /ACL in params must be one of/,
    );
    expect(() => parse({ params: [{ '*': { ACL: null } }] })).not.toThrow();
  });

  it('reads every pattern, also when an item has several', () => {
    expect(
      parse({
        params: [
          {
            '*.html': { CacheControl: 'no-cache' },
            '*.js': { ContentEncoding: 'gzip' },
          },
          { '*.css': null },
          {},
        ],
      }).params,
    ).toEqual([
      { glob: '*.html', params: { CacheControl: 'no-cache' } },
      { glob: '*.js', params: { ContentEncoding: 'gzip' } },
      { glob: '*.css', params: {} },
    ]);
  });

  it.each([
    [{ '*.js': { CacheControl: 'no-cache' } }],
    [['*.js']],
    [[null]],
    [[{ '*.js': 'no-cache' }]],
    [[{ '*.js': ['no-cache'] }]],
  ])('rejects params with the wrong shape: %j', (params) => {
    expect(() => parse({ params })).toThrow('params must be a list');
  });

  // An empty variable would publish the file in every stage
  it.each([[''], [1], [null], [['dev']]])(
    'rejects OnlyForStage %j',
    (OnlyForStage) => {
      expect(() => parse({ params: [{ '*': { OnlyForStage } }] })).toThrow(
        'OnlyForStage must be the name of a stage',
      );
    },
  );

  // S3 would never receive them, so the file could be published by mistake
  it.each(['acl', 'Acl', 'onlyForStage', 'cacheControl'])(
    'rejects the option name %s',
    (name) => {
      expect(() => parse({ params: [{ '*': { [name]: 'private' } }] })).toThrow(
        `unknown option '${name}' in params`,
      );
    },
  );

  // It would match nothing, or everything
  it.each([
    '//',
    '/',
    './',
    './/drafts/',
    '/drafts//',
    'blog//*.md',
    'blog/./*.md',
    '././a',
    '',
  ])('rejects the pattern %j, usually an empty variable', (pattern) => {
    const message = 'has an empty folder name';

    expect(() => parse({ params: [{ [pattern]: {} }] })).toThrow(
      pattern ? message : 'params must be a list',
    );
    expect(() => parse({ exclude: [`!${pattern}`] })).toThrow(message);
    if (pattern) expect(() => parse({ exclude: [pattern] })).toThrow(message);
  });

  it.each(['./a', '/a/', 'a/**/b', '**/a', '../a', 'a./b', '.a/b', '*'])(
    'accepts the pattern %j',
    (pattern) => {
      const config = { params: [{ [pattern]: {} }], exclude: [`!${pattern}`] };

      expect(() => parse(config)).not.toThrow();
    },
  );

  it('stores Metadata the way S3 returns it', () => {
    const Metadata = { Owner: 'web', Version: 2 };

    expect(parse({ params: [{ '*': { Metadata } }] }).params).toEqual([
      { glob: '*', params: { Metadata: { owner: 'web', version: '2' } } },
    ]);
  });

  it.each([['text'], [['a']], [{ a: null }], [{ a: { b: 'c' } }]])(
    'rejects Metadata %j',
    (Metadata) => {
      expect(() => parse({ params: [{ '*': { Metadata } }] })).toThrow(
        'Metadata must be a list of names and text values',
      );
    },
  );

  it.each(['Content-MD5', 's3-ferry-config'])(
    'rejects the Metadata name %s, which the plugin uses',
    (name) => {
      expect(() =>
        parse({ params: [{ '*': { Metadata: { [name]: 'x' } } }] }),
      ).toThrow('is used by the plugin');
    },
  );
});

describe('getNoSync', () => {
  it('returns true when optionNoSync is true', () => {
    expect(getNoSync({ rawConfig: [], optionNoSync: true })).toBe(true);
  });

  it('returns false for array config', () => {
    expect(getNoSync({ rawConfig: [] })).toBe(false);
  });

  it('handles string "TRUE" case-insensitive', () => {
    expect(getNoSync({ rawConfig: { noSync: 'TRUE' } })).toBe(true);
    expect(getNoSync({ rawConfig: { noSync: 'true' } })).toBe(true);
    expect(getNoSync({ rawConfig: { noSync: 'True' } })).toBe(true);
  });

  it('rejects a value that is not a boolean', () => {
    expect(() => getNoSync({ rawConfig: { noSync: 'yes' } })).toThrow(
      'noSync must be true or false',
    );
  });

  it('defaults to false', () => {
    expect(getNoSync({ rawConfig: {} })).toBe(false);
  });
});

describe('getEndpoint', () => {
  it('returns null for array config', () => {
    expect(getEndpoint([])).toBeNull();
  });

  it('extracts endpoint', () => {
    expect(getEndpoint({ endpoint: 'http://localhost:4569' })).toBe(
      'http://localhost:4569',
    );
  });

  it('returns null when no endpoint', () => {
    expect(getEndpoint({})).toBeNull();
  });
});

describe('getCustomHooks', () => {
  it('returns empty array for array config', () => {
    expect(getCustomHooks([])).toEqual([]);
  });

  it('extracts hooks', () => {
    expect(getCustomHooks({ hooks: ['before:deploy'] })).toEqual([
      'before:deploy',
    ]);
  });

  it('returns empty array when no hooks', () => {
    expect(getCustomHooks({})).toEqual([]);
  });
});
