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

A disabled entry no longer updates metadata or bucket tags, its `bucketNameKey` is not looked up, and its other options are not checked.

## `preCommand`

- It runs in the service directory instead of the directory where you typed the command.
- The sync fails if it takes more than 10 minutes, instead of 2. Change the limit with `preCommandTimeout`, in seconds. Processes that the command started can keep running after that.
- Different commands that build the same `localDir`, or one inside another, are an error. Only the last build would be left, and it would be published to every bucket. Use separate directories, or one command that builds everything.
- Error messages no longer show the command, because it can contain secrets.
