# Migrating from 2.x to 3.0

3.0 is not released yet. This guide grows with each breaking change.

## Requirements

Node.js 24 or later.

## `bucketPrefix` is always a folder

`bucketPrefix: assets` now means `assets/`. Before, files were uploaded as `assetsindex.html`, and syncing could delete objects in other folders that start with the same text, such as `assets-backup/`.

A prefix that starts with `/` or contains `//` is now an error. It usually means that a variable is empty, as in `uploads/${param:tenant, ''}/`. To use the whole bucket, omit `bucketPrefix` or leave it empty.

The prefix must be text. Put values such as `'1.10'` in quotes, because YAML reads them as numbers. The plugin can't detect this inside a longer prefix: with `version: 1.10`, `releases/${self:custom.version}` becomes `releases/1.1`. Write `version: '1.10'`.

Other prefixes that end with `/` keep working. If yours has no `/` at the end:

1. Deploy. Files are uploaded to `assets/`.
2. Update the URLs that point to the old names.
3. Delete the old objects yourself. The plugin leaves them in the bucket.

## Booleans are checked

`enabled`, `deleteRemoved` and `noSync` accept `true`, `false`, and the same words as text, which is how Serverless passes `--param` and `${env:}` values. Before, `enabled: 'false'` still synced. Any other value is now an error.

## `enabled: false` turns everything off

A disabled entry no longer updates metadata or bucket tags, and its other options are not checked. Its `bucketNameKey` is only looked up to keep its folder, and it can be missing from the stack.

## `preCommand`

- It runs in the service directory instead of the directory where you typed the command.
- The sync fails if it takes more than 10 minutes, instead of 2. Change the limit with `preCommandTimeout`, in seconds. Processes that the command started can keep running after that.
- Different commands that build the same `localDir`, or one inside another, are an error. Only the last build would be left, and it would be published to every bucket. Use separate directories, or one command that builds everything.
- Error messages no longer show the command, because it can contain secrets.

## Sync stops when the local files can't be trusted

With `deleteRemoved` on, which is the default, sync now fails before changing any bucket when `localDir`:

- has files or folders that can't be read, including broken links. Before, their copies in the bucket were deleted
- is empty and the bucket has files. Before, everything was deleted. To empty a bucket, use the S3 console or `aws s3 rm --recursive`. Don't use `sls remove` for this: it removes the whole service

With `deleteRemoved: false`, unreadable files are logged and the others are uploaded.

## Some files are no longer uploaded

`.env`, `.env.*`, `.npmrc`, `.git`, `.aws/`, `.ssh/` and `.DS_Store` are left out. To publish one of them, allow it with `exclude: ['!.env.example']`.

Copies that are already in the bucket stay there, and the plugin warns about them. **Check that warning:** if a secret was published, delete the object and replace the secret.

## Symbolic links are followed

Links inside `localDir` were skipped, and are now uploaded. A link that points outside `localDir` is an error until you add its folder to `allowedLinkTargets`.

## Entries in the same bucket are kept apart

An entry no longer deletes, updates or uploads files in the folder of another entry. With one entry in the root and another in `docs/`, the first one used to delete the files of the second. The folder of a disabled entry is not deleted either.

Two entries with the same bucket and prefix are an error, unless both have `deleteRemoved: false`.

## `sls remove` respects `deleteRemoved: false`

It used to delete the files of every entry. If the bucket belongs to the stack, CloudFormation can't remove it while it has files, so empty it first or set `deleteRemoved: true`.

## Errors that were hidden

- Sync fails when S3 refuses to delete a file. Before, it reported success.
- `--bucket` with a name that is not in the configuration fails. Before, it did nothing and reported success.
- When an entry fails, the others finish first, including their metadata and tags, and every failure is reported.
