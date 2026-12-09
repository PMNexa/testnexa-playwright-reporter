import type { FullConfig, FullResult, Reporter, Suite, TestCase } from "@playwright/test/reporter";

export interface TestNexaReporterOptions {
  /** TestNexa base URL, for example https://testnexa.example. Default: `TESTNEXA_URL` from the environment, else
   * from `.env` in the working directory. */
  url?: string;
  /** Project API token (`tnxp_...`, made by a Test Manager in the project, or by `init`). Never printed.
   * Default: `TESTNEXA_TOKEN` from the environment, else from `.env` in the working directory. */
  token?: string;
  /** Project key or id - checked against the token when finding or creating a cycle. */
  project?: string;
  /** An existing test cycle id. Omit and set `cycleName` to find or create one. */
  cycle?: string;
  /** Same as `cycle`. Default: `TESTNEXA_CYCLE_ID` from the environment (set by the runner daemon). */
  cycleId?: string;
  /** Keep the JSON payload in this file before posting it (`posted` turns true once it all went out), so a
   * run's results can be re-posted later. Default: `TESTNEXA_OUTPUT_FILE`. Used by the runner daemon. */
  outputFile?: string;
  /** Append one JSON line `{ref, id, status}` per test status change to this file. Default:
   * `TESTNEXA_PROGRESS_FILE`. Used by the runner daemon for live progress. */
  progressFile?: string;
  /** Test cycle name to find or create (with `build`): every shard lands in one cycle. */
  cycleName?: string;
  /** Build / version of the test object. */
  build?: string;
  /** Test environment, for a created cycle. */
  environment?: string;
  /** Upload screenshots, traces and videos: all (`true`), none (`false`), or of failed tests (default). */
  attachments?: boolean | "on-failure";
  /** Id of this CI run, the same in every shard: TestNexa combines their results (worst status wins).
   * Default: TESTNEXA_RUN_ID, else the CI's run id (GitHub Actions, GitLab, CircleCI, Buildkite, Azure, Jenkins). */
  runId?: string;
  /** A test that maps to no test case (TCO-26): `create-draft` (default) records it as an automated test
   * candidate and creates a Draft test case for it, which waits for approval (no test execution until approved
   * when the project runs approved test cases only); `record` only records the candidate; `off` drops it.
   * Creating test cases needs a token allowed to (`can_create_test_cases`), else TestNexa falls back to `record`. */
  discover?: "create-draft" | "record" | "off";
  // Default: `TESTNEXA_DISCOVER` from the environment, else `create-draft`.
  /** Print the run summary - created / used cycle, details, the cycle's link - and, on GitHub Actions
   * (`GITHUB_STEP_SUMMARY` set), append a Markdown summary to the job's step summary (default true).
   * `false`: print the one-line totals only and write no step summary. */
  summary?: boolean;
  /** Fail the Playwright run when results can't be sent (default false: warn only). */
  failOnError?: boolean;
  /** Tests per request (default 500). */
  chunkSize?: number;
  /** Request timeout in ms (default 30000). */
  timeout?: number;
  /** Where lines are printed (default console.log). */
  logger?: (line: string) => void;
}

export interface TestNexaEntry {
  ref: string;
  id: string;
  classname: string;
  name: string;
  status: "passed" | "failed" | "timedOut" | "interrupted" | "skipped";
  duration: number;
  retries: number;
  flaky: boolean;
  steps: { title: string; status: "passed" | "failed"; error?: string }[];
  /** Spec file relative to testDir, line, describe blocks + title, tags, annotations, Playwright project. */
  file: string;
  line: number | null;
  titlePath: string[];
  tags: string[];
  annotations: { type: string; description: string }[];
  project: string;
  message?: string;
  stack?: string;
}

export const FORMAT: "testnexa-playwright/2";
export const DISCOVER_MODES: ["create-draft", "record", "off"];
export const MAX_SUMMARY_FAILURES: 50;
export function baseOf(url: string | undefined): string;
export function parseDotEnv(text: string): Record<string, string>;
export function credentialsOf(
  options: { url?: string; token?: string },
  env?: Record<string, string | undefined>,
  cwd?: string,
): { url: string; token: string };
export function cycleUrl(url: string | undefined, cycle: string): string;
export function executionUrl(url: string | undefined, execution: string): string;
export function tally(entries: Pick<TestNexaEntry, "status">[]): { passed: number; failed: number; skipped: number };
export function totalsLine(
  total: number,
  cycle: { id: string; name?: string },
  counts: { passed: number; failed: number; skipped: number },
): string;
export function stepSummary(input: {
  url: string | undefined;
  cycle: { id: string; name?: string };
  total: number;
  counts: { passed: number; failed: number; skipped: number };
  failures: { title: string; status: string; key: string; execution: string }[];
  unmatched: number;
  /** Tests whose explicit id did not map them (TestNexa's `unmapped_ids`). */
  unmappedIds?: number;
  drafts: number;
  waiting: number;
}): string;
export function metadataOf(
  test: TestCase,
): Pick<TestNexaEntry, "file" | "line" | "titlePath" | "tags" | "annotations" | "project">;
export function automationId(test: TestCase): string;
export function titleOf(test: TestCase): { classname: string; name: string };
export function statusOf(test: TestCase): TestNexaEntry["status"];
export function toEntry(test: TestCase, ref: number | string): TestNexaEntry;
export function runIdOf(option?: string, env?: Record<string, string | undefined>): string;
export function reasonOf(body: unknown): string;
export function chunk(entries: TestNexaEntry[], size: number): TestNexaEntry[][];
export function attachmentsOf(
  test: TestCase,
  mode: TestNexaReporterOptions["attachments"],
): TestCase["results"][number]["attachments"];

export default class TestNexaReporter implements Reporter {
  constructor(options?: TestNexaReporterOptions);
  printsToStdio(): boolean;
  onBegin(config: FullConfig, suite: Suite): void;
  onTestEnd(test: TestCase): void;
  onEnd(result?: FullResult): Promise<{ status?: FullResult["status"] } | undefined>;
}
