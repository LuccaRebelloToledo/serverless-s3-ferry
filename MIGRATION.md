# Migrating from 2.x to 3.0

3.0 changes what is deleted, what is uploaded and who can read it. Most projects only need the checklist below. The sections after it explain each change.

## Checklist

Before you update:

1. Use Node.js 24 or later, also in CI.
2. In scripts and CI, replace `sls s3ferry bucket -b <name>` with `sls s3ferry -b <name>`.
3. If a `bucketPrefix` has no `/` at the end, read [its section](#bucketprefix-is-always-a-folder). The files move to a folder.
4. If you ever removed `acl: public-read`, set `acl: private`. The old files can still be public. Skip this if the bucket has ACLs disabled, because then the old ACLs have no effect and S3 can refuse new ones.
5. Look for `ACL` in `params`. It was ignored, and now it is applied.
6. If your site needs `.env*`, `.npmrc`, `.git`, `.aws/`, `.ssh/` or `.DS_Store` files, allow them with `exclude`. They are no longer uploaded.
7. If your build creates links to other folders, add those folders to `allowedLinkTargets`.
8. If a `params` pattern has no slash, check that it can match in every folder.
9. If you use `sls offline start`, set `endpoint`.
10. If you use `sls remove` with `deleteRemoved: false`, empty the bucket first. The files are kept, and CloudFormation can't remove a bucket that has files.
11. If your deploy role has restricted permissions, compare it with the [list in the README](README.md#iam-permissions). `s3:GetObject` is now used in every deploy.

In the first deploy with 3.0:

- Try it in a test stage first, and read the warnings. They list excluded files that are already in the bucket, such as secrets, and `params` patterns that match nothing. Local files that were left out by `exclude` are not listed.
- It takes longer once, because the files that have options from `acl`, `params` or `defaultContentType` are updated.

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

A disabled entry no longer updates bucket tags, and its other options are not checked. Its `bucketNameKey` is only looked up to keep its folder, and it can be missing from the stack. In that case the plugin warns that the folder is not protected from other entries.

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

Copies that are already in the bucket stay there when you deploy, and the plugin warns about them. `sls remove` deletes them. **Check that warning:** if a secret was published, delete the object and replace the secret. Setting `acl: private` does not change these copies, so a public one stays public until you delete it.

## Symbolic links are followed

Links inside `localDir` were skipped, and are now uploaded. A link that points outside `localDir` is an error until you add its folder to `allowedLinkTargets`.

## Entries in the same bucket are kept apart

An entry no longer deletes, updates or uploads files in the folder of another entry. With one entry in the root and another in `docs/`, the first one used to delete the files of the second. The folder of a disabled entry is not deleted either.

Two entries with the same bucket and prefix are an error, unless both have `deleteRemoved: false`.

## `sls remove` respects `deleteRemoved: false`

It used to delete the files of every entry. If the bucket belongs to the stack, CloudFormation can't remove it while it has files, so empty it first or set `deleteRemoved: true`.

## Errors that were hidden

- Sync fails when S3 refuses to delete a file. Before, it reported success.
- `--bucket` with a name that is not in the configuration fails. Before 2.0.4, it did nothing and reported success.
- When an entry fails, the others finish first, including their metadata and tags, and every failure is reported.

## `acl` is only sent when you set it

The default `private` is gone. S3 already makes files private, and refuses most ACLs in buckets that have them disabled. An unknown ACL name is now an error.

## `params`

- A pattern without a slash matches in any folder. `index.html` now also matches `docs/index.html`. Write `/index.html` for the root only.
- Patterns also match names that start with a dot.
- `ContentType`, `Metadata` and `ACL` set here are used. Before, the plugin replaced them. **Check your `ACL` values:** one that was ignored, such as `public-read`, now makes files public.
- When several patterns match a file, their options are merged. The metadata step used to keep only the last one.
- An item with several patterns applies each one. Before, every option went to the first pattern.
- `params` with the wrong format, option names that start in lower case, such as `acl`, and `OnlyForStage` without a value are errors.
- A pattern with an empty folder name, such as `img//*.jpg`, is an error. It usually comes from an empty variable.
- Patterns that match no file are reported.

## Options are updated only when they change

Files with `params` used to be copied on every deploy, and changes to `acl` did not reach the other files when their content was the same. Now each file is updated once, when its options change.

- In the first deploy, files with options from `acl` or `params` are updated once. With `defaultContentType`, so are the files with an unknown extension.
- 2.x did not record the options it used, so options that you removed before or during the update stay in the files. **If you ever removed `acl: public-read`, the files that did not change since then are still public.** Set `acl: private` to fix the ones that are in `localDir` in one deploy. Archived files (Glacier) keep their ACL until you restore them and sync again, so sync right after the restore.
- `s3:GetObject` is now used for every file that is already in the bucket. Without it, files that have options or were uploaded in parts are uploaded again on every deploy, which removes tags that are not in `Tagging`. A warning tells you when this happens.
- In buckets with KMS encryption, unchanged files are no longer uploaded on every deploy. Files that 2.x uploaded are recognized too. Changing their options needs `kms:Decrypt` on the key.
- Files with spaces or accents in their names are now updated. Before, this step failed or created a second file with an encoded name.

## `OnlyForStage` uses the stage of the service

Without `--stage`, it now uses `provider.stage` or the default, `dev`. Before, these files were not uploaded.

A file that `OnlyForStage` reserves for another stage is no longer deleted when your build does not have it.

## Commands

| 2.x | 3.0 |
|---|---|
| `sls s3ferry bucket -b <name>` | `sls s3ferry -b <name>` |
| `s3ferry:sync`, `s3ferry:metadata`, `s3ferry:tags` | `sls s3ferry sync`, `sls s3ferry metadata`, `sls s3ferry tags` |

`-b` was ignored before 2.0.4, and the command synced every bucket. An empty `--bucket` is an error. In `sls s3ferry` and `sls s3ferry sync`, `--bucket` now also runs the `preCommand` of the other entries, because one build can fill several directories.

If another plugin uses the events of `sls s3ferry`, note that this command now only has the `s3ferry:sync` event, which also updates the metadata and the tags.

`--nos3ferry` now also disables the hooks in the `hooks` option.

## Offline needs an `endpoint`

Without `endpoint`, `sls offline start` used to sync with the real bucket. Now it does nothing and shows a warning. `IS_OFFLINE=false` and `IS_OFFLINE=0` no longer turn the offline mode on. When you are not offline, `endpoint` is still ignored, but now with a warning.

## The lifecycle rule is optional

The plugin no longer adds a lifecycle rule to every bucket. To keep it, set `abortIncompleteMultipartUploadDays: 7`. Entries in the same bucket now have one rule each, instead of replacing the rule of the others. Rules that 2.x added stay in the bucket, with the ID `s3-ferry-abort-incomplete-multipart`. Delete the rule yourself if you don't want it.
