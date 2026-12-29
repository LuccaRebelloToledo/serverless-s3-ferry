# Contributing to serverless-s3-ferry

Thanks for your interest in contributing! This guide will help you get started.

## Development Setup

1. Fork and clone the repository
2. Install dependencies:
   ```sh
   npm install
   ```
3. Build the project:
   ```sh
   npm run build
   ```
4. Run the test suite:
   ```sh
   npm test
   ```

## Code Style

This project uses [Biome](https://biomejs.dev/) for linting and formatting. Run the linter with:

```sh
npm run lint
```

[Husky](https://typicode.github.io/husky/) pre-commit hooks are configured to run lint-staged automatically, so linting is enforced on every commit.

## Testing

Tests are written with [Vitest](https://vitest.dev/) and follow the `*.test.ts` convention, colocated with the source files they cover.

Run tests:

```sh
npm test
```

Watch mode:

```sh
npm run test:watch
```

### Integration tests

These run the compiled plugin against [moto](https://docs.getmoto.org/), a local AWS server. They use fake credentials and refuse any address other than `127.0.0.1`.

Start the server with Docker:

```sh
docker run --rm -p 127.0.0.1:5055:5000 motoserver/moto:5.2.7
```

Or with Python:

```sh
pip install 'moto[server]==5.2.7'
moto_server -p 5055
```

Then build the plugin and run the tests:

```sh
npm run build
npm run test:integration
```

## Pull Request Process

1. Create a feature branch from `main`
2. Make your changes
3. Ensure all tests pass (`npm test`)
4. Ensure the linter is clean (`npm run lint`)
5. Open a pull request against `main`

## Releasing

For maintainers. A published version can't be replaced.

1. Bump the version in a release pull request and merge it.
2. Push the tag by its name, as in `git push origin v3.0.0`. It must match the version in `package.json`. Don't use `git push --tags`, because it can release old tags.
3. The Release workflow builds and tests the package. Then the `publish` job waits for an approval in the `npm` environment: open the run on GitHub and select **Review deployments**.
4. Before you approve, compare the SHA-256 in the summary of the run with a build of your own:
   ```sh
   git clone --branch v3.0.0 --depth 1 https://github.com/LuccaRebelloToledo/serverless-s3-ferry.git release-check
   cd release-check
   npm ci --ignore-scripts && npm run build && npm pack --ignore-scripts
   shasum -a 256 serverless-s3-ferry-*.tgz
   ```
   Use the Node.js version in `.nvmrc`. A different result means that something changed the package during the build.

npm accepts the package only from this workflow, as a [trusted publisher](https://docs.npmjs.com/trusted-publishers) with these values: repository `LuccaRebelloToledo/serverless-s3-ferry`, workflow `release.yml`, environment `npm`, and `npm publish` as an allowed action.

A fix for 2.x is released from a branch of the last 2.x tag. Copy this workflow to it, remove the `test:dist` and integration test steps, which 2.x does not have, and add `--tag release-2.x` to `npm publish`, so that `latest` stays on 3.x.

## Reporting Issues

Use the [GitHub issue tracker](https://github.com/LuccaRebelloToledo/serverless-s3-ferry/issues) to report bugs or request features.

For security vulnerabilities, please see [SECURITY.md](SECURITY.md).
