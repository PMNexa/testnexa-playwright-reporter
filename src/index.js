// @testnexa/playwright-reporter - sends a Playwright run's results to
// TestNexa (TCO-17): one batched JSON post (chunked for large runs) to
// `POST /api/v1/cycles/<id>/results` in `onEnd`, then failure attachments.
// No runtime dependencies: Node 18+ `fetch`, `FormData`, `Blob`.
import { appendFileSync, readFileSync } from "node:fs";
import { appendFile, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

export const FORMAT = "testnexa-playwright/2";
/** What TestNexa does with a test that maps to no test case (TCO-26). */
export const DISCOVER_MODES = ["create-draft", "record", "off"];
const PREFIX = "[testnexa]";
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
/** Failed tests listed in the GitHub Actions step summary at most. */
export const MAX_SUMMARY_FAILURES = 50;
const FAILED = new Set(["failed", "timedOut", "interrupted"]);
const PROGRESS_STATUS = { timedOut: "timed_out" };
// A tag that is a test case key (`@TC-123`), or any automation id after `@testnexa:`.
const KEY_TAG = /^@([A-Za-z][A-Za-z0-9_]*-\d+)$/;
const ID_TAG = /^@testnexa:(.+)$/i;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;

const clean = (text) => (text == null ? "" : String(text).replace(ANSI, ""));

/** The automation id of a test: a `testnexa` annotation, else a `@TC-123`
 * (or `@testnexa:<id>`) tag, else "" (the title path maps it). */
export function automationId(test) {
  const annotation = (test.annotations ?? []).find(
    (row) => String(row?.type ?? "").toLowerCase() === "testnexa" && row.description,
  );
  if (annotation) return String(annotation.description).trim();
  const tags = [...(test.tags ?? []), ...(String(test.title ?? "").match(/@\S+/g) ?? [])];
  for (const tag of tags) {
    const id = ID_TAG.exec(tag) ?? KEY_TAG.exec(tag);
    if (id) return id[1].trim();
  }
  return "";
}

/** `classname` + `name` as Playwright's JUnit reporter names a test (file,
 * then describe blocks and title joined with " › ") - what TCO-9's JUnit
 * import matches on `automation_ref`. */
export function titleOf(test) {
  const path = typeof test.titlePath === "function" ? test.titlePath() : [test.title];
  // [root, project, file, ...describes, title]
  if (path.length >= 4) return { classname: path[2], name: path.slice(3).join(" › ") };
  return { classname: "", name: path[path.length - 1] ?? "" };
}

/** What TestNexa keeps about a test for automated test discovery: spec
 * file (relative to testDir), line, title path (describe blocks + title),
 * tags, annotations and the Playwright project (browser) it ran in. */
export function metadataOf(test) {
  const path = typeof test.titlePath === "function" ? test.titlePath() : [test.title];
  return {
    file: path.length >= 4 ? String(path[2]).replace(/\\/g, "/") : "",
    line: test.location?.line ?? null,
    titlePath: path.length >= 4 ? path.slice(3).map(String) : [String(path[path.length - 1] ?? "")],
    tags: [...(test.tags ?? [])].map(String),
    annotations: (test.annotations ?? [])
      .filter((row) => row && row.type)
      .map((row) => ({ type: String(row.type), description: row.description == null ? "" : String(row.description) })),
    project: path.length >= 4 ? String(path[1] ?? "") : "",
  };
}

/** The status TestNexa records: passed / failed / timedOut / interrupted /
 * skipped (the server maps the last three to Fail). Flaky counts as passed;
 * an expected failure (`test.fail()`) that failed is a pass. */
export function statusOf(test) {
  const results = test.results ?? [];
  const last = results[results.length - 1];
  const outcome = typeof test.outcome === "function" ? test.outcome() : undefined;
  if (outcome === "skipped" || !last) return "skipped";
  if (outcome === "flaky" || outcome === "expected") return "passed";
  if (outcome === "unexpected") return last.status === "passed" ? "failed" : last.status;
  return last.status === "skipped" ? "skipped" : last.status;
}

function stepsOf(result) {
  return (result?.steps ?? [])
    .filter((step) => step.category === "test.step")
    .map((step) => ({
      title: clean(step.title),
      status: step.error ? "failed" : "passed",
      ...(step.error ? { error: clean(step.error.message ?? step.error.value ?? "") } : {}),
    }));
}

/** One test's entry in the JSON payload (`ref` = its index, to find its
 * test execution for attachments). */
export function toEntry(test, ref) {
  const results = test.results ?? [];
  const status = statusOf(test);
  const decider =
    status === "passed"
      ? [...results].reverse().find((row) => row.status === "passed")
      : [...results].reverse().find((row) => row.status !== "passed") ?? results[results.length - 1];
  const entry = {
    ref: String(ref),
    id: automationId(test),
    ...titleOf(test),
    ...metadataOf(test),
    status,
    duration: results.reduce((sum, row) => sum + (row.duration ?? 0), 0) / 1000,
    retries: Math.max(0, results.length - 1),
    flaky: status === "passed" && results.some((row) => row.status !== "passed" && row.status !== "skipped"),
    steps: stepsOf(decider),
  };
  if (status !== "passed" && status !== "skipped" && decider) {
    const error = decider.error ?? decider.errors?.[0];
    entry.message = clean(error?.message ?? error?.value ?? "");
    entry.stack = clean(error?.stack ?? "");
  }
  return entry;
}

/** Splits entries into chunks of about `size`, keeping every entry of one
 * test (same id or title - several browser projects) in one chunk so the
 * server combines them. */
export function chunk(entries, size) {
  const groups = new Map();
  for (const entry of entries) {
    const key = entry.id ? `id:${entry.id}` : `t:${entry.classname}.${entry.name}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const chunks = [];
  let current = [];
  for (const group of groups.values()) {
    if (current.length && current.length + group.length > size) {
      chunks.push(current);
      current = [];
    }
    current.push(...group);
  }
  if (current.length) chunks.push(current);
  return chunks;
}

/** Which of a test's attachments to upload under the `attachments` option. */
export function attachmentsOf(test, mode) {
  if (mode === false || mode === "off") return [];
  const status = statusOf(test);
  const failed = status !== "passed" && status !== "skipped";
  if (mode !== true && !failed) return [];
  return (test.results ?? [])
    .filter((result) => mode === true || result.status !== "passed")
    .flatMap((result) => result.attachments ?? [])
    .filter((row) => row.path || row.body);
}

/** The id of this CI run, shared by all its shards, so TestNexa combines
 * their results (a failure in one shard is never hidden by a pass in
 * another). From `runId`, else TESTNEXA_RUN_ID, else the CI's run id. */
export function runIdOf(option, env = process.env) {
  if (option) return String(option);
  if (env.TESTNEXA_RUN_ID) return env.TESTNEXA_RUN_ID;
  if (env.GITHUB_RUN_ID) return `github-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT ?? "1"}`;
  if (env.CI_PIPELINE_ID) return `gitlab-${env.CI_PIPELINE_ID}`;
  if (env.CIRCLE_WORKFLOW_ID) return `circleci-${env.CIRCLE_WORKFLOW_ID}`;
  if (env.BUILDKITE_BUILD_ID) return `buildkite-${env.BUILDKITE_BUILD_ID}`;
  if (env.BUILD_BUILDID && env.TF_BUILD) return `azure-${env.BUILD_BUILDID}`;
  if (env.BUILD_TAG) return `jenkins-${env.BUILD_TAG}`;
  return "";
}

/** `KEY=value` lines of a `.env` file (comments, `export `, quotes handled). */
export function parseDotEnv(text) {
  const values = {};
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length >= 2) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    values[match[1]] = value;
  }
  return values;
}

/** `url` / `token` when the config leaves them out: `TESTNEXA_URL` /
 * `TESTNEXA_TOKEN` from the environment, else from `.env` in the working
 * directory (what `init` writes, TCO-31). */
export function credentialsOf(options, env = process.env, cwd = process.cwd()) {
  let url = options.url || env.TESTNEXA_URL || "";
  let token = options.token || env.TESTNEXA_TOKEN || "";
  if (!url || !token) {
    let file = {};
    try {
      file = parseDotEnv(readFileSync(join(cwd, ".env"), "utf8"));
    } catch {
      // no .env: nothing to read
    }
    url = url || file.TESTNEXA_URL || "";
    token = token || file.TESTNEXA_TOKEN || "";
  }
  return { url, token };
}

/** A readable reason from a TestNexa error body: its field errors, else its message. */
export function reasonOf(body) {
  const fields = body?.field_errors ?? body?.errors;
  if (fields && typeof fields === "object" && Object.keys(fields).length) {
    return Object.entries(fields)
      .map(([name, value]) => `${name}: ${Array.isArray(value) ? value.join(" ") : value}`)
      .join("; ");
  }
  return String(body?.message ?? body?.detail ?? JSON.stringify(body)).slice(0, 300);
}

/** The TestNexa base URL without trailing slashes. */
export function baseOf(url) {
  return String(url ?? "").replace(/\/+$/, "");
}

/** The cycle screen (`/test-execution/cycles/:id`) and the run screen of a
 * test execution (`/test-execution/run/:id`) in TestNexa's web app. */
export function cycleUrl(url, cycle) {
  return `${baseOf(url)}/test-execution/cycles/${encodeURIComponent(cycle)}`;
}
export function executionUrl(url, execution) {
  return `${baseOf(url)}/test-execution/run/${encodeURIComponent(execution)}`;
}

/** Results per outcome as TestNexa records them: passed, failed (failed,
 * timedOut, interrupted), skipped. */
export function tally(entries) {
  const counts = { passed: 0, failed: 0, skipped: 0 };
  for (const entry of entries) {
    if (FAILED.has(entry.status)) counts.failed += 1;
    else if (entry.status === "skipped") counts.skipped += 1;
    else counts.passed += 1;
  }
  return counts;
}

/** The one-line run summary: `42 results → cycle "CI 1234" (39 passed, 2 failed, 1 skipped)`. */
export function totalsLine(total, cycle, counts) {
  const name = cycle.name ? `"${cycle.name}"` : cycle.id;
  return `${total} results → cycle ${name} (${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped)`;
}

/** Text safe in a Markdown table cell: one line, no `|`, no HTML. */
const cell = (text) =>
  String(text ?? "")
    .replace(/\s+/g, " ")
    .replace(/[\\`*_[\]<>|]/g, (char) => `\\${char}`)
    .trim();

/** The GitHub Actions step summary (Markdown): totals, cycle link, failed
 * tests (at most 50: title, test case key, link to its test execution),
 * unmatched tests and Draft test cases. */
export function stepSummary({ url, cycle, total, counts, failures, unmatched, unmappedIds = 0, drafts, waiting }) {
  const name = cycle.name ? `"${cell(cycle.name)}"` : cell(cycle.id);
  const lines = [
    `### TestNexa: test cycle ${name}`,
    "",
    `**${total} results**: ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped.`,
    "",
    `[Open the test cycle in TestNexa](${cycleUrl(url, cycle.id)})`,
    "",
  ];
  if (failures.length) {
    lines.push(`#### Failed tests (${failures.length})`, "", "| Test | Test case | Status |", "|---|---|---|");
    for (const row of failures.slice(0, MAX_SUMMARY_FAILURES)) {
      const key = row.key ? `[${cell(row.key)}](${executionUrl(url, row.execution)})` : "not matched";
      lines.push(`| ${cell(row.title)} | ${key} | ${cell(row.status)} |`);
    }
    if (failures.length > MAX_SUMMARY_FAILURES) {
      lines.push("", `…and ${failures.length - MAX_SUMMARY_FAILURES} more failed tests: see the test cycle.`);
    }
    lines.push("");
  }
  if (unmatched) lines.push(`- ${unmatched} tests matched no test case.`);
  if (unmappedIds) lines.push(`- ${unmappedIds} test ids (\`@TC-<n>\`, \`@testnexa:<id>\`) did not map: see the run's log.`);
  if (drafts) lines.push(`- ${drafts} new tests linked as Draft test cases${waiting ? ` (${waiting} waiting for approval)` : ""}.`);
  if (unmatched || unmappedIds || drafts) lines.push("");
  return `${lines.join("\n")}\n`;
}

class TestNexaError extends Error {}

export default class TestNexaReporter {
  constructor(options = {}) {
    this.options = {
      attachments: "on-failure",
      failOnError: false,
      chunkSize: 500,
      summary: true,
      timeout: 30_000,
      ...options,
    };
    const env = process.env;
    Object.assign(this.options, credentialsOf(this.options));
    this.options.runId = runIdOf(this.options.runId);
    // The runner daemon (TCO-54) passes these through the environment: the run's test
    // cycle, `record`, where to keep the payload and where to write per-test progress.
    this.options.cycle = this.options.cycle || this.options.cycleId || env.TESTNEXA_CYCLE_ID || undefined;
    if (this.options.discover == null || this.options.discover === "") this.options.discover = env.TESTNEXA_DISCOVER || "create-draft";
    this.options.outputFile = this.options.outputFile || env.TESTNEXA_OUTPUT_FILE || "";
    this.options.progressFile = this.options.progressFile || env.TESTNEXA_PROGRESS_FILE || "";
    // A bad option is reported like any other setup error: in onEnd, never a crash.
    this.optionError = DISCOVER_MODES.includes(this.options.discover)
      ? ""
      : `Set \`discover\` to one of ${DISCOVER_MODES.join(", ")} (got "${this.options.discover}").`;
    this.tests = [];
    // Every printed line goes through `redact`: the token never appears in the output.
    const print = options.logger ?? ((line) => console.log(line));
    this.log = (line) => print(this.redact(line));
  }

  printsToStdio() {
    return false;
  }

  onBegin(_config, suite) {
    this.suite = suite;
  }

  onTestBegin(test) {
    this.progress(test, "running");
  }

  onTestEnd(test) {
    if (!this.tests.includes(test)) this.tests.push(test);
    const status = statusOf(test);
    const flaky = status === "passed" && (test.results ?? []).some((row) => row.status !== "passed" && row.status !== "skipped");
    this.progress(test, flaky ? "flaky" : PROGRESS_STATUS[status] ?? status);
  }

  /** One JSON line per test status change in `progressFile` (the runner daemon reads it). */
  progress(test, status) {
    if (!this.options.progressFile) return;
    const { classname, name } = titleOf(test);
    const line = { ref: classname ? `${classname}.${name}` : name, id: automationId(test), status };
    try {
      appendFileSync(this.options.progressFile, `${JSON.stringify(line)}\n`);
    } catch {
      // progress is best effort: the results still go out in onEnd
    }
  }

  /** The token never appears in what is printed. */
  redact(text) {
    const token = this.options.token;
    let out = String(text ?? "");
    if (token) out = out.split(String(token)).join("***");
    return out;
  }

  warn(message) {
    this.log(`${PREFIX} ${message}`);
  }

  async request(path, init) {
    const base = baseOf(this.options.url);
    let response;
    try {
      response = await fetch(`${base}/api/v1/${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${this.options.token}`, ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(this.options.timeout),
      });
    } catch (error) {
      throw new TestNexaError(`TestNexa unreachable at ${base}: ${error?.cause?.message ?? error?.message ?? error}`);
    }
    const text = await response.text();
    let body;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = { detail: text.slice(0, 300) };
    }
    if (!response.ok) {
      const detail = reasonOf(body);
      const hint = response.status === 401 ? " (check the project API token)" : "";
      throw new TestNexaError(`TestNexa answered ${response.status}${hint}: ${detail}`);
    }
    return body;
  }

  async cycleId() {
    const { cycle, cycleName, project, build, environment } = this.options;
    if (cycle) return String(cycle);
    if (!cycleName) throw new TestNexaError("Set `cycle` (a test cycle id) or `cycleName` (find or create one).");
    const found = await this.request("cycles/find-or-create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project: project ?? "",
        name: cycleName,
        build: build ?? "",
        test_environment: environment ?? "",
      }),
    });
    if (this.options.summary !== false) {
      this.log(`${PREFIX} ${found.created ? "Created" : "Using"} test cycle "${found.name}" (${found.id}).`);
    }
    this.cycleName = found.name ?? "";
    return found.id;
  }

  async upload(cycle, executionId, attachment) {
    let data = attachment.body;
    if (!data && attachment.path) {
      const info = await stat(attachment.path).catch(() => null);
      if (!info) return false;
      if (info.size > MAX_ATTACHMENT_BYTES) {
        this.warn(`Skipped attachment ${basename(attachment.path)}: larger than 50 MB.`);
        return false;
      }
      data = await readFile(attachment.path);
    }
    if (!data) return false;
    const fileName = attachment.path ? basename(attachment.path) : attachment.name;
    const form = new FormData();
    form.append("test_execution", executionId);
    form.append("name", attachment.name && attachment.name !== fileName ? `${attachment.name} - ${fileName}` : fileName);
    form.append("file", new Blob([data], { type: attachment.contentType || "application/octet-stream" }), fileName);
    await this.request(`cycles/${cycle}/results/attachments`, { method: "POST", body: form });
    return true;
  }

  async send() {
    const { url, token } = this.options;
    if (!url || !token) throw new TestNexaError("Set `url` and `token` (TESTNEXA_URL, TESTNEXA_TOKEN) to report.");
    if (this.optionError) throw new TestNexaError(this.optionError);
    const tests = this.suite?.allTests?.() ?? this.tests;
    const entries = tests.map((test, index) => toEntry(test, index));
    const cycle = await this.cycleId();
    // `outputFile` (TCO-54): the payload is kept before it is posted, so the runner
    // daemon can re-post it when TestNexa was down; `posted` turns true once all went out.
    const payload = { format: FORMAT, cycle: String(cycle), run: this.options.runId, discover: this.options.discover, tests: entries, posted: false };
    if (this.options.outputFile) await writeFile(this.options.outputFile, JSON.stringify(payload), { mode: 0o600 });
    const totals = {
      created: 0,
      updated: 0,
      unmatched: [],
      unmappedIds: [],
      refused: [],
      counts: {},
      discovered: { createdCases: [], recorded: 0, pendingApproval: [], reasons: new Set() },
    };
    const landed = new Map();
    for (const part of chunk(entries, this.options.chunkSize)) {
      const result = await this.request(`cycles/${cycle}/results`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: FORMAT, run: this.options.runId, discover: this.options.discover, tests: part }),
      });
      totals.created += result.created?.length ?? 0;
      totals.updated += result.updated?.length ?? 0;
      totals.unmatched.push(...(result.unmatched ?? []));
      totals.unmappedIds.push(...(result.unmapped_ids ?? []));
      totals.refused.push(...(result.refused ?? []));
      for (const [status, count] of Object.entries(result.counts ?? {})) {
        totals.counts[status] = (totals.counts[status] ?? 0) + count;
      }
      for (const row of result.executions ?? []) {
        landed.set(String(row.ref), { id: row.test_execution, key: row.key ?? "" });
      }
      const found = result.discovered;
      if (found) {
        totals.discovered.createdCases.push(...(found.created_cases ?? []));
        totals.discovered.recorded += found.recorded?.length ?? 0;
        totals.discovered.pendingApproval.push(...(found.pending_approval ?? []));
        if (found.reason) totals.discovered.reasons.add(found.reason);
      }
    }
    if (this.options.outputFile) await writeFile(this.options.outputFile, JSON.stringify({ ...payload, posted: true }), { mode: 0o600 });
    let attached = 0;
    for (const [index, test] of tests.entries()) {
      const executionId = landed.get(String(index))?.id;
      if (!executionId) continue;
      for (const attachment of attachmentsOf(test, this.options.attachments)) {
        try {
          if (await this.upload(cycle, executionId, attachment)) attached += 1;
        } catch (error) {
          this.warn(`Attachment ${attachment.name} not uploaded: ${error.message}`);
        }
      }
    }
    const detailed = this.options.summary !== false;
    const found = totals.discovered;
    const pending = new Set(found.pendingApproval.map((row) => row.key));
    if (detailed) {
      const counts = Object.entries(totals.counts)
        .filter(([, count]) => count)
        .map(([status, count]) => `${count} ${status}`)
        .join(", ");
      this.log(
        `${PREFIX} Sent ${entries.length} results to test cycle ${cycle}: ${totals.created} executions created, ` +
          `${totals.updated} updated${counts ? ` (${counts})` : ""}${attached ? `, ${attached} attachments` : ""}.`,
      );
      for (const row of totals.refused) this.log(`${PREFIX} Refused ${row.key}: ${row.reason}`);
      // Why a test's explicit id (`@TC-<n>`, `@testnexa:<id>`, annotation) did not map it (TestNexa ≥ TCO-32).
      for (const row of totals.unmappedIds) {
        const title = [row.classname, row.name].filter(Boolean).join(" › ");
        this.log(`${PREFIX} Id ${row.id} of ${title} not used: ${row.reason}`);
      }
      if (found.createdCases.length) {
        // "Waiting" only when TestNexa held their results back (the project runs approved test cases only).
        const held = found.createdCases.every((row) => pending.has(row.key));
        this.log(
          `${PREFIX} ${found.createdCases.length} new tests linked as Draft test cases` +
            `${held ? " (waiting for approval)" : ""}: ` +
            found.createdCases.map((row) => row.key).join(", "),
        );
      }
      if (pending.size) this.log(`${PREFIX} ${pending.size} Draft test cases wait for approval: their results were not recorded.`);
      for (const reason of found.reasons) this.log(`${PREFIX} Discovery: ${reason}`);
      if (totals.unmatched.length) {
        const what =
          this.options.discover === "off"
            ? "nothing recorded for them"
            : "kept as automated test candidates, no test execution";
        this.log(`${PREFIX} ${totals.unmatched.length} tests matched no test case (${what}):`);
        for (const row of totals.unmatched) {
          const title = [row.classname, row.name].filter(Boolean).join(" › ");
          this.log(`${PREFIX}   - ${title}${row.id ? ` [id ${row.id}]` : ""}`);
        }
      }
    }
    // The run's summary: one line of totals, then (unless `summary: false`) the cycle's link.
    const where = { id: String(cycle), name: this.cycleName ?? "" };
    const tallied = tally(entries);
    this.log(`${PREFIX} ${totalsLine(entries.length, where, tallied)}`);
    if (!detailed) return totals;
    this.log(`${PREFIX} Open: ${cycleUrl(this.options.url, where.id)}`);
    // TODO(TCO-28): link the automated tests inbox once it exists.
    const file = process.env.GITHUB_STEP_SUMMARY;
    if (file) {
      const failures = entries
        .filter((entry) => FAILED.has(entry.status))
        .map((entry) => ({
          title: this.redact([entry.classname, entry.name].filter(Boolean).join(" › ")),
          status: entry.status,
          key: landed.get(entry.ref)?.key ?? "",
          execution: landed.get(entry.ref)?.id ?? "",
        }));
      const markdown = stepSummary({
        url: this.options.url,
        // Redacted before Markdown escaping changes how the token is written.
        cycle: { id: where.id, name: this.redact(where.name) },
        total: entries.length,
        counts: tallied,
        failures,
        unmatched: totals.unmatched.length,
        unmappedIds: totals.unmappedIds.length,
        drafts: found.createdCases.length,
        waiting: pending.size,
      });
      try {
        await appendFile(file, this.redact(markdown));
      } catch (error) {
        this.warn(`GitHub Actions step summary not written: ${error?.message ?? error}`);
      }
    }
    return totals;
  }

  async onEnd() {
    try {
      this.summary = await this.send();
    } catch (error) {
      const known = error instanceof TestNexaError;
      this.warn(
        `${known ? "" : "Unexpected error: "}${String(error?.message ?? error).replace(/\.+$/, "")}. ` +
          (this.options.failOnError
            ? "Failing the run (failOnError)."
            : "Results were not sent; the test run's result is unchanged."),
      );
      if (this.options.failOnError) return { status: "failed" };
    }
    return undefined;
  }
}
