# Changelog

All notable changes to `@testnexa/playwright-reporter`. The package follows
[Semantic Versioning](https://semver.org): until 1.0.0, a minor version may
change options or output; a patch version only fixes bugs.

A release is a tag `v<version>` on `main` whose version matches
`package.json`: `.github/workflows/reporter-release.yml` tests the package and
publishes it to npm with provenance, through npm trusted publishing.

## 0.7.0

- `npx @testnexa/playwright-reporter runner login|start|check` (TestNexa
  TCO-54): a runner daemon that runs tests when someone clicks Run in TestNexa.
  Device-code login registers the runner (token saved 0600, never printed);
  `start` sends `hello`, asks for work every 5 s, runs one job at a time.
  TestNexa sends refs, never a command: each ref is checked against the
  project's own `playwright test --list` (and the file must resolve inside
  `testDir`); unknown or unsafe refs are rejected and reported. Playwright runs
  from a fixed template without a shell (`--test-list`, needs Playwright
  1.50+; older versions are refused at start), the target base URL is checked
  against the local allowlist and passed as `TESTNEXA_BASE_URL`. Progress and
  a masked log tail every 2 s, cancel and timeout stop only the runner's own
  child process group, TestNexa downtime is retried with backoff without
  stopping the run, and the results are re-posted when the reporter could not
  send them. Config: `testnexa-runner.json`.
- Reporter: `cycleId` (alias of `cycle`), `outputFile` (keeps the payload,
  `posted` flag) and `progressFile` (one JSON line per test status) options;
  `TESTNEXA_CYCLE_ID`, `TESTNEXA_DISCOVER`, `TESTNEXA_OUTPUT_FILE` and
  `TESTNEXA_PROGRESS_FILE` set them from the environment.

## 0.6.1

- Prints why a test's explicit id (`@TC-<n>`, `@testnexa:<id>`, a `testnexa`
  annotation) did not map it - TestNexa's `unmapped_ids`: an id that matches no
  test case, or a key of a Draft test case that automated test discovery made
  for another test (TestNexa no longer maps a test there, TCO-32). The GitHub
  Actions step summary counts them. An older TestNexa sends none: no change.

## 0.6.0

- `npx @testnexa/playwright-reporter init` (bin `testnexa-playwright`): connects
  a Playwright project to TestNexa in one command - signs in through the
  browser (device-code login: a Test Manager approves and picks the test
  project, TestNexa issues a project API token named `playwright-init <host>
  <date>`, revocable with the other API tokens), writes `TESTNEXA_URL` /
  `TESTNEXA_TOKEN` to `.env` (asks before replacing a value, adds `.env` to
  `.gitignore`), adds the reporter to `playwright.config.*` (or prints the
  snippet), installs the package and prints the CI steps. `--yes` with
  `--url --project --token` for scripted setup. Needs a TestNexa server with
  CLI login (TCO-31).
- `url` / `token` default to `TESTNEXA_URL` / `TESTNEXA_TOKEN` from the
  environment, else from `.env` in the working directory.

## 0.5.1

Release pipeline only, no change to the reporter.

- Published from GitHub Actions through npm trusted publishing (OIDC): no npm
  token, provenance attached automatically. 0.5.0 was published by hand and
  has no provenance.

## 0.5.0

First release on the public npm registry.

- The package lives in its own public repository,
  [PMNexa/testnexa-playwright-reporter](https://github.com/PMNexa/testnexa-playwright-reporter)
  (moved out of TestNexa with its history). `repository`, `homepage` and
  `bugs` point there. Release tags are now `v<version>`.

- Run summary (TCO-25): the run ends with one line of totals and the test
  cycle's link, for example
  `[testnexa] 42 results → cycle "CI 1234" (39 passed, 2 failed, 1 skipped)`
  and `[testnexa] Open: https://testnexa.example/test-execution/cycles/<id>`.
- On GitHub Actions (`GITHUB_STEP_SUMMARY` set) the reporter appends a
  Markdown summary to the job's step summary: totals, the cycle's link, the
  failed tests (at most 50: title, test case key linked to its test
  execution), unmatched tests and Draft test cases.
- New option `summary` (default `true`). `false` prints the one-line totals
  only and writes no step summary.
- Every printed line is now redacted: the token never appears, even inside a
  cycle name or test title.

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
