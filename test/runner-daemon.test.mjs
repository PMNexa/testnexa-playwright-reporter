// Integration tests of `runner start` (TCO-54) against a fake TestNexa
// server (node:http) and a fake Playwright (`node_modules/@playwright/test/cli.js`
// in a temp project): claim -> local discovery -> start (hostile refs
// rejected) -> fixed command without a shell -> progress + masked log ->
// results re-post -> finish; cancel mid-run (only the runner's own child
// dies), timeout, TestNexa down mid-run, revoked token, crash recovery,
// Playwright < 1.50.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { runnerMain } from "../src/runner/cli.js";
import { runnerFiles } from "../src/runner/config.js";
import { REPORTER_PATH } from "../src/runner/daemon.js";

const TOKEN = "tnxr_RUNNERtokenRUNNERtoken0123456789";
const RUN = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const CYCLE = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
const CART = "cart.spec.ts.Cart › adds an item";
const HOSTILE = ["; rm -rf ~", "$(touch /tmp/testnexa-pwned)", "`id`", "../../../etc/passwd", "--global-setup=/tmp/evil.js"];

// The fake `@playwright/test` cli: `--list` writes a JSON report; a run records
// what it got, writes progress lines and the reporter's output file, prints the
// token (to check masking) and behaves as `behavior.json` says.
const FAKE_CLI = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
const cwd = process.cwd();
if (args.includes("--list")) {
  const tests = path.join(cwd, "tests");
  const spec = (title, extra = {}) => ({ title, line: 3, column: 1, tags: [], tests: [{ projectName: "chromium", annotations: [] }], ...extra });
  const report = {
    config: { rootDir: tests, projects: [{ name: "chromium" }] },
    suites: [
      { title: "cart.spec.ts", file: "cart.spec.ts", specs: [], suites: [{ title: "Cart", specs: [spec("adds an item")], suites: [] }] },
      { title: "auth.spec.ts", file: "auth.spec.ts", specs: [spec("logs in", { tests: [{ projectName: "chromium", annotations: [{ type: "testnexa", description: "SAMPLE-LOGIN" }] }] })] },
      { title: "link.spec.ts", file: "link.spec.ts", specs: [spec("reads a secret")] },
    ],
    errors: [],
  };
  fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify(report));
  process.exit(0);
}
const behavior = JSON.parse(fs.readFileSync(path.join(cwd, "behavior.json"), "utf8"));
const listFile = args[args.indexOf("--test-list") + 1];
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("TESTNEXA_")));
fs.writeFileSync(path.join(cwd, "call.json"), JSON.stringify({ argv: process.argv, cwd, env, list: fs.readFileSync(listFile, "utf8"), pid: process.pid }));
if (behavior.grandchild) {
  const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  fs.writeFileSync(path.join(cwd, "grandchild.pid"), String(g.pid));
}
const progress = (ref, status) => fs.appendFileSync(process.env.TESTNEXA_PROGRESS_FILE, JSON.stringify({ ref, id: "", status }) + "\n");
progress("cart.spec.ts.Cart › adds an item", "running");
console.log("Running 2 tests using token " + process.env.TESTNEXA_TOKEN);
setTimeout(() => {
  progress("cart.spec.ts.Cart › adds an item", "passed");
  progress("auth.spec.ts.logs in", "passed");
  fs.writeFileSync(process.env.TESTNEXA_OUTPUT_FILE, JSON.stringify({
    format: "testnexa-playwright/2", cycle: process.env.TESTNEXA_CYCLE_ID, run: process.env.TESTNEXA_RUN_ID, discover: "record",
    tests: [{ ref: "0", classname: "cart.spec.ts", name: "Cart › adds an item", status: "passed" }], posted: false,
  }));
  console.log("2 passed");
  process.exit(behavior.exitCode ?? 0);
}, behavior.sleepMs ?? 300);
`;

function makeProject({ version = "1.55.0", behavior = {} } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "tnx-runner-it-")));
  const tests = path.join(root, "tests");
  mkdirSync(tests);
  mkdirSync(path.join(root, "outside"));
  writeFileSync(path.join(tests, "cart.spec.ts"), "");
  writeFileSync(path.join(tests, "auth.spec.ts"), "");
  writeFileSync(path.join(root, "outside", "secret.spec.ts"), "");
  symlinkSync(path.join(root, "outside", "secret.spec.ts"), path.join(tests, "link.spec.ts"));
  const pw = path.join(root, "node_modules", "@playwright", "test");
  mkdirSync(pw, { recursive: true });
  writeFileSync(path.join(pw, "package.json"), JSON.stringify({ name: "@playwright/test", version }));
  writeFileSync(path.join(pw, "cli.js"), FAKE_CLI);
  writeFileSync(path.join(root, "playwright.config.mjs"), "export default { use: { baseURL: process.env.TESTNEXA_BASE_URL } };\n");
  writeFileSync(path.join(root, "behavior.json"), JSON.stringify(behavior));
  return { root, pw };
}

/** A fake TestNexa: runner endpoints only, scripted per test. */
function fakeServer(script = {}) {
  const calls = [];
  const state = { down: false, claimed: false, run: null, cancel: false, finished: null };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const data = body ? JSON.parse(body) : {};
      const pathName = req.url.replace(/^\/api\/v1\//, "");
      calls.push({ path: pathName, auth: req.headers.authorization, data });
      const send = (status, json) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(json === undefined ? "" : JSON.stringify(json));
      };
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: "Unknown runner token." });
      if (state.down) return send(503, { message: "down" });
      const custom = script[pathName]?.(data, state, calls);
      if (custom) return send(custom[0], custom[1]);
      if (pathName === "runner/hello") return send(200, { runner: { id: "r1", name: "it", project: { key: "SHOP" } }, poll: { idle_s: 0.05, heartbeat_s: 0.2, busy_heartbeat_s: 0.2 } });
      if (pathName === "runner/heartbeat") return send(200, { cancel: state.cancel ? [RUN] : [] });
      if (pathName === "runner/claim") {
        if (state.claimed || !state.run) return send(204);
        state.claimed = true;
        return send(200, { run: state.run });
      }
      if (pathName === `runner/runs/${RUN}/start`) return send(200, { id: RUN, status: data.accepted.length ? "running" : "error", status_reason: data.accepted.length ? "" : "all_refs_rejected" });
      if (pathName === `runner/runs/${RUN}/progress`) return send(200, { cancel: state.cancel });
      if (pathName === `cycles/${CYCLE}/results`) return send(200, { created: [], updated: [] });
      if (pathName === `runner/runs/${RUN}/finish`) {
        state.finished = data;
        return send(200, { id: RUN, status: data.status, summary: { passed: 1, failed: 0 } });
      }
      return send(404, { message: "unknown" });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, calls, state, url: `http://127.0.0.1:${server.address().port}` })));
}

const servers = [];
after(() => servers.forEach((s) => s.server.close()));

function claimable(refs, extra = {}) {
  return {
    id: RUN,
    key: "RUN-1",
    status: "claimed",
    refs: refs.map((ref) => ({ ref, file: "/etc/passwd", line: 1, title_path: ["x"] })),
    test_cycle: { id: CYCLE, name: "Web run" },
    automation_run: `runner:${RUN}`,
    base_url: "",
    timeout_seconds: 1800,
    cancel: false,
    ...extra,
  };
}

/** `runner start` in-process until `until(state)` holds, then a Ctrl+C. */
async function start({ project, fake, until, home, exitAfter = true, preState }) {
  const config = { url: fake.url, project: "SHOP", name: "it", cwd: ".", testDir: "tests", defaultBaseURL: "http://localhost:3000", allowedBaseURLs: ["https://staging.example.com/app"] };
  writeFileSync(path.join(project.root, "testnexa-runner.json"), JSON.stringify(config));
  const files = runnerFiles({ ...config, url: fake.url }, home);
  mkdirSync(home, { recursive: true });
  writeFileSync(files.credentials, JSON.stringify({ token: TOKEN, runner: { id: "r1", name: "it" } }));
  if (preState) writeFileSync(files.state, JSON.stringify(preState));
  const logs = [];
  const signals = new EventEmitter();
  let daemon;
  const done = runnerMain(["start"], {
    cwd: project.root,
    env: { ...process.env, TESTNEXA_RUNNER_HOME: home },
    log: (line) => logs.push(line),
    error: (line) => logs.push(`ERR ${line}`),
    out: (text) => logs.push(`OUT ${text}`),
    signals,
    progressMs: 100,
    killGraceMs: 500,
    random: () => 0,
    onDaemon: (d) => (daemon = d),
  });
  if (exitAfter) {
    const started = Date.now();
    while (!until(fake.state) && Date.now() - started < 20_000) await new Promise((r) => setTimeout(r, 50));
    signals.emit("SIGINT");
  }
  const code = await done;
  return { code, logs, files, daemon };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const home = () => mkdtempSync(path.join(tmpdir(), "tnx-runner-home-"));

describe("runner start against a fake TestNexa", () => {
  it("runs a claimed scope: rejects hostile / unknown refs, fixed command without a shell, progress, masked log, re-posted results, finish", async () => {
    const project = makeProject();
    const fake = await fakeServer();
    servers.push(fake);
    fake.state.run = claimable([CART, "SAMPLE-LOGIN", "link.spec.ts.reads a secret", ...HOSTILE], { base_url: "https://staging.example.com/app/shop" });
    const { code, logs } = await start({ project, fake, home: home(), until: (s) => s.finished });
    assert.equal(code, 0, logs.join("\n"));

    const hello = fake.calls.find((c) => c.path === "runner/hello").data;
    assert.deepEqual(hello.capabilities, { playwright: "1.55.0", node: process.versions.node, browser_projects: ["chromium"] });
    assert.deepEqual(hello.allowed_base_urls, ["https://staging.example.com/app", "http://localhost:3000"]);

    const started = fake.calls.find((c) => c.path.endsWith("/start")).data;
    assert.deepEqual(started.accepted, [CART, "SAMPLE-LOGIN"]);
    assert.deepEqual(started.rejected, [
      { ref: "link.spec.ts.reads a secret", reason: "outside_test_dir" },
      ...HOSTILE.map((ref) => ({ ref, reason: "unknown_ref" })),
    ]);

    // The child: node + the project's Playwright cli + the fixed flags; env from the runner.
    const call = JSON.parse(readFileSync(path.join(project.root, "call.json"), "utf8"));
    assert.equal(call.argv[0], process.execPath);
    assert.deepEqual(call.argv.slice(1), [path.join(project.pw, "cli.js"), "test", "--test-list", call.argv[4], `--reporter=line,${REPORTER_PATH}`]);
    assert.equal(call.cwd, project.root);
    assert.equal(call.list, "# TestNexa runner: tests accepted for this run\ncart.spec.ts › Cart › adds an item\nauth.spec.ts › logs in\n");
    for (const ref of HOSTILE) assert.ok(!JSON.stringify(call).includes(ref), ref);
    assert.equal(existsSync("/tmp/testnexa-pwned"), false);
    assert.deepEqual(
      { url: call.env.TESTNEXA_URL, token: call.env.TESTNEXA_TOKEN, cycle: call.env.TESTNEXA_CYCLE_ID, run: call.env.TESTNEXA_RUN_ID, discover: call.env.TESTNEXA_DISCOVER, base: call.env.TESTNEXA_BASE_URL },
      { url: fake.url, token: TOKEN, cycle: CYCLE, run: `runner:${RUN}`, discover: "record", base: "https://staging.example.com/app/shop" },
    );

    const progress = fake.calls.filter((c) => c.path.endsWith("/progress")).map((c) => c.data);
    const last = progress[progress.length - 1];
    assert.deepEqual(last.tests, [{ ref: CART, status: "passed" }, { ref: "SAMPLE-LOGIN", status: "passed" }]);
    const log = progress.map((p) => p.log).join("");
    assert.match(log, /Running 2 tests using token \*\*\*\*/);
    assert.ok(!JSON.stringify(fake.calls.map((c) => c.data)).includes(TOKEN), "token never sent in a body");
    assert.ok(!logs.join("\n").includes(TOKEN), "token never printed");

    // The reporter could not post (posted: false): the runner re-posts before finish.
    const repost = fake.calls.findIndex((c) => c.path === `cycles/${CYCLE}/results`);
    const finish = fake.calls.findIndex((c) => c.path.endsWith("/finish"));
    assert.ok(repost > 0 && repost < finish);
    assert.deepEqual(fake.calls[repost].data.tests.map((t) => t.name), ["Cart › adds an item"]);
    assert.equal(fake.calls[repost].data.cycle, undefined);
    assert.deepEqual(fake.state.finished, { status: "passed", exit_code: 0, reason: "" });
  });

  it("cancel mid-run kills the runner's own child process group only, and the run ends cancelled", async () => {
    const project = makeProject({ behavior: { sleepMs: 60_000, grandchild: true } });
    const fake = await fakeServer();
    servers.push(fake);
    fake.state.run = claimable([CART]);
    const bystander = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    try {
      const run = start({
        project,
        fake,
        home: home(),
        until: (s) => {
          if (existsSync(path.join(project.root, "grandchild.pid")) && !s.cancel) s.cancel = true;
          return s.finished;
        },
      });
      const { code, logs } = await run;
      assert.equal(code, 0, logs.join("\n"));
      assert.deepEqual(fake.state.finished, { status: "cancelled", exit_code: null, reason: "cancel_requested" });
      const call = JSON.parse(readFileSync(path.join(project.root, "call.json"), "utf8"));
      const grandchild = Number(readFileSync(path.join(project.root, "grandchild.pid"), "utf8"));
      assert.equal(alive(call.pid), false, "Playwright stopped");
      assert.equal(alive(grandchild), false, "its children stopped too");
      assert.equal(alive(bystander.pid), true, "an unrelated process is untouched");
    } finally {
      bystander.kill();
    }
  });

  it("stops Playwright at the run's timeout and finishes timed_out", async () => {
    const project = makeProject({ behavior: { sleepMs: 60_000 } });
    const fake = await fakeServer();
    servers.push(fake);
    fake.state.run = claimable([CART], { timeout_seconds: 1 });
    const { code, logs } = await start({ project, fake, home: home(), until: (s) => s.finished });
    assert.equal(code, 0, logs.join("\n"));
    assert.deepEqual(fake.state.finished, { status: "timed_out", exit_code: null, reason: "timeout" });
  });

  it("keeps a running job through TestNexa downtime and reports it once TestNexa is back", async () => {
    const project = makeProject({ behavior: { sleepMs: 1500, exitCode: 1 } });
    const fake = await fakeServer({
      [`runner/runs/${RUN}/start`]: (_data, state) => {
        state.down = true; // down right after the start
        setTimeout(() => (state.down = false), 2500);
        return [200, { id: RUN, status: "running" }];
      },
    });
    servers.push(fake);
    fake.state.run = claimable([CART]);
    const { code, logs } = await start({ project, fake, home: home(), until: (s) => s.finished });
    assert.equal(code, 0, logs.join("\n"));
    assert.ok(logs.some((line) => line.includes("the run goes on")), logs.join("\n"));
    assert.deepEqual(fake.state.finished, { status: "failed", exit_code: 1, reason: "" });
    // Progress buffered while down still reached TestNexa (statuses and log).
    const progress = fake.calls.filter((c) => c.path.endsWith("/progress"));
    assert.ok(progress.map((c) => c.data.log).join("").includes("2 passed"));
    assert.ok(fake.calls.some((c) => c.path === `cycles/${CYCLE}/results`));
  });

  it("reports start with nothing accepted when every ref is unknown locally (never spawns Playwright)", async () => {
    const project = makeProject();
    const fake = await fakeServer();
    servers.push(fake);
    fake.state.run = claimable(HOSTILE);
    const { code } = await start({ project, fake, home: home(), until: () => fake.calls.some((c) => c.path.endsWith("/start")) });
    assert.equal(code, 0);
    const started = fake.calls.find((c) => c.path.endsWith("/start")).data;
    assert.deepEqual(started.accepted, []);
    assert.equal(existsSync(path.join(project.root, "call.json")), false);
  });

  it("refuses a base URL outside the local allowlist: the run ends error without running", async () => {
    const project = makeProject();
    const fake = await fakeServer();
    servers.push(fake);
    fake.state.run = claimable([CART], { base_url: "https://prod.example.com" });
    const { code } = await start({ project, fake, home: home(), until: (s) => s.finished });
    assert.equal(code, 0);
    assert.deepEqual(fake.state.finished, { status: "error", exit_code: null, reason: "base_url_not_allowed" });
    assert.equal(fake.calls.some((c) => c.path.endsWith("/start")), false);
  });

  it("exits 3 when the token is refused (revoked)", async () => {
    const project = makeProject();
    const fake = await fakeServer({ "runner/claim": () => [401, { message: "This runner was revoked." }] });
    servers.push(fake);
    const { code, logs } = await start({ project, fake, home: home(), exitAfter: false });
    assert.equal(code, 3);
    assert.match(logs.join("\n"), /revoked.*runner login/);
  });

  it("finishes the run a crashed daemon left running (error / runner_restarted)", async () => {
    const project = makeProject();
    const fake = await fakeServer();
    servers.push(fake);
    const { code } = await start({ project, fake, home: home(), until: (s) => s.finished, preState: { run: RUN, key: "RUN-1", phase: "running", pid: 999999 } });
    assert.equal(code, 0);
    assert.deepEqual(fake.state.finished, { status: "error", exit_code: null, reason: "runner_restarted" });
  });

  it("refuses to start with Playwright older than 1.50", async () => {
    const project = makeProject({ version: "1.49.0" });
    const fake = await fakeServer();
    servers.push(fake);
    const { code, logs } = await start({ project, fake, home: home(), exitAfter: false });
    assert.equal(code, 1);
    assert.match(logs.join("\n"), /Playwright 1\.49\.0 found .* needs Playwright 1\.50\.0 or newer/);
    assert.equal(fake.calls.length, 0);
  });
});
