# @testnexa/playwright-reporter

A [Playwright](https://playwright.dev) reporter that sends a test run's results
to **TestNexa**: one test execution per mapped test, in a test cycle, with its
status, duration, error, retries, step results and failure attachments
(screenshots, traces, videos). Every result is a test log entry and is audited,
like any other result in TestNexa.

Plain ESM JavaScript with TypeScript types. No runtime dependencies: it uses
Node 18+ `fetch`. Needs `@playwright/test` 1.42 or newer.

## Quick start: `init`

In your Playwright project:

```sh
npx @testnexa/playwright-reporter init --url https://testnexa.example
```

It prints a code and opens TestNexa in the browser. Sign in, check that the
code matches, pick the test project (or make one) and approve. Then `init`:

1. receives a new **project API token** for that project, named
   `playwright-init <computer> <date>` (listed in TestNexa under Project
   settings → API tokens, where you can revoke it). The token is never printed;
2. writes `TESTNEXA_URL` and `TESTNEXA_TOKEN` to `.env` (asks before replacing
   an existing value) and adds `.env` to `.gitignore`;
3. adds the reporter to `playwright.config.{ts,js,mjs,cjs}` with `project`,
   `cycleName` / `build` from GitHub Actions and `discover: 'create-draft'`.
   When it can't change the file safely, it prints the snippet instead;
4. installs this package with your package manager (npm, pnpm, yarn or bun,
   from the lockfile);
5. prints the next steps: `npx playwright test`, the CI secret
   (`gh secret set TESTNEXA_TOKEN`) and the workflow step.

Running it again changes nothing that is already set up, and asks before it
replaces the token. Only a Test Manager of the project can approve. The code
expires after 10 minutes and works once; **Deny** in the browser stops `init`.

Scripted setup, no questions and no browser (a token made in TestNexa):

```sh
npx @testnexa/playwright-reporter init --yes --url https://testnexa.example --project SHOP --token "$TESTNEXA_TOKEN"
```

Other options: `--no-open` (only print the link), `--skip-install`,
`--cwd <dir>`, `--help`.

## Install

```sh
npm i -D @testnexa/playwright-reporter
# or: pnpm add -D @testnexa/playwright-reporter / yarn add -D @testnexa/playwright-reporter
```

It is published on the public npm registry. From 0.5.1 on, every version is
published from GitHub Actions with
[provenance](https://docs.npmjs.com/generating-provenance-statements): npm shows
the workflow run and commit it was built from. Changes per version are in
[CHANGELOG.md](./CHANGELOG.md).

Source: [PMNexa/testnexa-playwright-reporter](https://github.com/PMNexa/testnexa-playwright-reporter).
TestNexa itself pulls this repository in as a git submodule at
`packages/playwright-reporter` and installs it by path
(`npm i -D ../packages/playwright-reporter`).

### Releasing (maintainers)

1. Bump `version` in `package.json` and add a `## <version>` section to
   `CHANGELOG.md`, in a PR to `main`. The PR runs `reporter-release / dry-run`
   on Node 18, 20 and 22: unit tests, the package contents check
   (`npm run pack:check`) and `npm publish --dry-run`.
2. After it is merged, tag the merge commit and push the tag:
   `git tag v<version> && git push origin v<version>`.
3. The tag runs `reporter-release / publish`: the tests again, the tag must equal
   `v<package.json version>`, then `npm publish --access public` through npm
   [trusted publishing](https://docs.npmjs.com/trusted-publishers) (GitHub OIDC,
   no npm token; provenance is automatic). The package's Trusted Publisher on
   npmjs.com is `PMNexa` / `testnexa-playwright-reporter` / `reporter-release.yml`.
   Keep no `NPM_TOKEN` secret on this repository: npm tokens can only stage a
   version, and a token in the environment takes precedence over OIDC.
4. In TestNexa, bump the `packages/playwright-reporter` submodule to the
   released commit (its CI runs the reporter against the backend).

## Configure

You need a **project API token** (`tnxp_...`). A Test Manager makes it in
TestNexa under **Project settings → API tokens** (`/project-settings`, API
`projects/<id>/api-tokens`); the **Automation setup** tab there has the
instance URL, the project id and ready-to-copy snippets. It is shown once.
Keep it in a CI secret.

```js
// playwright.config.ts
export default defineConfig({
  reporter: [
    ['list'],
    ['@testnexa/playwright-reporter', {
      url: process.env.TESTNEXA_URL,          // e.g. https://testnexa.example (default: TESTNEXA_URL, else .env)
      token: process.env.TESTNEXA_TOKEN,      // project API token (default: TESTNEXA_TOKEN, else .env)
      project: 'DEMO',                        // project key or id
      cycle: process.env.TESTNEXA_CYCLE,      // an existing test cycle id, OR omit it and set cycleName
      cycleName: `CI ${process.env.GITHUB_RUN_ID}`,
      build: process.env.GITHUB_SHA,          // build / version of the test object
      environment: 'staging',
    }],
  ],
});
```

| Option | Default | Meaning |
|---|---|---|
| `url` | `TESTNEXA_URL` | TestNexa base URL. Default: the `TESTNEXA_URL` environment variable, else `.env` in the working directory. |
| `token` | `TESTNEXA_TOKEN` | Project API token. Never printed. Default: `TESTNEXA_TOKEN`, else `.env`. |
| `project` | - | Project key or id. Checked against the token when a cycle is found or created. |
| `cycle` | - | Id of an existing test cycle. |
| `cycleName` | - | Used when `cycle` is not set: the open test cycle with this name and `build` is used, or created. |
| `build` | `""` | Build of the test object, for a found or created cycle. |
| `environment` | `""` | Test environment of a created cycle. |
| `attachments` | `'on-failure'` | Upload attachments of failed tests (`'on-failure'`), of every test (`true`), or none (`false`). 50 MB per file at most. |
| `runId` | CI's run id | Id of this CI run, the same in every shard. Default: `TESTNEXA_RUN_ID`, else GitHub Actions (`GITHUB_RUN_ID` + attempt), GitLab, CircleCI, Buildkite, Azure Pipelines or Jenkins. |
| `discover` | `'create-draft'` | What happens to a test that maps to no test case. See [Automated test discovery](#automated-test-discovery). |
| `summary` | `true` | Print the run summary (details and the cycle's link) and, on GitHub Actions, append a step summary. `false`: print the one-line totals only. See [Run summary](#run-summary). |
| `failOnError` | `false` | Fail the Playwright run when the results can't be sent. |
| `chunkSize` | `500` | Tests per request. Large runs are sent in several requests. |
| `timeout` | `30000` | Request timeout in ms. |

## Mapping a test to a test case

Each Playwright test maps to a TestNexa test case by its automation ID. The
first source that matches wins:

1. **Annotation**, `type: 'testnexa'`. Its description is the test case's
   *Automation ID* (`automation_ref`) or its key:
   ```js
   test('logs in', { annotation: { type: 'testnexa', description: 'TC-123' } }, async ({ page }) => { ... });
   ```
2. **Tag** shaped like a test case key, for example `@TC-123`. Or any automation ID
   after `@testnexa:`, for example `@testnexa:checkout.pay`:
   ```js
   test('adds an item', { tag: ['@smoke', '@TC-123'] }, async ({ page }) => { ... });
   ```
3. **Title path.** The test case's *Automation ID* equals `<file>.<describe › … › title>`,
   for example `cart.spec.ts.Cart › adds an item`, or just `<describe › … › title>`.
   That is the `classname.name` Playwright's JUnit reporter writes, so the same
   Automation ID works for a JUnit XML import too.

A test that maps to nothing is handled by the `discover` option (next
section). By default it becomes a Draft test case, so you don't need to map
anything before the first run.

## Automated test discovery

`discover` decides what happens to a test that maps to no test case:

| `discover` | What happens |
|---|---|
| `'create-draft'` (default) | TestNexa records the test as an **automated test candidate** and creates a **Draft** test case for it. Title: the test title. Test steps: the top-level `test.step` titles, in order. Automation: automated, with the title path as its Automation ID, so the next run maps it. Folder: `Automated/<spec path>` (made if missing). Tags: copied, without `@TC-…` / `@testnexa:…`. |
| `'record'` | TestNexa records the automated test candidate only. No test case is created. |
| `'off'` | Nothing is recorded. The test is listed as unmatched. This was the behaviour before 0.4.0. |

- **Approval still applies.** A Draft test case waits for approval. While the
  project runs approved test cases only, it gets no test execution: its result
  is kept on the candidate, and the run prints it as waiting for approval. Once
  a person approves it, the next run records an execution pinned to the
  approved version. In a project without that rule, the draft runs right away.
- **Once per test.** The candidate is unique per project by its title path
  (`<file>.<describe › … › title>`). Another shard, a retry or a second run
  never creates a second candidate or test case. A test that runs in several
  Playwright projects (browsers) is one candidate.
- **Ignored stays ignored.** An ignored candidate never becomes a test case.
- **Permissions.** Creating test cases needs a project API token that may
  create them (`can_create_test_cases`, on by default when a Test Manager
  makes the token), or a person with the right to create test cases. Without
  it, TestNexa falls back to `record` and the run prints why.
- Every created candidate and test case gets audit log rows, with the token as
  the actor.
- **A key never maps to another test's draft.** Draft test cases take the
  project's next keys. So a `@TC-5` tag that named no test case yet would land on
  whatever test the later draft `TC-5` was made for. TestNexa (with TCO-32)
  never maps a test by key to a test case discovery made for another test: the
  test maps by its title path instead. The run prints why its id was not used,
  also for an id that matches no test case:

  ```
  [testnexa] Id TC-5 of cart.spec.ts › Cart › adds an item not used: TC-5 was made by automated test discovery for another automated test (auth.spec.ts.logs in), so this test is not mapped by that key.
  ```

```
[testnexa] Sent 42 results to test cycle 01a2…: 3 executions created, 38 updated (39 passed, 2 failed, 1 skipped).
[testnexa] 2 new tests linked as Draft test cases (waiting for approval): TC-41, TC-42
[testnexa] 2 Draft test cases wait for approval: their results were not recorded.
[testnexa] 42 results → cycle "CI 1234" (39 passed, 2 failed, 1 skipped)
[testnexa] Open: https://testnexa.example/test-execution/cycles/01a2…
```

With `discover: 'off'`, unmatched tests are listed and nothing is recorded:

```
[testnexa] 1 tests matched no test case (nothing recorded for them):
[testnexa]   - cart.spec.ts › Cart › removes an item
```

## Run summary

The run ends with its totals and a link to the test cycle in TestNexa:

```
[testnexa] 42 results → cycle "CI 1234" (39 passed, 2 failed, 1 skipped)
[testnexa] Open: https://testnexa.example/test-execution/cycles/01a2…
```

The link is built from `url` (a trailing slash is fine). The counts are the
run's own results: failed includes timed out and interrupted tests; a flaky
test counts as passed.

**GitHub Actions.** When `GITHUB_STEP_SUMMARY` is set (it is in every GitHub
Actions job), the reporter appends a Markdown block to the job's step
summary. It never overwrites what other steps wrote, and each shard adds its
own block. The block holds:

- the totals and a link to the test cycle,
- the failed tests, at most 50: title, test case key linked to its test
  execution (or "not matched"), status,
- how many tests matched no test case, and how many Draft test cases were
  created (and how many wait for approval).

Without `GITHUB_STEP_SUMMARY`, no file is written.

**Quiet runs.** `summary: false` prints the one-line totals only: no cycle
line, no details, no link, and no step summary. Warnings (TestNexa
unreachable, a bad token, an attachment not uploaded) are still printed.

The token is never printed or written, in any of these outputs.

## What is recorded

| Playwright | TestNexa |
|---|---|
| passed | Passed |
| failed, timedOut, interrupted | Failed |
| skipped | Skipped |
| flaky (failed, then passed on a retry) | Passed. Notes: "Flaky: passed on retry (n retries)." |

- **Duration**: the time of all tries, in seconds.
- **Error**: the message and stack of the failed try go in the actual result.
- **Retries**: in the execution's notes.
- **Steps**: top-level `test.step`s become step results by position: the first
  `test.step` is step 1 of the test case, and so on. Steps with no matching
  test step are ignored.
- **Attachments**: screenshots, traces, videos and other attachments go on the
  test execution (see the `attachments` option). They are listed on its run
  screen.
- A test that runs in several Playwright projects (browsers) is one test
  execution. It is Failed if it failed in any of them.
- The project's "approved test cases only" rule applies. A refused test case is
  printed.

Each post is a new attempt in the test log, pinned to the test case's latest
version. Every execution written gets audit log rows.

## When TestNexa can't be reached

A bad token, a wrong URL or TestNexa being down never changes the Playwright
run's result. The reporter prints a warning instead:

```
[testnexa] TestNexa answered 401 (check the project API token): Unknown or revoked project API token. Results were not sent; the test run's result is unchanged.
```

Set `failOnError: true` to fail the run instead. The token is never printed.

## Sharded runs

Every shard (`--shard=1/4` …) sends its own results. They all land in one test
cycle if you either pass the same `cycle` id to every shard, or set `cycleName`
and `build`. Then the first shard creates the cycle and the others find it. A
completed cycle is never reused: a new one is created.

One test can run in several shards, for example its `chromium` copy in shard 1
and its `firefox` copy in shard 2. Each shard sends the run id (`runId`).
TestNexa combines results of the same run on one test execution, and the worst
status wins: a pass sent by a later shard never hides a failure sent by an
earlier one. A new run, such as a re-run after a fix, starts over and can turn
Failed into Passed. On GitHub Actions, GitLab, CircleCI, Buildkite, Azure
Pipelines and Jenkins the run id is found automatically. Elsewhere, set
`TESTNEXA_RUN_ID` to the same value in every shard. Without a run id, the result
sent last counts.

## GitHub Actions

```yaml
jobs:
  e2e:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        shard: [1, 2, 3]
    steps:
      - uses: actions/checkout@v5
      - uses: actions/setup-node@v5
        with:
          node-version: 22
      - run: npm ci
      - run: npx playwright install --with-deps
      - run: npx playwright test --shard=${{ matrix.shard }}/3
        env:
          TESTNEXA_URL: https://testnexa.example
          TESTNEXA_TOKEN: ${{ secrets.TESTNEXA_TOKEN }}
```

With `cycleName: \`CI ${process.env.GITHUB_RUN_ID}\`` and
`build: process.env.GITHUB_SHA` in the config, the three shards write into one
test cycle per workflow run.

## Runner: run tests from TestNexa's Run button

`npx @testnexa/playwright-reporter runner` turns your machine into a
**runner**: you click **Run** on an automated test case or a test suite in
TestNexa, the runner executes those tests locally with Playwright and the
results land in a test cycle. It only makes outbound HTTPS calls (no open
port) and needs **Playwright 1.50 or newer** (`--test-list`) and Node 18+.

1. Next to `playwright.config`, create `testnexa-runner.json`:

   ```json
   {
     "url": "https://testnexa.example",
     "project": "SHOP",
     "name": "linh-laptop",
     "cwd": ".",
     "testDir": "tests",
     "defaultBaseURL": "http://localhost:3000",
     "allowedBaseURLs": ["http://localhost:3000", "https://staging.example.com"]
   }
   ```

   | Key | Meaning |
   |---|---|
   | `url`, `project` | TestNexa and the test project key. |
   | `name` | The runner's name in TestNexa (default: the host name). |
   | `cwd` | Where Playwright runs (relative to this file). |
   | `testDir` | Only tests whose file resolves inside it (symlinks followed) ever run. |
   | `playwrightConfig` | Optional: the config file, when it is not the default one in `cwd`. |
   | `defaultBaseURL` / `allowedBaseURLs` | The target of a run: TestNexa may pick one of these per run; anything else is refused. An empty list allows the default only. |
   | `timeoutMinutes` | Optional cap (1-120) on the run timeout TestNexa sends (default 30, max 120). |

   The run's target is passed as `TESTNEXA_BASE_URL`; make the config use it:
   `use: { baseURL: process.env.TESTNEXA_BASE_URL ?? 'http://localhost:3000' }`
   (`runner check` warns when it does not).
2. `npx @testnexa/playwright-reporter runner login` - opens TestNexa; check the
   code, pick the test project and approve (Tester and above). The runner
   token (`tnxr_...`) is saved in `~/.config/testnexa/` (mode 0600,
   `TESTNEXA_RUNNER_HOME` to change the folder) and never printed.
3. `npx @testnexa/playwright-reporter runner check` - Playwright version, the
   tests the runner sees, the base URLs.
4. `npx @testnexa/playwright-reporter runner start` - waits for runs (asks every
   5 s) and runs them one at a time. Ctrl+C stops it (a running run ends
   `cancelled`, reason `runner_stopped`). One daemon per runner token.

What a run does, and why it is safe:

- **TestNexa never sends a command.** A run request carries refs (the test's
  `classname.name`, or its explicit id) - never a command, path or option.
  The runner lists its own tests (`playwright test --list`) and accepts a ref
  only when a local test has it and that test's file is inside `testDir`;
  anything else is **rejected** with a reason (`unknown_ref`,
  `outside_test_dir`, `title_not_listable`) and shown on the run in TestNexa.
- The command is fixed: `node <your @playwright/test>/cli.js test
  --test-list <file> --reporter=line,<this reporter>`, spawned **without a
  shell**, in `cwd`. The `--test-list` file holds the runner's own
  `file › describe › title` lines. A ref like `; rm -rf ~` is just an unknown
  ref.
- Results go through this reporter to the run's test cycle (`TESTNEXA_CYCLE_ID`,
  `discover: record`, run id `runner:<run id>`), like a CI run. If TestNexa is
  down when Playwright ends, the runner keeps the payload and re-posts it.
- Live progress: each test's status and the output (TestNexa tokens and
  environment values named like `*TOKEN*` / `*SECRET*` / `*PASSWORD*`
  masked) at most every 2 s.
- **Cancel** in TestNexa or the run's **timeout** stops Playwright: SIGTERM to
  the runner's own child process group, SIGKILL 10 s later - nothing else is
  ever killed.
- TestNexa down: the runner retries with backoff (1 s ... 60 s) and a running
  Playwright keeps going. If the daemon itself dies mid-run, the next start
  reports that run as `error` (`runner_restarted`).
- Revoked in TestNexa: the next call fails with 401, the runner stops its child
  and exits (code 3); log in again to register a new runner.

## API (what the reporter calls)

All requests send `Authorization: Bearer <project API token>`.

- `POST /api/v1/cycles/find-or-create`. Body `{project, name, build, test_environment}`.
- `POST /api/v1/cycles/<id>/results`. `Content-Type: application/json`, body
  `{"format": "testnexa-playwright/2", "run": "<run id>", "discover": "create-draft", "tests": [{ref, id, classname, name, status, duration, message, stack, retries, flaky, steps: [{title, status, error}], file, line, titlePath, tags, annotations, project}]}`.
  The server still reads `testnexa-playwright/1` (no discovery).
  The response lists `created`, `updated`, `refused`, `unmatched`,
  `unmapped_ids` (`{id, classname, name, reason, ref}`: why a test's explicit id did not map it),
  `executions` (`ref` → test execution) and, unless `discover` is `off`,
  `discovered`: `{mode, reason, created_cases, recorded, pending_approval}`. It is the same endpoint as the JUnit
  XML import.
- `POST /api/v1/cycles/<id>/results/attachments`. Multipart `test_execution`, `file`, `name`.

The runner (runner token `tnxr_...`): `POST runner/hello`, `runner/heartbeat
{running}`, `runner/claim` (200 `{run}` or 204), `runner/runs/<id>/start
{accepted, rejected}`, `runner/runs/<id>/progress {tests, log}`,
`runner/runs/<id>/finish {status, exit_code, reason}`; device-code login with
`cli-login/start {purpose: "runner", client_name, host_label}`.

## Development

```sh
npm test     # unit tests, mocked fetch
npm run pack:check   # what `npm publish` would upload
```

The end-to-end test against a real TestNexa backend lives in TestNexa
(`scripts/ci/reporter-e2e.sh`, `e2e/95-playwright-reporter.spec.mjs`) and runs
in its CI on the submodule's pinned commit.
