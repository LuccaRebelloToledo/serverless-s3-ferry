import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {
  CloudFormationClient,
  CreateStackCommand,
  ListStacksCommand,
} from '@aws-sdk/client-cloudformation';
import {
  CreateBucketCommand,
  GetBucketLifecycleConfigurationCommand,
  GetBucketTaggingCommand,
  GetObjectAclCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutBucketTaggingCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

type Hook = () => Promise<void>;
type PluginClass = new (
  serverless: unknown,
  options: Record<string, unknown>,
  logging: unknown,
) => { hooks: Record<string, Hook> };

// The published entry point, not the TypeScript sources
const Plugin = createRequire(path.resolve('package.json'))(
  './dist/index.js',
) as PluginClass;

const BUCKET = 'site';
const STACK = 'service-dev';
const s3 = new S3Client();

describe('compiled plugin against a local S3 server', () => {
  let servicePath: string;

  // moto loads CloudFormation on the first request, which takes seconds
  beforeAll(async () => {
    await new CloudFormationClient().send(new ListStacksCommand());
  }, 30_000);

  beforeEach(async () => {
    const response = await fetch(
      `${process.env['AWS_ENDPOINT_URL']}/moto-api/reset`,
      { method: 'POST' },
    );
    expect(response.ok).toBe(true);
    await s3.send(new CreateBucketCommand({ Bucket: BUCKET }));
    servicePath = fs.mkdtempSync(path.join(os.tmpdir(), 's3-ferry-'));
  });

  afterEach(() => {
    fs.rmSync(servicePath, { recursive: true, force: true });
  });

  function write(file: string, content: string | Buffer = file): void {
    const fullPath = path.join(servicePath, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
  }

  // Same shape as the AWS provider of Serverless Framework v4
  function runHook(
    name: string,
    s3Ferry: unknown,
    options: Record<string, unknown> = {},
  ): Promise<void> {
    const provider = {
      cachedCredentials: null,
      naming: { getStackName: () => STACK },
      getRegion: () => 'us-east-1',
      getStage: () => 'dev',
      getCredentials: async () => ({
        accessKeyId: 'framework',
        secretAccessKey: 'framework',
        sessionToken: 'framework',
      }),
    };
    const serverless = {
      service: {
        custom: { s3Ferry },
        serverless: { config: { servicePath } },
      },
      getProvider: () => provider,
    };
    const logging = {
      log: {
        error: vi.fn(),
        notice: vi.fn(),
        success: vi.fn(),
        verbose: vi.fn(),
        warning: vi.fn(),
      },
      progress: { create: () => ({ update: vi.fn(), remove: vi.fn() }) },
    };
    // Serverless expands the shortcuts after it creates the plugins
    const { bucket, ...rest } = options;
    const cliOptions = bucket === undefined ? rest : { ...rest, b: bucket };
    const hook = new Plugin(serverless, cliOptions, logging).hooks[name];
    Object.assign(cliOptions, options);
    if (!hook) throw new Error(`Hook ${name} is not registered`);
    return hook();
  }

  const deploy = (s3Ferry: unknown) => runHook('after:deploy:deploy', s3Ferry);

  async function putRemote(...keys: string[]): Promise<void> {
    for (const Key of keys) {
      await s3.send(
        new PutObjectCommand({ Bucket: BUCKET, Key, Body: 'remote' }),
      );
    }
  }

  async function remoteKeys(): Promise<string[]> {
    const { Contents = [] } = await s3.send(
      new ListObjectsV2Command({ Bucket: BUCKET }),
    );
    return Contents.map(({ Key }) => Key ?? '').sort();
  }

  const head = (Key: string) =>
    s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key }));

  it('mirrors the local directory and keeps objects outside the prefix', async () => {
    write('dist/index.html', '<h1>new</h1>');
    write('dist/js/app.js');
    await putRemote('assets/index.html', 'assets/old.js', 'other/keep.txt');

    await deploy([
      { bucketName: BUCKET, localDir: 'dist', bucketPrefix: 'assets/' },
    ]);

    expect(await remoteKeys()).toEqual([
      'assets/index.html',
      'assets/js/app.js',
      'other/keep.txt',
    ]);
    const page = await s3.send(
      new GetObjectCommand({ Bucket: BUCKET, Key: 'assets/index.html' }),
    );
    expect(await page.Body?.transformToString()).toBe('<h1>new</h1>');
    expect(page.ContentType).toBe('text/html');
  });

  it('keeps sibling folders when the prefix has no trailing slash', async () => {
    write('dist/index.html');
    await putRemote('assets/old.js', 'assets-backup/keep.txt');

    await deploy([
      { bucketName: BUCKET, localDir: 'dist', bucketPrefix: 'assets' },
    ]);

    expect(await remoteKeys()).toEqual([
      'assets-backup/keep.txt',
      'assets/index.html',
    ]);
  });

  it('keeps every object when a variable in the prefix is empty', async () => {
    write('dist/index.html');
    await putRemote('index.html', 'uploads/tenant/a.txt');

    for (const bucketPrefix of ['/', 'uploads//']) {
      const config = [{ bucketName: BUCKET, localDir: 'dist', bucketPrefix }];
      await expect(deploy(config)).rejects.toThrow('bucketPrefix');
      await expect(runHook('before:remove:remove', config)).rejects.toThrow(
        'bucketPrefix',
      );
    }

    expect(await remoteKeys()).toEqual(['index.html', 'uploads/tenant/a.txt']);
  });

  it('keeps every object when the build is empty or incomplete', async () => {
    await putRemote('index.html', 'app.js');
    const config = [{ bucketName: BUCKET, localDir: 'dist' }];

    fs.mkdirSync(path.join(servicePath, 'dist'));
    await expect(deploy(config)).rejects.toThrow('has no files to upload');

    write('dist/index.html');
    fs.symlinkSync('missing', path.join(servicePath, 'dist', 'app.js'));
    await expect(deploy(config)).rejects.toThrow('cannot read');

    expect(await remoteKeys()).toEqual(['app.js', 'index.html']);
  });

  it('does not publish secrets and keeps excluded remote files', async () => {
    write('dist/index.html');
    write('dist/.env');
    write('dist/.env.example');
    write('dist/.git/config');
    write('dist/.well-known/security.txt');
    write('dist/app.js.map');
    await putRemote('old.js.map', 'old.js');

    await deploy([
      {
        bucketName: BUCKET,
        localDir: 'dist',
        exclude: ['*.map', '!.env.example'],
      },
    ]);

    expect(await remoteKeys()).toEqual([
      '.env.example',
      '.well-known/security.txt',
      'index.html',
      'old.js.map',
    ]);
  });

  it('publishes linked folders only when they are allowed', async () => {
    write('app/dist/index.html');
    write('packages/ui/logo.svg');
    fs.symlinkSync(
      '../../packages/ui',
      path.join(servicePath, 'app', 'dist', 'ui'),
    );
    const entry = { bucketName: BUCKET, localDir: 'app/dist' };

    await expect(deploy([entry])).rejects.toThrow('allowedLinkTargets');
    expect(await remoteKeys()).toEqual([]);

    await deploy([{ ...entry, allowedLinkTargets: ['packages/ui'] }]);
    expect(await remoteKeys()).toEqual(['index.html', 'ui/logo.svg']);
  });

  it('keeps linked files whose real folder is excluded', async () => {
    write('dist/index.html');
    write('dist/releases/v2/a.js');
    fs.symlinkSync('releases/v2', path.join(servicePath, 'dist', 'latest'));
    await putRemote('latest/a.js', 'old.js');

    await deploy([
      { bucketName: BUCKET, localDir: 'dist', exclude: ['/releases/'] },
    ]);

    expect(await remoteKeys()).toEqual(['index.html', 'latest/a.js']);
  });

  it('uploads what preCommand builds and deletes only what it no longer builds', async () => {
    await putRemote('index.html', 'old.js');

    await deploy([
      {
        bucketName: BUCKET,
        localDir: 'dist',
        preCommand: `mkdir "${servicePath}/dist" && echo new > "${servicePath}/dist/index.html"`,
      },
    ]);

    expect(await remoteKeys()).toEqual(['index.html']);
    expect((await head('index.html')).ContentLength).toBe('new\n'.length);
  });

  it('keeps every object when localDir does not exist', async () => {
    await putRemote('index.html', 'app.js');

    await expect(
      deploy([{ bucketName: BUCKET, localDir: 'typo' }]),
    ).rejects.toThrow('does not exist');

    expect(await remoteKeys()).toEqual(['app.js', 'index.html']);
  });

  it('keeps removed files when deleteRemoved is false', async () => {
    write('dist/index.html');
    await putRemote('old.js');

    await deploy([
      { bucketName: BUCKET, localDir: 'dist', deleteRemoved: false },
    ]);

    expect(await remoteKeys()).toEqual(['index.html', 'old.js']);
  });

  it('does not upload unchanged files again', async () => {
    write('dist/index.html');
    const config = [{ bucketName: BUCKET, localDir: 'dist' }];
    await deploy(config);
    // Only a new upload would restore the metadata this copy lacks
    await s3.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: 'index.html',
        Body: 'dist/index.html',
        Metadata: { untouched: 'yes' },
      }),
    );

    await deploy(config);

    expect((await head('index.html')).Metadata).toEqual({ untouched: 'yes' });
  });

  it('applies params to new and unchanged files', async () => {
    write('dist/index.html');
    write('dist/app.js');
    await deploy([{ bucketName: BUCKET, localDir: 'dist' }]);

    await deploy([
      {
        bucketName: BUCKET,
        localDir: 'dist',
        params: [{ '*.html': { CacheControl: 'no-cache' } }],
      },
    ]);

    const page = await head('index.html');
    expect(page.CacheControl).toBe('no-cache');
    expect(page.ContentType).toBe('text/html');
    expect((await head('app.js')).CacheControl).toBeUndefined();
  });

  it('changes acl and params of unchanged files once, and undoes them', async () => {
    const name = 'fotos/verão 1+2.jpg';
    write(`dist/${name}`);
    const entry = { bucketName: BUCKET, localDir: 'dist' };
    const isPublic = async () => {
      const { Grants = [] } = await s3.send(
        new GetObjectAclCommand({ Bucket: BUCKET, Key: name }),
      );
      return Grants.some(({ Grantee }) => Grantee?.URI?.endsWith('AllUsers'));
    };
    await deploy([entry]);
    expect(await isPublic()).toBe(false);

    const config = [
      {
        ...entry,
        acl: 'public-read',
        params: [{ '*.jpg': { ContentType: 'image/custom' } }],
      },
    ];
    await deploy(config);
    const updated = await head(name);
    expect(await isPublic()).toBe(true);
    expect(updated.ContentType).toBe('image/custom');

    // Only a new copy would restore the metadata this object lacks
    const { ['content-md5']: _, ...Metadata } = updated.Metadata ?? {};
    await s3.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: name,
        Body: `dist/${name}`,
        Metadata,
      }),
    );
    await deploy(config);
    expect((await head(name)).Metadata).toEqual(Metadata);

    await deploy([entry]);
    expect(await isPublic()).toBe(false);
    expect((await head(name)).ContentType).toBe('image/jpeg');
    expect(await remoteKeys()).toEqual([name]);
  });

  it('keeps recognizing large files after their params change', async () => {
    write('dist/video.bin', Buffer.alloc(6 * 1024 * 1024, 7));
    const entry = {
      bucketName: BUCKET,
      localDir: 'dist',
      multipartThreshold: 5 * 1024 * 1024,
      partSize: 5 * 1024 * 1024,
    };
    const params = [{ '*.bin': { CacheControl: 'no-cache' } }];
    await deploy([entry]);
    const before = await head('video.bin');

    await runHook('s3ferry:metadata:metadata', [{ ...entry, params }]);

    const after = await head('video.bin');
    expect(after.CacheControl).toBe('no-cache');
    expect(after.Metadata?.['content-md5']).toBe(
      before.Metadata?.['content-md5'],
    );
  });

  it('uses the stage of the service for OnlyForStage', async () => {
    write('dist/dev.json');
    write('dist/prod.json');

    await deploy([
      {
        bucketName: BUCKET,
        localDir: 'dist',
        params: [
          { 'dev.json': { OnlyForStage: 'dev' } },
          { 'prod.json': { OnlyForStage: 'prod' } },
        ],
      },
    ]);

    expect(await remoteKeys()).toEqual(['dev.json']);
  });

  it('uploads large files in parts and recognizes them on the next deploy', async () => {
    write('dist/video.bin', Buffer.alloc(12 * 1024 * 1024, 7));
    const config = [
      {
        bucketName: BUCKET,
        localDir: 'dist',
        multipartThreshold: 6 * 1024 * 1024,
        partSize: 5 * 1024 * 1024,
      },
    ];
    await deploy(config);
    const first = await head('video.bin');

    await deploy(config);

    expect(first.ETag).toMatch(/-3"$/);
    expect(first.ContentLength).toBe(12 * 1024 * 1024);
    const { LastModified } = await head('video.bin');
    expect(LastModified).toEqual(first.LastModified);
  });

  it('changes only the bucket given with -b', async () => {
    write('dist/index.html');
    await s3.send(new CreateBucketCommand({ Bucket: 'second' }));
    await putRemote('keep.txt');

    await runHook(
      's3ferry:sync',
      [
        { bucketName: BUCKET, localDir: 'dist' },
        { bucketName: 'second', localDir: 'dist' },
      ],
      { bucket: 'second' },
    );

    expect(await remoteKeys()).toEqual(['keep.txt']);
    const { KeyCount } = await s3.send(
      new ListObjectsV2Command({ Bucket: 'second' }),
    );
    expect(KeyCount).toBe(1);
  });

  it('checks the owner of the bucket in every request', async () => {
    write('dist/index.html');
    write('dist/video.bin', Buffer.alloc(6 * 1024 * 1024, 7));
    const entry = {
      bucketName: BUCKET,
      localDir: 'dist',
      multipartThreshold: 5 * 1024 * 1024,
      partSize: 5 * 1024 * 1024,
      bucketTags: { env: 'dev' },
      // The account of the local server
      expectedBucketOwner: '123456789012',
    };

    await deploy([entry]);
    await deploy([{ ...entry, acl: 'public-read' }]);

    expect(await remoteKeys()).toEqual(['index.html', 'video.bin']);
  });

  it('merges bucket tags and adds the lifecycle rule', async () => {
    write('dist/index.html');
    await s3.send(
      new PutBucketTaggingCommand({
        Bucket: BUCKET,
        Tagging: { TagSet: [{ Key: 'team', Value: 'web' }] },
      }),
    );

    await deploy([
      {
        bucketName: BUCKET,
        localDir: 'dist',
        bucketTags: { env: 'dev' },
        abortIncompleteMultipartUploadDays: 7,
      },
    ]);

    const { TagSet } = await s3.send(
      new GetBucketTaggingCommand({ Bucket: BUCKET }),
    );
    expect(TagSet).toHaveLength(2);
    expect(TagSet).toEqual(
      expect.arrayContaining([
        { Key: 'team', Value: 'web' },
        { Key: 'env', Value: 'dev' },
      ]),
    );
    const { Rules } = await s3.send(
      new GetBucketLifecycleConfigurationCommand({ Bucket: BUCKET }),
    );
    expect(Rules).toHaveLength(1);
    expect(Rules?.[0]?.AbortIncompleteMultipartUpload).toEqual({
      DaysAfterInitiation: 7,
    });
  });

  it('keeps the tags and lifecycle rules of every entry in a bucket', async () => {
    const names = ['a', 'b', 'c'];
    for (const name of names) write(`${name}/index.html`);

    await deploy(
      names.map((name) => ({
        bucketName: BUCKET,
        localDir: name,
        bucketPrefix: name,
        bucketTags: { [name]: 'yes' },
        abortIncompleteMultipartUploadDays: 7,
      })),
    );

    const { TagSet } = await s3.send(
      new GetBucketTaggingCommand({ Bucket: BUCKET }),
    );
    expect(TagSet?.map(({ Key }) => Key).sort()).toEqual(names);
    const { Rules } = await s3.send(
      new GetBucketLifecycleConfigurationCommand({ Bucket: BUCKET }),
    );
    expect(Rules?.map((rule) => rule.Filter?.Prefix).sort()).toEqual([
      'a/',
      'b/',
      'c/',
    ]);
  });

  it('finds the bucket name in the stack outputs', async () => {
    write('dist/index.html');
    await new CloudFormationClient().send(
      new CreateStackCommand({
        StackName: STACK,
        TemplateBody: JSON.stringify({
          Resources: { Queue: { Type: 'AWS::SQS::Queue' } },
          Outputs: { SiteBucket: { Value: BUCKET } },
        }),
      }),
    );

    await deploy([{ bucketNameKey: 'SiteBucket', localDir: 'dist' }]);

    expect(await remoteKeys()).toEqual(['index.html']);
  });

  it('keeps entries of one bucket apart and respects deleteRemoved on removal', async () => {
    write('site/index.html');
    write('docs/guide.html');
    await putRemote('old.js', 'docs/old.html');
    const config = [
      { bucketName: BUCKET, localDir: 'site' },
      {
        bucketName: BUCKET,
        localDir: 'docs',
        bucketPrefix: 'docs',
        deleteRemoved: false,
      },
    ];

    await deploy(config);
    expect(await remoteKeys()).toEqual([
      'docs/guide.html',
      'docs/old.html',
      'index.html',
    ]);

    await runHook('before:remove:remove', config);
    expect(await remoteKeys()).toEqual(['docs/guide.html', 'docs/old.html']);
  });

  it('removes only the objects under the prefix on sls remove', async () => {
    await putRemote('assets/a.js', 'assets/b.js', 'other/keep.txt');

    await runHook('before:remove:remove', [
      { bucketName: BUCKET, localDir: 'dist', bucketPrefix: 'assets/' },
    ]);

    expect(await remoteKeys()).toEqual(['other/keep.txt']);
  });
});
