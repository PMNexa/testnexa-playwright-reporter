// The runner daemon (TCO-54, TestNexa `docs/runner.md` sections 1, 8, 9):
// `hello`, then a loop - `claim` every 5 s and `heartbeat` every 15 s while
// idle; one job at a time. A job: check the base URL against the local
// config, discover the local tests, accept / reject the refs, `start`, spawn
// Playwright (fixed template, no shell, its own process group), post
// progress + a masked log tail at most every 2 s and a heartbeat every 10 s,
// stop the child on cancel / timeout / Ctrl+C / revoke (its own process group
// only: SIGTERM, then SIGKILL after 10 s), re-post the results if the
// reporter could not, then `finish`.
// TestNexa down: the child keeps running, calls are retried with backoff
// (1 s ... 60 s), progress waits in memory. A state file lets a restarted
// daemon finish the run it was on.
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

import { ApiError, backoff } from "./client.js";
import {
  atLeast,
  buildCommand,
  discoveryCommand,
  maskSecrets,
  MIN_PLAYWRIGHT,
  parseDiscovery,
  secretsOf,
  testListText,
  validateRefs,
} from "./command.js";
import { readJson, removeFile, resolveBaseUrl, RunnerError, writePrivateJson } from "./config.js";

/** This package's reporter module: what the child loads (`--reporter=line,<path>`). */
export const REPORTER_PATH = fileURLToPath(new URL("../index.js", import.meta.url));
const PREFIX = "[testnexa runner]";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Log text kept for the next progress post (the server keeps the last 64 KB). */
const LOG_BUFFER = 192 * 1024;
/** How long finish / the results re-post are retried while TestNexa is down (the server's lost grace). */
const GIVE_UP_MS = 15 * 60_000;
/** Exit code of `runner start` when the runner was revoked. */
export const EXIT_REVOKED = 3;

// --- Playwright ------------------------------------------------------------------------

/** The project's `@playwright/test`: `{version, cli}`, or a RunnerError (missing, < 1.50). */
export function resolvePlaywright(cwd) {
  const require = createRequire(nodePath.join(cwd, "noop.js"));
  let manifest;
  try {
    manifest = require.resolve("@playwright/test/package.json");
  } catch {
    throw new RunnerError(`No @playwright/test in ${cwd}. Install it there: npm i -D @playwright/test@latest`);
  }
  const { version } = JSON.parse(readFileSync(manifest, "utf8"));
  if (!atLeast(version, MIN_PLAYWRIGHT)) {
    throw new RunnerError(
      `Playwright ${version} found in ${cwd}; the runner needs Playwright ${MIN_PLAYWRIGHT.join(".")} or newer (it runs ` +
        "the accepted tests with --test-list). Upgrade: npm i -D @playwright/test@latest",
    );
  }
  return { version, cli: nodePath.join(nodePath.dirname(manifest), "cli.js") };
}

/** The child's environment: ours, without any TestNexa variable or CI step summary we did not set. */
export function baseEnv(env = process.env) {
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("TESTNEXA_") || name === "GITHUB_STEP_SUMMARY") continue;
    out[name] = value;
  }
  return out;
}

/** Stops `child` and everything it started - its own process group, never anything else (R9). */
export function killTree(child, signal = "SIGTERM", platform = process.platform, spawnImpl = nodeSpawn) {
  if (!child?.pid || child.exitCode !== null) return;
  if (platform === "win32") {
    try {
      spawnImpl("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, shell: false });
    } catch {
      child.kill();
    }
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

/** Runs a command to completion: `{code, stderr}` (stdout ignored), killed after `timeoutMs`. */
function runQuiet({ command, args }, { cwd, env, timeoutMs, spawnImpl }) {
  return new Promise((resolve) => {
    const child = spawnImpl(command, args, { cwd, env, shell: false, stdio: ["ignore", "ignore", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    let stderr = "";
    child.stderr?.on("data", (data) => {
      stderr = (stderr + data).slice(-4000);
    });
    const timer = setTimeout(() => killTree(child, "SIGKILL"), timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stderr: String(error.message) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stderr });
    });
  });
}

/** Local discovery: `playwright test --list --reporter=json` in the configured cwd. */
export async function discover(config, playwright, { spawnImpl = nodeSpawn, env = process.env, timeoutMs = 120_000 } = {}) {
  const dir = mkdtempSync(nodePath.join(os.tmpdir(), "testnexa-list-"));
  const file = nodePath.join(dir, "list.json");
  try {
    const command = discoveryCommand({ cli: playwright.cli, config: config.playwrightConfig });
    const childEnv = { ...baseEnv(env), PLAYWRIGHT_JSON_OUTPUT_FILE: file, PLAYWRIGHT_JSON_OUTPUT_NAME: file, FORCE_COLOR: "0" };
    const { code, stderr } = await runQuiet(command, { cwd: config.cwd, env: childEnv, timeoutMs, spawnImpl });
    if (!existsSync(file)) {
      throw new RunnerError(`Listing the Playwright tests failed (exit ${code}): ${stderr.trim().split("\n").slice(-5).join(" | ")}`);
    }
    const found = parseDiscovery(JSON.parse(readFileSync(file, "utf8")));
    if (found.errors.length && !found.tests.length) throw new RunnerError(`Listing the Playwright tests failed: ${found.errors[0]}`);
    return found;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- the daemon --------------------------------------------------------------------------

export class Daemon {
  /**
   * `config`: the validated local config; `credentials`: `{token, runner}`;
   * `files`: `{state}`; `client`: a RunnerClient; `playwright`: `{version,
   * cli}`. `io` (tests): `log`, `out` (child output), `spawnImpl`,
   * `discoverImpl`, `random`, and the intervals `progressMs`, `killGraceMs`.
   */
  constructor({ config, credentials, files, client, playwright, version = "", io = {} }) {
    this.config = config;
    this.credentials = credentials;
    this.files = files;
    this.client = client;
    this.playwright = playwright;
    this.version = version;
    this.secrets = secretsOf(credentials.token);
    this.log = (line) => (io.log ?? console.log)(maskSecrets(`${PREFIX} ${line}`, this.secrets));
    this.out = io.out ?? ((text) => process.stdout.write(text));
    this.spawn = io.spawnImpl ?? nodeSpawn;
    this.discoverImpl = io.discoverImpl ?? ((config, playwright) => discover(config, playwright, { spawnImpl: this.spawn }));
    this.random = io.random ?? Math.random;
    this.progressMs = io.progressMs ?? 2000;
    this.killGraceMs = io.killGraceMs ?? 10_000;
    this.poll = { idle_s: 5, heartbeat_s: 15, busy_heartbeat_s: 10 };
    this.stopping = false;
    this.job = null;
    this.wakers = new Set();
  }

  // --- small helpers ---
  sleep(ms) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wakers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      this.wakers.add(done);
    });
  }

  wake() {
    for (const done of [...this.wakers]) done();
  }

  saveState(state) {
    writePrivateJson(this.files.state, { ...state, savedAt: new Date().toISOString() });
  }

  clearState() {
    removeFile(this.files.state);
  }

  /** Calls `fn` until it succeeds, retrying transient failures with backoff
   * for `giveUpMs` (and while not stopping, unless `evenWhenStopping`). */
  async retry(fn, { giveUpMs = GIVE_UP_MS, what = "call", evenWhenStopping = false } = {}) {
    const started = Date.now();
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await fn();
        if (attempt > 0) this.log(`TestNexa is back (${what}).`);
        return result;
      } catch (error) {
        if (!(error instanceof ApiError) || !error.transient) throw error;
        if (Date.now() - started > giveUpMs || (this.stopping && !evenWhenStopping)) throw error;
        if (attempt === 0) this.log(`${error.message} - retrying (${what}).`);
        await this.sleep(Math.max(error.retryAfter, backoff(attempt, this.random)));
      }
    }
  }

  revoked(error) {
    return new RunnerError(
      `TestNexa refused the runner token (${error.message.replace(/^TestNexa answered 401 on [^:]+: /, "")}). ` +
        "The runner was revoked or its token renewed: run `runner login` again.",
      EXIT_REVOKED,
    );
  }

  // --- start-up ---
  helloBody(found) {
    return {
      host_label: `${os.hostname()} (${process.platform} ${os.arch()})`,
      version: this.version,
      capabilities: { playwright: this.playwright.version, node: process.versions.node, browser_projects: found?.projects ?? [] },
      default_base_url: this.config.defaultBaseURL,
      allowed_base_urls: this.config.allowedBaseURLs,
    };
  }

  async hello(found) {
    let answer;
    try {
      answer = await this.retry(() => this.client.hello(this.helloBody(found)), { what: "hello", giveUpMs: Infinity });
    } catch (error) {
      if (error instanceof ApiError && error.unauthorized) throw this.revoked(error);
      if (error instanceof ApiError && error.status === 409) {
        throw new RunnerError(`TestNexa refused a second daemon for this runner: ${error.message}`);
      }
      throw error;
    }
    const key = answer?.runner?.project?.key;
    if (key && String(key).toLowerCase() !== String(this.config.project).toLowerCase()) {
      throw new RunnerError(`This runner belongs to test project ${key}, but the config says "project": "${this.config.project}".`);
    }
    if (answer?.poll) this.poll = { ...this.poll, ...answer.poll };
    return answer;
  }

  /** A run the previous daemon left (state file): finish it. */
  async recover() {
    const state = readJson(this.files.state);
    if (!state?.run) return;
    if (state.phase === "exited") {
      this.log(`Finishing run ${state.key ?? state.run} left by the previous daemon (${state.status}).`);
      await this.finalize(state);
    } else if (state.phase === "running") {
      this.log(`The previous daemon stopped during run ${state.key ?? state.run}: reporting it as error (runner_restarted).`);
      await this.finishRun(state.run, "error", null, "runner_restarted");
    }
    // `claimed`: the next claim returns that run again (the server keeps it for its owner).
    if (state.tmp) rmSync(state.tmp, { recursive: true, force: true });
    this.clearState();
  }

  /** The loop. Resolves when stopped; throws a RunnerError when revoked. */
  async run(found) {
    await this.hello(found);
    await this.recover();
    this.log(`Waiting for runs (claim every ${this.poll.idle_s} s). Ctrl+C to stop.`);
    let failures = 0;
    let lastBeat = 0;
    while (!this.stopping) {
      try {
        if (Date.now() - lastBeat >= this.poll.heartbeat_s * 1000) {
          await this.client.heartbeat(null);
          lastBeat = Date.now();
        }
        const claimed = await this.client.claim();
        if (failures) this.log("TestNexa is back.");
        failures = 0;
        if (claimed?.run) {
          await this.runJob(claimed.run);
          lastBeat = 0;
          continue;
        }
        await this.sleep(this.poll.idle_s * 1000);
      } catch (error) {
        if (error instanceof RunnerError) throw error;
        if (error instanceof ApiError && error.unauthorized) throw this.revoked(error);
        if (error instanceof ApiError && error.transient) {
          if (!failures) this.log(`${error.message} - retrying with backoff.`);
          await this.sleep(Math.max(error.retryAfter, backoff(failures++, this.random)));
          continue;
        }
        this.log(error?.message ?? String(error));
        await this.sleep(this.poll.idle_s * 1000);
      }
    }
  }

  /** Ctrl+C: stop the running child (its run ends cancelled / runner_stopped) and leave the loop. */
  stop() {
    this.stopping = true;
    if (this.job) this.stopJob("runner_stopped");
    this.wake();
  }

  // --- one job ---
  async finishRun(id, status, exitCode, reason) {
    try {
      const done = await this.retry(() => this.client.finish(id, status, exitCode, reason), { what: "finish", evenWhenStopping: true });
      this.log(`Run finished: ${done?.status ?? status}${done?.summary ? ` (${JSON.stringify(done.summary)})` : ""}.`);
      return done;
    } catch (error) {
      if (error instanceof ApiError && error.unauthorized) throw this.revoked(error);
      if (error instanceof ApiError && error.status === 409) {
        this.log(`TestNexa already ended the run: ${error.message}`);
        return null;
      }
      this.log(`Could not report the end of the run: ${error.message}`);
      return null;
    }
  }

  async runJob(run) {
    const id = String(run?.id ?? "");
    const cycle = String(run?.test_cycle?.id ?? "");
    if (!UUID.test(id) || !UUID.test(cycle)) {
      this.log("Ignored a claimed run with a malformed id.");
      return;
    }
    const key = String(run.key ?? id).replace(/[^\w-]/g, "");
    const refs = Array.isArray(run.refs) ? run.refs : [];
    this.saveState({ run: id, key, phase: "claimed" });
    this.log(`Run ${key}: ${refs.length} test(s) asked, results to test cycle "${run.test_cycle?.name ?? cycle}".`);

    let baseUrl;
    try {
      baseUrl = resolveBaseUrl(run.base_url, this.config);
    } catch (error) {
      this.log(error.message);
      await this.finishRun(id, "error", null, error.reason ?? "base_url_not_allowed");
      this.clearState();
      return;
    }
    let found;
    try {
      found = await this.discoverImpl(this.config, this.playwright);
    } catch (error) {
      this.log(error.message);
      await this.finishRun(id, "error", null, "discovery_failed");
      this.clearState();
      return;
    }
    const checked = validateRefs(refs, found, this.config.testDir);
    for (const row of checked.rejected) this.log(`Rejected ${JSON.stringify(row.ref).slice(0, 200)}: ${row.reason}`);

    let started;
    try {
      started = await this.retry(() => this.client.start(id, checked.accepted, checked.rejected), { what: "start" });
    } catch (error) {
      if (error instanceof ApiError && error.unauthorized) throw this.revoked(error);
      this.log(error instanceof ApiError && error.status === 409 ? `Not started: ${error.message}` : `Could not start: ${error.message}`);
      this.clearState();
      return;
    }
    if (started?.status !== "running") {
      this.log(`Run ${key} ended ${started?.status ?? "?"}${started?.status_reason ? ` (${started.status_reason})` : ""}.`);
      this.clearState();
      return;
    }

    const tmp = mkdtempSync(nodePath.join(os.tmpdir(), "testnexa-run-"));
    const testList = nodePath.join(tmp, "tests.txt");
    const outputFile = nodePath.join(tmp, "results.json");
    const progressFile = nodePath.join(tmp, "progress.jsonl");
    writeFileSync(testList, testListText(checked.tests), { mode: 0o600 });
    writeFileSync(progressFile, "", { mode: 0o600 });
    const command = buildCommand({ cli: this.playwright.cli, testList, reporter: REPORTER_PATH, config: this.config.playwrightConfig });
    const env = {
      ...baseEnv(),
      TESTNEXA_URL: this.config.url,
      TESTNEXA_TOKEN: this.credentials.token,
      TESTNEXA_CYCLE_ID: cycle,
      TESTNEXA_RUN_ID: `runner:${id}`,
      TESTNEXA_DISCOVER: "record",
      TESTNEXA_OUTPUT_FILE: outputFile,
      TESTNEXA_PROGRESS_FILE: progressFile,
      FORCE_COLOR: "0",
      ...(baseUrl ? { TESTNEXA_BASE_URL: baseUrl } : {}),
    };
    const limits = [Number(run.timeout_seconds) || 1800, this.config.timeoutMinutes ? this.config.timeoutMinutes * 60 : Infinity];
    const timeoutSeconds = Math.min(...limits);
    this.log(`Running ${checked.tests.length} test(s)${baseUrl ? ` against ${baseUrl}` : ""}, timeout ${Math.round(timeoutSeconds / 60)} min.`);

    const job = {
      id,
      key,
      cycle,
      tmp,
      outputFile,
      progressFile,
      progressOffset: 0,
      refOf: checked.refOf,
      tests: new Map(checked.accepted.map((ref) => [ref, "queued"])),
      log: "",
      partial: "",
      stopReason: "",
      child: null,
    };
    this.job = job;
    const child = this.spawn(command.command, command.args, {
      cwd: this.config.cwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    job.child = child;
    this.saveState({ run: id, key, cycle, phase: "running", pid: child.pid ?? null, tmp, outputFile });
    const exited = new Promise((resolve) => {
      child.on("error", (error) => resolve({ code: null, signal: null, error }));
      child.on("close", (code, signal) => resolve({ code, signal, error: null }));
    });
    child.stdout?.on("data", (data) => this.output(job, data));
    child.stderr?.on("data", (data) => this.output(job, data));
    const deadline = setTimeout(() => this.stopJob("timed_out"), timeoutSeconds * 1000);
    if (this.stopping) this.stopJob("runner_stopped");

    const result = await this.watch(job, exited);
    clearTimeout(deadline);
    clearTimeout(job.killTimer);
    this.output(job, "", true);
    this.readProgress(job);

    let status;
    let reason = "";
    if (job.stopReason === "cancelled") [status, reason] = ["cancelled", "cancel_requested"];
    else if (job.stopReason === "runner_stopped") [status, reason] = ["cancelled", "runner_stopped"];
    else if (job.stopReason === "timed_out") [status, reason] = ["timed_out", "timeout"];
    else if (result.error) [status, reason] = ["error", "playwright_not_started"];
    else if (result.code === 0) status = "passed";
    else if (result.code === 1) status = "failed";
    else [status, reason] = ["error", result.code === null ? "playwright_killed" : `playwright_exit_${result.code}`];
    if (result.error) this.log(`Playwright did not start: ${result.error.message}`);
    this.job = null;

    if (job.stopReason === "revoked") {
      rmSync(tmp, { recursive: true, force: true });
      this.clearState();
      throw this.revoked(job.revokedError);
    }
    if (job.stopReason === "server_ended") {
      this.log(`TestNexa ended run ${key} (${job.serverStatus ?? "no longer running"}); Playwright stopped.`);
      rmSync(tmp, { recursive: true, force: true });
      this.clearState();
      return;
    }
    await this.flushProgress(job, { final: true });
    const state = { run: id, key, cycle, phase: "exited", status, exitCode: result.code ?? null, reason, tmp, outputFile };
    this.saveState(state);
    await this.finalize(state);
    rmSync(tmp, { recursive: true, force: true });
    this.clearState();
  }

  /** Re-posts the reporter's payload when it did not all go out, then `finish`. */
  async finalize({ run, cycle, status, exitCode, reason, outputFile }) {
    const payload = outputFile ? readJson(outputFile) : null;
    if (payload && payload.posted === false && Array.isArray(payload.tests) && payload.tests.length && String(payload.cycle) === String(cycle)) {
      this.log(`Re-posting ${payload.tests.length} result(s) the reporter could not send.`);
      const { format, run: automationRun, discover: mode, tests } = payload;
      try {
        for (let i = 0; i < tests.length; i += 500) {
          const part = { format, run: automationRun, discover: mode, tests: tests.slice(i, i + 500) };
          await this.retry(() => this.client.results(cycle, part), { what: "results", evenWhenStopping: true });
        }
        writeFileSync(outputFile, JSON.stringify({ ...payload, posted: true }), { mode: 0o600 });
      } catch (error) {
        if (error instanceof ApiError && error.unauthorized) throw this.revoked(error);
        this.log(`Results not re-posted: ${error.message}`);
      }
    }
    await this.finishRun(run, status, exitCode, reason);
  }

  /** Stops the job's child: SIGTERM to its process group, SIGKILL after the grace period. */
  stopJob(why) {
    const job = this.job;
    if (!job || job.stopReason) return;
    job.stopReason = why;
    const what = { cancelled: "cancel requested in TestNexa", timed_out: "timeout", runner_stopped: "runner stopping", revoked: "runner revoked", server_ended: "run ended in TestNexa" }[why] ?? why;
    this.log(`Stopping Playwright (${what}).`);
    if (job.child) {
      killTree(job.child, "SIGTERM");
      job.killTimer = setTimeout(() => killTree(job.child, "SIGKILL"), this.killGraceMs);
    }
    this.wake();
  }

  /** Child output: printed and buffered for the log tail, masked, whole lines. */
  output(job, data, flush = false) {
    const text = job.partial + String(data);
    const cut = flush ? text.length : text.lastIndexOf("\n") + 1;
    job.partial = text.slice(cut);
    if (!cut) return;
    const lines = maskSecrets(text.slice(0, cut), this.secrets);
    this.out(lines);
    job.log = (job.log + lines).slice(-LOG_BUFFER);
  }

  /** New lines of the reporter's progress file -> per-ref statuses. */
  readProgress(job) {
    let text;
    try {
      text = readFileSync(job.progressFile, "utf8");
    } catch {
      return;
    }
    const end = text.lastIndexOf("\n") + 1;
    if (end <= job.progressOffset) return;
    for (const line of text.slice(job.progressOffset, end).split("\n")) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        const ref = job.refOf.get(row.ref);
        if (ref && typeof row.status === "string") {
          job.tests.set(ref, row.status);
          job.changed = true;
        }
      } catch {
        // a torn line: skip it
      }
    }
    job.progressOffset = end;
  }

  /** Posts progress (statuses + new log text); keeps it for later when TestNexa is down. */
  async flushProgress(job, { final = false } = {}) {
    const log = job.log;
    const firstPost = !job.posted;
    if (!log && !job.changed && !firstPost && !final) return null;
    const tests = [...job.tests].map(([ref, status]) => ({ ref, status }));
    try {
      const answer = await (final
        ? this.retry(() => this.client.progress(job.id, tests, log), { what: "progress", giveUpMs: 60_000, evenWhenStopping: true })
        : this.client.progress(job.id, tests, log));
      job.log = job.log.slice(log.length);
      job.changed = false;
      job.posted = true;
      if (job.down) {
        this.log("TestNexa is back; the run went on meanwhile.");
        job.down = false;
      }
      return answer;
    } catch (error) {
      if (error instanceof ApiError && error.unauthorized) {
        job.revokedError = error;
        this.stopJob("revoked");
      } else if (error instanceof ApiError && error.status === 409) {
        job.serverStatus = error.body?.message ?? error.body?.detail ?? "";
        if (!final) this.stopJob("server_ended");
      } else if (!job.down && !final) {
        job.down = true;
        this.log(`${error.message} - the run goes on, progress is kept until TestNexa answers.`);
      }
      return null;
    }
  }

  /** While the child runs: progress every `progressMs`, heartbeat every busy_heartbeat_s. */
  async watch(job, exited) {
    let done = null;
    exited.then((result) => {
      done = result;
      this.wake();
    });
    let lastBeat = Date.now();
    let failures = 0;
    while (!done) {
      await Promise.race([this.sleep(failures ? backoff(failures - 1, this.random) : this.progressMs), exited]);
      if (done) break;
      this.readProgress(job);
      const answer = await this.flushProgress(job);
      if (answer?.cancel) this.stopJob("cancelled");
      if (Date.now() - lastBeat >= this.poll.busy_heartbeat_s * 1000) {
        try {
          const beat = await this.client.heartbeat(job.id);
          lastBeat = Date.now();
          failures = 0;
          if ((beat?.cancel ?? []).map(String).includes(job.id)) this.stopJob("cancelled");
        } catch (error) {
          if (error instanceof ApiError && error.unauthorized) {
            job.revokedError = error;
            this.stopJob("revoked");
          } else if (error instanceof ApiError && error.transient) failures = Math.min(failures + 1, 7);
        }
      }
    }
    return done;
  }
}
