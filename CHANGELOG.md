# Changelog

All notable changes to `@testnexa/playwright-reporter`. The package follows
[Semantic Versioning](https://semver.org): until 1.0.0, a minor version may
change options or output; a patch version only fixes bugs.

A release is a tag `reporter-v<version>` on `main`/`develop` whose version
matches `package.json`: `.github/workflows/reporter-release.yml` tests the
package and publishes it to npm with provenance.

## 0.4.1

- The run says "waiting for approval" only for Draft test cases TestNexa
  held back (the project runs approved test cases only); drafts that already
  got a test execution are not called waiting (TCO-26 QA).

## 0.4.0

- Automated test discovery (TCO-26): new `discover` option, default
  `'create-draft'`. A test that maps to no test case is recorded as an
  automated test candidate and gets a Draft test case (title, `test.step`
  titles as steps, folder `Automated/<spec path>`, tags), which waits for
  approval. `'record'` keeps the candidate only; `'off'` is the old
  behaviour. Needs a TestNexa server with TCO-26.
- Payload `testnexa-playwright/2`: each test also sends `file`, `line`,
  `titlePath`, `tags`, `annotations` and `project`.
- The run prints the Draft test cases created and those waiting for approval.

## 0.3.0

First release on the public npm registry: `npm i -D @testnexa/playwright-reporter`.

- Package metadata for npm: MIT license, `repository`, `homepage`, `bugs`,
  `keywords`, `publishConfig.access: public`. The tarball holds only `src/`,
  `README.md`, `LICENSE` and `package.json`.
- README: install from npm instead of a tarball built from the repository.

## 0.2.0

- `runId` option (default: `TESTNEXA_RUN_ID` or the CI's own run id): the
  shards of one CI run combine into one result per test, worst status wins
  (TCO-17).
- Warnings show the server's field errors (for example a completed cycle).

## 0.1.0

- First version (TCO-17): one test execution per mapped test in a test cycle,
  with status, duration, error, retries, step results and failure attachments.
  Mapping by `testnexa` annotation, `@TC-n` / `@testnexa:<id>` tag, or title
  path. Sharded runs combine into one cycle by run id.
