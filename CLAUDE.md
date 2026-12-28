# serverless-s3-ferry

Serverless Framework v4 plugin that syncs local directories to S3. Published to npm.

## Workflow

- Features and bug fixes are test-first: write the test, run it, and show the failing output before implementing. It must fail for the expected reason. Config, docs and dependency changes are exempt.
- Before opening a PR that touches `src`, run `/code-review` and `/security-review`. Fix the findings, then review only the delta. Repeat until no important finding remains.
- Never commit to `main`. Push or open a PR only when asked.
- Keep each PR to one topic. Report unrelated problems instead of fixing them.

## Orchestration

The main session plans, delegates, verifies and decides. Delegate work that splits into independent parts or needs a lot of reading. Do small edits and lookups directly.

| Task | Model | Effort |
|---|---|---|
| Searches, inventories, mechanical edits | haiku | low |
| Well-specified code, tests, docs | sonnet | medium |
| Performance analysis, multi-file refactors | sonnet | high |
| Deletion path, security, API design, hard bugs | opus | high |

- Give each subagent the goal, the files, the limits and the expected output.
- Subagents that edit in parallel must not share files.
- Verify findings in the code before reporting or fixing them.
- Reviews: `/code-review medium` by default, `high` when the deletion path, credentials or public options change.
- Delta reviews: `/code-review medium`, `high` when the fix touches deletion, credentials or what gets uploaded.

## Tests

- When a test fails, fix the code. Change the test only if the expected behavior changed, and say so explicitly.
- Never weaken assertions, lower coverage thresholds or widen the coverage `exclude` list.
- Test behavior, not implementation. Mock AWS. Use real temporary files for the filesystem, and spy on `fs` only for cases a real file can't reproduce reliably, such as permission errors or multi-terabyte sizes.

## Project constraints

- Never run `serverless deploy`, `s3ferry` commands or the AWS CLI against a real account. Use mocks.
- `deleteRemoved` deletes bucket objects. Any change on that path needs a test proving what must NOT be deleted.
- The plugin is CommonJS (`module.exports`). Do not convert it to ESM.
- Plugin options in `serverless.yml` are public API. Update the README when they change.
- Raising `engines`, or removing or changing the default of a public option, is a breaking change: add a `BREAKING CHANGE` footer to the commit. Bump the version only in a release PR.
- Ask before adding a production dependency.

## Done means

These pass on the Node.js version in `.nvmrc`:

```sh
npm run lint:ci && npm run coverage && npm run build && npm run test:dist && npm run test:integration
```

`test:dist` loads the compiled plugin, because the unit tests only run `src`. `test:integration` runs it against a local AWS server, which must be started first (see CONTRIBUTING.md).
