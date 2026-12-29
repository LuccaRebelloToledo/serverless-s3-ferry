# serverless-s3-ferry

[![npm version](https://img.shields.io/npm/v/serverless-s3-ferry)](https://www.npmjs.com/package/serverless-s3-ferry)
![CI](https://github.com/LuccaRebelloToledo/serverless-s3-ferry/actions/workflows/ci.yml/badge.svg)
![CodeQL](https://github.com/LuccaRebelloToledo/serverless-s3-ferry/actions/workflows/codeql.yml/badge.svg)
[![codecov](https://codecov.io/gh/LuccaRebelloToledo/serverless-s3-ferry/branch/main/graph/badge.svg)](https://codecov.io/gh/LuccaRebelloToledo/serverless-s3-ferry)
![license](https://img.shields.io/github/license/LuccaRebelloToledo/serverless-s3-ferry)

A Serverless Framework plugin that syncs local directories to Amazon S3 buckets using AWS SDK v3. ⚡

Built on AWS SDK v3 and actively maintained, it replaces the archived [`serverless-s3-sync`](https://github.com/k1LoW/serverless-s3-sync) plugin.

## Background

This plugin was independently developed to provide S3 sync
capabilities for the Serverless Framework after the original
[`serverless-s3-sync`](https://github.com/k1LoW/serverless-s3-sync)
project was archived and is no longer maintained.

This implementation does not reuse any code from the original project.

## Features

- Sync local directories to S3 buckets on deploy and remove
- **High Performance**: Concurrent uploads and multipart support for large files (> 5GB)
- **Resilient**: Built-in adaptive retry strategy for handling throttling and network issues
- **Careful with your files**: Stops before deleting when the local build is empty or incomplete, and leaves out files that often hold secrets
- Per-file cache control, content type, metadata and ACL via glob patterns
- Bucket tagging support (appends to existing tags)
- Resolve bucket names from CloudFormation stack outputs
- Conditional sync rules with the `enabled` flag
- Offline development support with `serverless-offline` and `serverless-s3-local`
- Custom lifecycle hook integration

## Table of Contents

- [Installation](#installation)
- [Compatibility](#compatibility)
- [Configuration](#configuration)
- [Configuration Reference](#configuration-reference)
- [IAM Permissions](#iam-permissions)
- [Usage](#usage)
- [Offline Usage](#offline-usage)
- [Advanced Configuration](#advanced-configuration)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)

## Installation

```sh
npm install --save serverless-s3-ferry
```

Add the plugin to your `serverless.yml`:

```yaml
plugins:
  - serverless-s3-ferry
```

## Compatibility

| serverless-s3-ferry | Serverless Framework | Node.js    |
| ------------------- | -------------------- | ---------- |
| >= v3.0.0           | v4.x                 | >= 24.0.0  |
| v2.x                | v4.x                 | >= 22.12.0 |

Coming from 2.x? Read the [migration guide](MIGRATION.md) before you update. 2.x receives critical fixes until 2027-04-30.

## Configuration

```yaml
custom:
  s3Ferry:
    # A simple configuration for copying static assets
    - bucketName: my-static-site-assets # required
      bucketPrefix: assets/ # optional
      localDir: dist/assets # required

    # An example of possible configuration options
    - bucketName: my-other-site
      localDir: path/to/other-site
      deleteRemoved: true # optional, indicates whether sync deletes files no longer present in localDir. Defaults to 'true'
      defaultContentType: text/html # optional
      preCommand: npm run build # optional, runs before sync
      params: # optional
        - index.html:
            CacheControl: 'no-cache'
        - "*.js":
            CacheControl: 'public, max-age=31536000'
      bucketTags: # optional, these are appended to existing S3 bucket tags (overwriting tags with the same key)
        tagKey1: tagValue1
        tagKey2: tagValue2

    # This references bucket name from the output of the current stack
    - bucketNameKey: AnotherBucketNameOutputKey
      localDir: path/to/another

    # ... but can also reference it from the output of another stack,
    # see https://www.serverless.com/framework/docs/providers/aws/guide/variables#reference-cloudformation-outputs
    - bucketName: ${cf:another-cf-stack-name.ExternalBucketOutputKey}
      localDir: path

    # Setting the optional enabled field to false will disable this rule.
    # Referencing other variables allows this rule to become conditional
    - bucketName: conditional-bucket
      localDir: path
      enabled: ${param:syncEnabled, true}  # driven by deploy parameter

resources:
  Resources:
    AssetsBucket:
      Type: AWS::S3::Bucket
      Properties:
        BucketName: my-static-site-assets
    OtherSiteBucket:
      Type: AWS::S3::Bucket
      Properties:
        BucketName: my-other-site
        WebsiteConfiguration:
          IndexDocument: index.html
          ErrorDocument: error.html
    AnotherBucket:
      Type: AWS::S3::Bucket
  Outputs:
    AnotherBucketNameOutputKey:
      Value: !Ref AnotherBucket
```

## Configuration Reference

### Per-bucket options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `bucketName` | string | — | Target S3 bucket name (required unless `bucketNameKey`) |
| `bucketNameKey` | string | — | CloudFormation output key resolving to bucket name |
| `localDir` | string | — | Local directory to sync (required). When `deleteRemoved` is `true`, sync stops before any change if it is missing, has files that can't be read, or is empty while the bucket is not |
| `exclude` | string[] | `[]` | Files to leave out, with the rules of `.gitignore`. See [Excluded files](#excluded-files) |
| `allowedLinkTargets` | string[] | `[]` | Folders outside `localDir` that symbolic links may point to, relative to the service directory. See [Symbolic links](#symbolic-links) |
| `bucketPrefix` | string | `''` | Folder in the bucket for uploaded files. `assets` and `assets/` are the same. Omit it to use the whole bucket |
| `deleteRemoved` | boolean | `true` | Delete S3 objects absent from `localDir`. When `false`, `sls remove` keeps them too |
| `acl` | string | — | [Canned ACL](https://docs.aws.amazon.com/AmazonS3/latest/userguide/acl-overview.html#canned-acl) of the files. Not sent by default. See [ACLs](#acls) |
| `defaultContentType` | string | — | MIME type of files with an unknown extension |
| `params` | array | `[]` | S3 options per file, by pattern. See [File options](#file-options) |
| `bucketTags` | object | — | Tags to merge into the bucket |
| `enabled` | boolean | `true` | Disable this sync rule when `false` |
| `preCommand` | string | — | Shell command to run before sync, in the service directory. All commands run before any file is listed or uploaded. Different commands can't build the same `localDir` or one inside another |
| `preCommandTimeout` | number | `600` | Seconds after which the sync stops waiting for `preCommand` and fails |
| `multipartThreshold` | number | `104857600` | File size in bytes above which files are read from disk in parts, instead of being loaded into memory (100 MB). Must be >= 0 |
| `partSize` | number | `16777216` | Size of each part in bytes for multipart upload (16 MB). Min: 5 MiB, Max: 5 GiB |
| `queueSize` | number | `4` | Number of concurrent part uploads per file. Min: 1 |
| `abortIncompleteMultipartUploadDays` | number | — | Adds a lifecycle rule to the bucket that deletes incomplete multipart uploads after this number of days. Min: 1. See [Multipart uploads](#multipart-uploads) |
| `expectedBucketOwner` | string | — | ID of the AWS account that must own the bucket, in quotes. S3 refuses every request if another account owns it |

### Global options

These are set directly on the `s3Ferry` object (instead of using the array shorthand):

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `endpoint` | string | — | URL of a local S3 server. Only used offline. See [Offline usage](#offline-usage) |
| `noSync` | boolean | `false` | Disable auto-sync on deploy, remove and offline start. The hooks in `hooks` still sync |
| `hooks` | string[] | — | Additional lifecycle hooks to trigger sync |
| `buckets` | array | — | Bucket config list (required when using global options) |

## IAM Permissions

To use this plugin, your AWS credentials must have the following permissions:

### S3 Permissions
- `s3:PutObject` (also covers multipart upload operations: create, upload part, complete)
- `s3:GetObject` (to compare files, and to check and update their options)
- `s3:PutObjectAcl` (if `acl` or `ACL` is used)
- `s3:GetObjectTagging` and `s3:PutObjectTagging` (if the files have tags)
- `s3:ListBucket`
- `kms:GenerateDataKey` and `kms:Decrypt` on the key (if the bucket uses KMS encryption)
- `s3:DeleteObject` (if `deleteRemoved` is true)
- `s3:GetBucketVersioning` (optional, to warn about old versions on `sls remove`)
- `s3:AbortMultipartUpload` (for cleanup of failed multipart uploads)
- `s3:GetLifecycleConfiguration` and `s3:PutLifecycleConfiguration` (if `abortIncompleteMultipartUploadDays` is used)
- `s3:GetBucketTagging` and `s3:PutBucketTagging` (if `bucketTags` is used)

### CloudFormation Permissions (optional)
- `cloudformation:DescribeStacks` (required only if using `bucketNameKey`)

## Usage

Run `sls deploy` -- local directories are synced to their configured S3 prefixes.

Run `sls remove` -- S3 objects in the configured prefixes are removed, except for entries with `deleteRemoved: false`. CloudFormation can't remove a bucket that still has files or old versions, and the plugin warns when that is the case.

Run `sls deploy --nos3ferry` -- deploy without syncing, also in the hooks of the `hooks` option.

Run `sls remove --nos3ferry` -- remove the stack without deleting S3 objects.

### `sls s3ferry`

Sync on demand, without a deploy.

| Command | What it does |
|---|---|
| `sls s3ferry` | Syncs files and bucket tags |
| `sls s3ferry sync` | Syncs files, including the options of the ones that did not change |
| `sls s3ferry metadata` | Updates only the options (ACL, Cache-Control, etc.) of files that are already in the bucket |
| `sls s3ferry tags` | Updates only the bucket tags |

All of them accept `--bucket` (`-b`) to use only the entries of one bucket. `sls s3ferry` and `sls s3ferry sync` still run every `preCommand`, because one build can fill several directories. `metadata` and `tags` run none.

```sh
sls s3ferry metadata -b my-static-site-assets
```

## Offline Usage

If you also use `serverless-offline` and `serverless-s3-local`, sync can be supported during development by placing the bucket configuration into the `buckets` object and specifying an alternate `endpoint`:

```yaml
custom:
  s3Ferry:
    # an alternate s3 endpoint
    endpoint: http://localhost:4569
    buckets:
    # A simple configuration for copying static assets
    - bucketName: my-static-site-assets # required
      bucketPrefix: assets/ # optional
      localDir: dist/assets # required
# ...
```

As per [serverless-s3-local's instructions](https://github.com/ar90n/serverless-s3-local#triggering-aws-events-offline), once a local credentials profile is configured, run `sls offline start --aws-profile s3local` to sync to the local S3 bucket instead of Amazon S3.

Without `endpoint`, the plugin does nothing when offline and shows a warning, so it never changes the real bucket. Outside offline, `endpoint` is ignored, also with a warning.

`expectedBucketOwner` is not checked offline, because local servers use a made-up account.

> Use `bucketName` offline. `bucketNameKey` reads the name from the real stack, which needs valid AWS credentials.

Run `sls deploy` for normal deployment.

## Advanced Configuration

### Disable auto sync

```yaml
custom:
  s3Ferry:
    # Disable sync when sls deploy and sls remove
    noSync: true
    buckets:
    # A simple configuration for copying static assets
    - bucketName: my-static-site-assets # required
      bucketPrefix: assets/ # optional
      localDir: dist/assets # required
# ...
```

### Sync on other hooks

```yaml
custom:
  s3Ferry:
    hooks:
      # This hook will run after the deploy:finalize hook
      - after:deploy:finalize
    buckets:
    # A simple configuration for copying static assets
    - bucketName: my-static-site-assets # required
      bucketPrefix: assets/ # optional
      localDir: dist/assets # required
# ...
```

### Multipart uploads

Files larger than `partSize` (default 16 MB) are uploaded in parts by `@aws-sdk/lib-storage`. Files larger than `multipartThreshold` (default 100 MB) are also read from disk in parts. This enables:

- Uploading files larger than 5 GB (S3's single-part limit)
- Memory-efficient streaming for large files
- Concurrent part uploads for improved throughput
- Automatic cleanup of incomplete uploads on failure (`leavePartsOnError: false`)

If the process is killed during an upload, its parts stay in the bucket, and S3 charges for them. Set `abortIncompleteMultipartUploadDays` to delete them with a lifecycle rule. If your bucket belongs to a stack, prefer to declare the rule in its `LifecycleConfiguration`, because CloudFormation can remove rules that are not in the template. The plugin never deletes a rule: if you change `bucketPrefix`, delete the rule of the old prefix yourself.

```yaml
custom:
  s3Ferry:
    - bucketName: my-bucket
      localDir: dist/
      multipartThreshold: 104857600 # 100 MB - don't load files above this size into memory
      partSize: 67108864 # 64 MB per part (recommended for files > 1 GB)
      queueSize: 4 # concurrent part uploads per file
      abortIncompleteMultipartUploadDays: 7 # optional, deletes the parts of interrupted uploads
```

The defaults (100 MB threshold, 16 MB part size) follow [AWS best practices](https://repost.aws/knowledge-center/s3-upload-large-files). Increase `partSize` to 64 MB for very large files (> 1 GB) to reduce the number of parts, or increase `queueSize` on high-bandwidth connections.

Setting `multipartThreshold: 0` forces all files to use the streaming upload path regardless of size. The `Upload` class still decides internally whether to use multipart or a single `PutObject` based on the actual file size vs `partSize`.

#### S3 multipart upload limits

These limits are [enforced by Amazon S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html). The plugin checks the part size when it reads the configuration, and the others when it uploads:

| Limit | Value |
|-------|-------|
| Minimum part size | 5 MiB (except the last part) |
| Maximum part size | 5 GiB |
| Maximum parts per upload | 10,000 |
| Maximum object size | ~48.8 TiB (10,000 parts x 5 GiB) |

### Excluded files

These are never uploaded, because they often hold secrets: `.env`, `.env.*`, `.npmrc`, `.git`, `.aws/` and `.ssh/`. `.DS_Store` is left out too. Use `exclude` to add patterns, and `!` to allow a file again:

```yaml
exclude:
  - '*.map' # any folder
  - '/drafts/' # only the drafts folder in the root of localDir
  - '!.env.example'
```

The patterns follow the rules of `.gitignore`. As in Git, a file can't be allowed again while its folder is excluded. The built-in list ignores letter case; your patterns don't. A pattern with an empty folder name, such as `/drafts//`, is an error, because it usually comes from an empty variable. Braces have no special meaning, so write `*.pem` and `*.key` instead of `*.{pem,key}`.

A file reached through a link is left out if its path in `localDir` or its real path matches, so renaming a secret with a link does not publish it. The plugin warns about these files. In the folders of `allowedLinkTargets`, the real path is only compared with patterns that match in any folder, such as `*.pem`, `private/` or `**/private/*`. A pattern with a fixed path, such as `/ui/private/`, only describes `localDir`. The comparison starts inside the allowed folder, so its own name never matches.

A sync never deletes excluded files that are already in the bucket. It warns about them, so you can delete them yourself. `sls remove` deletes them with the rest of the folder, unless `deleteRemoved` is `false`.

### Several entries in one bucket

Each entry manages only its own folder:

```yaml
- bucketName: my-site
  localDir: site
- bucketName: my-site
  localDir: docs
  bucketPrefix: docs # the first entry never touches this folder
```

The first entry does not delete, update or upload anything under `docs/`. If `site/docs` exists, the plugin warns that it was not uploaded. The folder of a disabled entry is not deleted either, unless an enabled entry has the same folder. With `bucketNameKey`, this needs the `cloudformation:DescribeStacks` permission, and the key must still be in the outputs of the stack.

Two entries can have the same folder only if both have `deleteRemoved: false`. Don't upload the same file from both with different options, because each deploy would switch between them.

### Symbolic links

Links that stay inside `localDir` are followed. A link that points outside stops the sync, because it could publish files you did not mean to. If the content can be public, allow the folder:

```yaml
- bucketName: my-site
  localDir: apps/web/dist
  allowedLinkTargets:
    - packages/ui/assets # apps/web/dist/ui links here
```

`localDir` can be a link itself, and can be outside the service directory, as in `../../apps/web/dist`. Neither needs `allowedLinkTargets`.

### File options

`params` sets options of the [S3 upload](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html), such as `CacheControl`, `ContentType`, `Metadata` or `ACL`, for the files that match a pattern:

```yaml
params:
  - '*.html': # any folder
      CacheControl: 'no-cache'
  - '/index.html': # only the root of localDir
      CacheControl: 'no-store'
  - 'img/**/*.jpg':
      Metadata:
        team: web
```

- A pattern without a slash matches in any folder. With a slash at the start or in the middle, it starts at `localDir`.
- A slash at the end, as in `private/`, matches everything in the folder. `private/*` does not include its subfolders, unlike in `exclude`.
- For files reached through a link, the pattern is compared with the path in `localDir`, not with the real one.
- When several patterns match a file, their options are merged and the last one wins.
- These options win over `acl`, `defaultContentType` and the detected content type.

The plugin stores a summary of the options in the metadata of the object (`s3-ferry-config`). When you change or remove an option, the next sync updates the files that have the old one, even if their content is the same. For this, it sends one `HeadObject` request for each file that is already in the bucket. Removing `Tagging` or `StorageClass` keeps what the objects already have.

Only files in `localDir` are updated. With `deleteRemoved: false`, older files in the bucket keep their options, including a public ACL. S3 can't copy archived files, so they keep their options until you restore them, and the plugin warns about them. Files larger than 5 GiB are uploaded again, which removes tags that are not in `Tagging`.

### ACLs

New buckets have ACLs disabled and block public access, so S3 refuses `acl: public-read`. To publish a site, prefer a bucket policy or CloudFront. To use ACLs, enable them in the bucket with [Object Ownership](https://docs.aws.amazon.com/AmazonS3/latest/userguide/about-object-ownership.html).

### Stage-scoped file params

Use the `OnlyForStage` param to upload a file only when a specific stage is active. The stage comes from `--stage`, `provider.stage` or the Serverless default, `dev`. This is useful for environment-specific configuration files:

```yaml
# Upload environment-specific files only to their respective stages
params:
  - "config/settings.dev.json":
      OnlyForStage: dev
  - "config/settings.staging.json":
      OnlyForStage: staging
  - "config/settings.prod.json":
      CacheControl: 'max-age=31536000'
      OnlyForStage: production
```

If the file of another stage is already in the bucket, a deploy keeps it and warns about it, even when `localDir` does not have it. `sls remove` deletes it.

> **Note:** `OnlyForStage` is a special parameter handled by the plugin and is not sent to S3 as an object property.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and guidelines.

## Security

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)