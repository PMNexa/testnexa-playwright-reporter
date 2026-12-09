// Unit tests (node:test, mocked fetch): `node --test test/`.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import TestNexaReporter, {
  attachmentsOf,
  automationId,
  chunk,
  cycleUrl,
  executionUrl,
  metadataOf,
  reasonOf,
  runIdOf,
  statusOf,
  stepSummary,
  titleOf,
  toEntry,
} from "../src/index.js";

const TOKEN = "tnxp_secret-token-value";

function fakeTest({ title = "adds an item", describe = ["Cart"], file = "cart.spec.ts", outcome = "expected",
  results = [{ status: "passed", duration: 1200 }], annotations = [], tags = [] } = {}) {
  return {
    title,
    annotations,
    tags,
    results: results.map((row) => ({ steps: [], attachments: [], ...row })),
    titlePath: () => ["", "chromium", file, ...describe, title],
    location: { file: `/abs/${file}`, line: 12, column: 3 },
    outcome: () => outcome,
  };
}

describe("mapping a Playwright test", () => {
  it("takes the automation id from an annotation, then a tag", () => {
    assert.equal(automationId(fakeTest({ annotations: [{ type: "testnexa", description: "TC-123" }], tags: ["@TC-9"] })), "TC-123");
    assert.equal(automationId(fakeTest({ annotations: [{ type: "TestNexa", description: " AUTH-1 " }] })), "AUTH-1");
    assert.equal(automationId(fakeTest({ tags: ["@smoke", "@TC-7"] })), "TC-7");
    assert.equal(automationId(fakeTest({ tags: ["@testnexa:checkout.pay"] })), "checkout.pay");
    assert.equal(automationId(fakeTest({ title: "logs in @TC-42" })), "TC-42");
    assert.equal(automationId(fakeTest({ tags: ["@smoke"] })), "");
  });

  it("names it like the JUnit reporter: file, then describes › title", () => {
    assert.deepEqual(titleOf(fakeTest({ describe: ["Cart", "empty"] })), {
      classname: "cart.spec.ts",
      name: "Cart › empty › adds an item",
    });
    assert.deepEqual(titleOf(fakeTest({ describe: [] })), { classname: "cart.spec.ts", name: "adds an item" });
  });

  it("maps statuses: flaky passes, failures keep their kind", () => {
    assert.equal(statusOf(fakeTest()), "passed");
    assert.equal(statusOf(fakeTest({ outcome: "skipped", results: [{ status: "skipped" }] })), "skipped");
    assert.equal(statusOf(fakeTest({ outcome: "unexpected", results: [{ status: "failed" }] })), "failed");
    assert.equal(statusOf(fakeTest({ outcome: "unexpected", results: [{ status: "timedOut" }] })), "timedOut");
    assert.equal(statusOf(fakeTest({ outcome: "unexpected", results: [{ status: "interrupted" }] })), "interrupted");
    assert.equal(statusOf(fakeTest({ outcome: "flaky", results: [{ status: "failed" }, { status: "passed" }] })), "passed");
    // test.fail() that failed: expected -> passed; that passed: unexpected -> failed.
    assert.equal(statusOf(fakeTest({ outcome: "expected", results: [{ status: "failed" }] })), "passed");
    assert.equal(statusOf(fakeTest({ outcome: "unexpected", results: [{ status: "passed" }] })), "failed");
  });

  it("builds the entry: duration, retries, flaky, error, steps", () => {
    const flaky = toEntry(
      fakeTest({ outcome: "flaky", results: [{ status: "failed", duration: 500, error: { message: "x" } }, { status: "passed", duration: 700 }] }),
      3,
    );
    assert.deepEqual(
      { ref: flaky.ref, status: flaky.status, duration: flaky.duration, retries: flaky.retries, flaky: flaky.flaky },
      { ref: "3", status: "passed", duration: 1.2, retries: 1, flaky: true },
    );
    assert.equal(flaky.message, undefined);
    const failed = toEntry(
      fakeTest({
        outcome: "unexpected",
        results: [
          {
            status: "failed",
            duration: 2000,
            error: { message: "\u001b[31mexpect(received)\u001b[39m", stack: "at cart.spec.ts:4" },
            steps: [
              { category: "test.step", title: "open" },
              { category: "pw:api", title: "page.click" },
              { category: "test.step", title: "pay", error: { message: "boom" } },
            ],
          },
        ],
      }),
      0,
    );
    assert.equal(failed.message, "expect(received)");
    assert.equal(failed.stack, "at cart.spec.ts:4");
    assert.deepEqual(failed.steps, [
      { title: "open", status: "passed" },
      { title: "pay", status: "failed", error: "boom" },
    ]);
  });

  it("chunks without splitting one test's entries", () => {
    const entries = [
      { id: "A", classname: "", name: "a" },
      { id: "A", classname: "", name: "a" },
      { id: "", classname: "f", name: "b" },
      { id: "", classname: "f", name: "c" },
      { id: "", classname: "f", name: "c" },
    ];
    assert.deepEqual(chunk(entries, 2).map((part) => part.length), [2, 1, 2]);
    assert.deepEqual(chunk(entries, 500).map((part) => part.length), [5]);
  });

  it("picks attachments: failed tests by default, all with true, none with false", () => {
    const shot = { name: "screenshot", path: "/x.png", contentType: "image/png" };
    const failed = fakeTest({ outcome: "unexpected", results: [{ status: "failed", attachments: [shot] }] });
    const passed = fakeTest({ results: [{ status: "passed", attachments: [shot] }] });
    assert.equal(attachmentsOf(failed, "on-failure").length, 1);
    assert.equal(attachmentsOf(passed, "on-failure").length, 0);
    assert.equal(attachmentsOf(passed, true).length, 1);
    assert.equal(attachmentsOf(failed, false).length, 0);
  });
});

describe("discovery metadata (TCO-26)", () => {
  it("sends file, line, title path, tags, annotations and project", () => {
    const test = fakeTest({
      file: "checkout\\cart.spec.ts",
      describe: ["Cart", "empty"],
      tags: ["@smoke"],
      annotations: [{ type: "issue", description: "JIRA-1" }, { type: "slow" }, null],
    });
    assert.deepEqual(metadataOf(test), {
      file: "checkout/cart.spec.ts",
      line: 12,
      titlePath: ["Cart", "empty", "adds an item"],
      tags: ["@smoke"],
      annotations: [
        { type: "issue", description: "JIRA-1" },
        { type: "slow", description: "" },
      ],
      project: "chromium",
    });
    const entry = toEntry(test, 0);
    assert.equal(entry.file, "checkout/cart.spec.ts");
    assert.equal(entry.project, "chromium");
  });
});

describe("run id and error reasons", () => {
  it("takes the run id from the option, TESTNEXA_RUN_ID, then the CI", () => {
    assert.equal(runIdOf("mine", { GITHUB_RUN_ID: "1" }), "mine");
    assert.equal(runIdOf(undefined, { TESTNEXA_RUN_ID: "t-1", GITHUB_RUN_ID: "1" }), "t-1");
    assert.equal(runIdOf(undefined, { GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "2" }), "github-77-2");
    assert.equal(runIdOf(undefined, { CI_PIPELINE_ID: "9" }), "gitlab-9");
    assert.equal(runIdOf(undefined, { BUILD_TAG: "jenkins-x-5" }), "jenkins-jenkins-x-5");
    assert.equal(runIdOf(undefined, {}), "");
  });

  it("prefers field errors over the generic message", () => {
    assert.equal(
      reasonOf({ message: "Request failed validation.", field_errors: { test_cycle: ["This test cycle is completed."] } }),
      "test_cycle: This test cycle is completed.",
    );
    assert.equal(reasonOf({ message: "Unknown or revoked project API token." }), "Unknown or revoked project API token.");
  });
});

describe("the reporter", () => {
  let calls;
  let lines;
  const realFetch = globalThis.fetch;

  function mockFetch(handler) {
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      const reply = await handler(url, init);
      if (reply instanceof Error) throw reply;
      return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200 });
    };
  }

  function reporter(options = {}) {
    const instance = new TestNexaReporter({
      url: "https://tn.example/",
      token: TOKEN,
      project: "DEMO",
      logger: (line) => lines.push(line),
      ...options,
    });
    return instance;
  }

  function run(instance, tests) {
    instance.onBegin({}, { allTests: () => tests });
    return instance.onEnd({ status: "passed" });
  }

  beforeEach(() => {
    calls = [];
    lines = [];
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("finds or creates the cycle, posts one batch, prints unmatched tests", async () => {
    mockFetch((url, init) => {
      if (url.endsWith("/cycles/find-or-create")) return { status: 201, body: { id: "c1", name: "CI 7", created: true } };
      const sent = JSON.parse(init.body);
      return {
        body: {
          created: ["TC-1"],
          updated: [],
          counts: { passed: 1, failed: 0 },
          unmatched: [{ classname: "x.spec.ts", name: "lost", status: "passed" }],
          executions: [{ ref: sent.tests[0].ref, test_execution: "e1" }],
        },
      };
    });
    const out = await run(reporter({ cycleName: "CI 7", build: "abc", environment: "staging", runId: "gh-7-1" }), [
      fakeTest({ tags: ["@TC-1"] }),
      fakeTest({ file: "x.spec.ts", describe: [], title: "lost" }),
    ]);
    assert.equal(out, undefined);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "https://tn.example/api/v1/cycles/find-or-create");
    assert.deepEqual(JSON.parse(calls[0].init.body), { project: "DEMO", name: "CI 7", build: "abc", test_environment: "staging" });
    assert.equal(calls[1].url, "https://tn.example/api/v1/cycles/c1/results");
    assert.equal(calls[1].init.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(calls[1].init.headers["Content-Type"], "application/json");
    const body = JSON.parse(calls[1].init.body);
    assert.equal(body.format, "testnexa-playwright/2");
    assert.equal(body.discover, "create-draft"); // the default
    assert.equal(body.tests[1].file, "x.spec.ts");
    assert.deepEqual(body.tests[1].titlePath, ["lost"]);
    assert.equal(body.run, "gh-7-1");
    assert.equal(body.tests.length, 2);
    assert.equal(body.tests[0].id, "TC-1");
    const printed = lines.join("\n");
    assert.match(printed, /1 tests matched no test case/);
    assert.match(printed, /x\.spec\.ts › lost/);
    assert.doesNotMatch(printed, /secret-token-value/);
  });

  it("runner mode (TCO-54): cycle, discover, output and progress files from the environment", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tnx-runner-mode-"));
    const saved = { ...process.env };
    Object.assign(process.env, {
      TESTNEXA_CYCLE_ID: "cyc-9",
      TESTNEXA_DISCOVER: "record",
      TESTNEXA_OUTPUT_FILE: join(dir, "out.json"),
      TESTNEXA_PROGRESS_FILE: join(dir, "progress.jsonl"),
    });
    try {
      let outputWhilePosting;
      mockFetch(async () => {
        outputWhilePosting = JSON.parse(await readFile(join(dir, "out.json"), "utf8"));
        return { body: { created: [], updated: [] } };
      });
      const instance = reporter({ runId: "runner:r1" });
      const test = fakeTest({ annotations: [{ type: "testnexa", description: "TC-5" }] });
      instance.onBegin({}, { allTests: () => [test] });
      instance.onTestBegin(test);
      instance.onTestEnd(test);
      await instance.onEnd({ status: "passed" });
      // No find-or-create: the run's cycle.
      assert.deepEqual(calls.map((call) => call.url), ["https://tn.example/api/v1/cycles/cyc-9/results"]);
      assert.equal(JSON.parse(calls[0].init.body).discover, "record");
      // The payload is kept before posting (posted: false), then marked posted.
      assert.equal(outputWhilePosting.posted, false);
      assert.equal(outputWhilePosting.cycle, "cyc-9");
      const output = JSON.parse(await readFile(join(dir, "out.json"), "utf8"));
      assert.equal(output.posted, true);
      assert.equal(output.run, "runner:r1");
      assert.equal(output.tests[0].name, "Cart › adds an item");
      const progress = (await readFile(join(dir, "progress.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(progress, [
        { ref: "cart.spec.ts.Cart › adds an item", id: "TC-5", status: "running" },
        { ref: "cart.spec.ts.Cart › adds an item", id: "TC-5", status: "passed" },
      ]);
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    }
  });

  it("keeps the payload unposted when TestNexa is down (the runner re-posts it)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tnx-runner-down-"));
    mockFetch(() => new TypeError("fetch failed"));
    const instance = reporter({ cycleId: "cyc-1", outputFile: join(dir, "out.json") });
    await run(instance, [fakeTest()]);
    const output = JSON.parse(await readFile(join(dir, "out.json"), "utf8"));
    assert.equal(output.posted, false);
    assert.equal(output.tests.length, 1);
    assert.deepEqual(calls.map((call) => call.url), ["https://tn.example/api/v1/cycles/cyc-1/results"]);
  });

  it("says why a test's id did not map it (unmapped_ids)", async () => {
    const reason = "TC-2 was made by automated test discovery for another automated test (b.spec.ts.other), so this test is not mapped by that key.";
    mockFetch((url) => {
      if (url.endsWith("/cycles/find-or-create")) return { status: 201, body: { id: "c1", name: "CI 7", created: true } };
      return {
        body: {
          created: [],
          updated: ["TC-1"],
          counts: { passed: 1 },
          unmatched: [],
          unmapped_ids: [{ id: "TC-2", classname: "a.spec.ts", name: "Cart › adds", reason, ref: "0" }],
          executions: [],
        },
      };
    });
    await run(reporter({ cycleName: "CI 7" }), [fakeTest({ tags: ["@TC-2"] })]);
    const printed = lines.join("\n");
    assert.ok(printed.includes(`[testnexa] Id TC-2 of a.spec.ts › Cart › adds not used: ${reason}`), printed);
  });

  it("an older TestNexa without unmapped_ids prints no such line", async () => {
    mockFetch(() => ({ body: { created: [], updated: [], counts: {}, unmatched: [], executions: [] } }));
    await run(reporter({ cycle: "c1" }), [fakeTest({ tags: ["@TC-2"] })]);
    assert.doesNotMatch(lines.join("\n"), /not used:/);
  });

  it("uses a given cycle and chunks large runs", async () => {
    mockFetch(() => ({ body: { created: [], updated: [], counts: {}, unmatched: [], executions: [] } }));
    const tests = Array.from({ length: 5 }, (_, index) => fakeTest({ title: `t${index}` }));
    await run(reporter({ cycle: "c9", chunkSize: 2 }), tests);
    assert.deepEqual(calls.map((call) => call.url), Array(3).fill("https://tn.example/api/v1/cycles/c9/results"));
    assert.deepEqual(calls.map((call) => JSON.parse(call.init.body).tests.length), [2, 2, 1]);
  });

  it("uploads failure attachments to the execution", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tn-reporter-"));
    const path = join(dir, "test-failed-1.png");
    await writeFile(path, "png-bytes");
    mockFetch((url) =>
      url.endsWith("/results")
        ? { body: { created: ["TC-1"], counts: { failed: 1 }, executions: [{ ref: "0", test_execution: "e1" }] } }
        : { status: 201, body: { id: "a1" } },
    );
    await run(reporter({ cycle: "c1" }), [
      fakeTest({
        tags: ["@TC-1"],
        outcome: "unexpected",
        results: [
          {
            status: "failed",
            error: { message: "boom" },
            attachments: [
              { name: "screenshot", path, contentType: "image/png" },
              { name: "note", body: Buffer.from("hello"), contentType: "text/plain" },
              { name: "gone", path: join(dir, "missing.zip"), contentType: "application/zip" },
            ],
          },
        ],
      }),
    ]);
    const uploads = calls.filter((call) => call.url.endsWith("/results/attachments"));
    assert.equal(uploads.length, 2);
    assert.equal(uploads[0].url, "https://tn.example/api/v1/cycles/c1/results/attachments");
    const form = uploads[0].init.body;
    assert.equal(form.get("test_execution"), "e1");
    assert.equal(form.get("name"), "screenshot - test-failed-1.png");
    assert.equal(await form.get("file").text(), "png-bytes");
    assert.match(lines.join("\n"), /2 attachments/);
  });

  it("a bad token: warns, never prints it, leaves the run's result alone", async () => {
    mockFetch(() => ({ status: 401, body: { message: "Unknown or revoked project API token." } }));
    const out = await run(reporter({ cycle: "c1" }), [fakeTest()]);
    assert.equal(out, undefined);
    const printed = lines.join("\n");
    assert.match(printed, /401 \(check the project API token\)/);
    assert.match(printed, /result is unchanged/);
    assert.doesNotMatch(printed, /secret-token-value/);
  });

  it("a completed cycle: the warning says why", async () => {
    mockFetch(() => ({
      status: 400,
      body: { code: "validation_error", message: "Request failed validation.", field_errors: { test_cycle: ["This test cycle is completed."] } },
    }));
    assert.equal(await run(reporter({ cycle: "c1" }), [fakeTest()]), undefined);
    assert.match(lines.join("\n"), /TestNexa answered 400: test_cycle: This test cycle is completed\. Results were not sent/);
  });

  it("an unreachable server: warns; failOnError fails the run", async () => {
    mockFetch(() => new TypeError(`fetch failed for ${TOKEN}`));
    assert.equal(await run(reporter({ cycle: "c1" }), [fakeTest()]), undefined);
    assert.match(lines.join("\n"), /TestNexa unreachable at https:\/\/tn\.example/);
    assert.doesNotMatch(lines.join("\n"), /secret-token-value/);
    lines = [];
    assert.deepEqual(await run(reporter({ cycle: "c1", failOnError: true }), [fakeTest()]), { status: "failed" });
    assert.match(lines.join("\n"), /Failing the run \(failOnError\)/);
  });

  it("missing configuration: warns without calling out", async () => {
    mockFetch(() => ({ body: {} }));
    assert.equal(await run(reporter({ token: "" , cycle: "c1"}), [fakeTest()]), undefined);
    assert.equal(await run(reporter({}), [fakeTest()]), undefined);
    assert.equal(calls.length, 0);
    assert.match(lines.join("\n"), /Set `url` and `token`/);
    assert.match(lines.join("\n"), /Set `cycle`/);
  });
  it("sends the discover option and prints what discovery did", async () => {
    mockFetch(() => ({
      body: {
        created: [],
        updated: [],
        counts: {},
        unmatched: [],
        executions: [],
        discovered: {
          mode: "create-draft",
          reason: "",
          created_cases: [{ id: "x", key: "TC-5", title: "adds an item", ref: "cart.spec.ts.Cart › adds an item" }],
          recorded: [{ ref: "cart.spec.ts.Cart › adds an item", state: "linked", test_case: "TC-5" }],
          pending_approval: [{ key: "TC-5", ref: "cart.spec.ts.Cart › adds an item", status: "passed" }],
        },
      },
    }));
    await run(reporter({ cycle: "c1" }), [fakeTest()]);
    assert.equal(JSON.parse(calls[0].init.body).discover, "create-draft");
    const printed = lines.join("\n");
    assert.match(printed, /1 new tests linked as Draft test cases \(waiting for approval\): TC-5/);
    assert.match(printed, /1 Draft test cases wait for approval/);

    calls = [];
    lines = [];
    mockFetch(() => ({
      body: {
        unmatched: [{ classname: "x.spec.ts", name: "lost", status: "passed" }],
        discovered: { mode: "record", reason: "This project API token may not create test cases.", created_cases: [], recorded: [{}], pending_approval: [] },
      },
    }));
    await run(reporter({ cycle: "c1", discover: "record" }), [fakeTest()]);
    assert.equal(JSON.parse(calls[0].init.body).discover, "record");
    assert.match(lines.join("\n"), /Discovery: This project API token may not create test cases\./);
    assert.match(lines.join("\n"), /kept as automated test candidates/);
  });

  it("drafts that already ran (no approval rule) are not called waiting for approval", async () => {
    mockFetch(() => ({
      body: {
        created: ["TC-5"],
        counts: { passed: 1 },
        discovered: {
          mode: "create-draft",
          reason: "",
          created_cases: [{ id: "x", key: "TC-5", title: "adds an item", ref: "r" }],
          recorded: [{ ref: "r", state: "linked", test_case: "TC-5" }],
          pending_approval: [],
        },
      },
    }));
    await run(reporter({ cycle: "c1" }), [fakeTest()]);
    const printed = lines.join("\n");
    assert.match(printed, /1 new tests linked as Draft test cases: TC-5/);
    assert.doesNotMatch(printed, /waiting for approval|wait for approval/);
  });

  it("discover off: unmatched tests are dropped as before; a bad value only warns", async () => {
    mockFetch(() => ({ body: { unmatched: [{ classname: "x.spec.ts", name: "lost", status: "passed" }] } }));
    await run(reporter({ cycle: "c1", discover: "off" }), [fakeTest()]);
    assert.equal(JSON.parse(calls[0].init.body).discover, "off");
    assert.match(lines.join("\n"), /nothing recorded for them/);

    calls = [];
    lines = [];
    assert.equal(await run(reporter({ cycle: "c1", discover: "maybe" }), [fakeTest()]), undefined);
    assert.equal(calls.length, 0);
    assert.match(lines.join("\n"), /Set `discover` to one of create-draft, record, off \(got "maybe"\)/);
  });

  describe("run summary and GitHub Actions step summary (TCO-25)", () => {
    let dir;
    let summaryFile;
    const savedEnv = process.env.GITHUB_STEP_SUMMARY;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "tn-summary-"));
      summaryFile = join(dir, "step-summary.md");
      delete process.env.GITHUB_STEP_SUMMARY;
    });
    afterEach(() => {
      if (savedEnv === undefined) delete process.env.GITHUB_STEP_SUMMARY;
      else process.env.GITHUB_STEP_SUMMARY = savedEnv;
    });

    const failing = (title, tag) =>
      fakeTest({ title, tags: tag ? [tag] : [], outcome: "unexpected", results: [{ status: "failed", error: { message: "boom" } }] });

    function mockRun({ failures = 1, name = "CI 1234" } = {}) {
      mockFetch((url, init) => {
        if (url.endsWith("/cycles/find-or-create")) return { body: { id: "c42", name, created: false } };
        const sent = JSON.parse(init.body);
        return {
          body: {
            created: [],
            updated: sent.tests.filter((row) => row.id).map((row) => row.id),
            counts: { passed: 1, failed: failures },
            unmatched: sent.tests.filter((row) => !row.id).map((row) => ({ classname: row.classname, name: row.name, status: row.status })),
            executions: sent.tests
              .filter((row) => row.id)
              .map((row) => ({ ref: row.ref, test_execution: `e-${row.id}`, key: row.id })),
            discovered: { mode: "create-draft", reason: "", created_cases: [{ key: "TC-9" }], recorded: [], pending_approval: [{ key: "TC-9" }] },
          },
        };
      });
    }

    it("builds cycle and execution links from `url` with no double slash", () => {
      assert.equal(cycleUrl("https://tn.example///", "c1"), "https://tn.example/test-execution/cycles/c1");
      assert.equal(cycleUrl("https://tn.example", "c1"), "https://tn.example/test-execution/cycles/c1");
      assert.equal(cycleUrl("https://tn.example/sub/", "c1"), "https://tn.example/sub/test-execution/cycles/c1");
      assert.equal(executionUrl("https://tn.example/", "e1"), "https://tn.example/test-execution/run/e1");
    });

    it("prints the totals line and the cycle URL last", async () => {
      mockRun();
      await run(reporter({ cycleName: "CI 1234" }), [fakeTest({ tags: ["@TC-1"] }), failing("breaks", "@TC-2"), fakeTest({ title: "later", outcome: "skipped", results: [{ status: "skipped" }] })]);
      assert.equal(lines.at(-2), '[testnexa] 3 results → cycle "CI 1234" (1 passed, 1 failed, 1 skipped)');
      assert.equal(lines.at(-1), "[testnexa] Open: https://tn.example/test-execution/cycles/c42");
      assert.doesNotMatch(lines.join("\n"), /\/\/test-execution/);
    });

    it("a cycle given by id: the totals name the id", async () => {
      mockFetch(() => ({ body: { counts: {} } }));
      await run(reporter({ cycle: "c9" }), [fakeTest()]);
      assert.equal(lines.at(-2), "[testnexa] 1 results → cycle c9 (1 passed, 0 failed, 0 skipped)");
      assert.equal(lines.at(-1), "[testnexa] Open: https://tn.example/test-execution/cycles/c9");
    });

    it("no GITHUB_STEP_SUMMARY: no file is written", async () => {
      mockRun();
      await run(reporter({ cycleName: "CI 1234" }), [failing("breaks", "@TC-2")]);
      assert.deepEqual(await readdir(dir), []);
    });

    it("appends (never overwrites) a Markdown step summary: totals, cycle link, failed tests with links", async () => {
      await writeFile(summaryFile, "## Earlier step\n");
      process.env.GITHUB_STEP_SUMMARY = summaryFile;
      mockRun();
      await run(reporter({ cycleName: "CI 1234" }), [fakeTest({ tags: ["@TC-1"] }), failing("breaks | badly", "@TC-2"), failing("lost")]);
      const text = await readFile(summaryFile, "utf8");
      assert.ok(text.startsWith("## Earlier step\n"));
      assert.match(text, /### TestNexa: test cycle "CI 1234"/);
      assert.match(text, /\*\*3 results\*\*: 1 passed, 2 failed, 0 skipped\./);
      assert.match(text, /\[Open the test cycle in TestNexa\]\(https:\/\/tn\.example\/test-execution\/cycles\/c42\)/);
      assert.match(text, /\| cart\.spec\.ts › Cart › breaks \\\| badly \| \[TC-2\]\(https:\/\/tn\.example\/test-execution\/run\/e-TC-2\) \| failed \|/);
      assert.match(text, /\| cart\.spec\.ts › Cart › lost \| not matched \| failed \|/);
      assert.match(text, /- 1 tests matched no test case\./);
      assert.match(text, /- 1 new tests linked as Draft test cases \(1 waiting for approval\)\./);

      // A second run (another shard) appends below.
      await run(reporter({ cycleName: "CI 1234" }), [fakeTest({ tags: ["@TC-1"] })]);
      const again = await readFile(summaryFile, "utf8");
      assert.ok(again.startsWith(text));
      assert.equal(again.match(/### TestNexa/g).length, 2);
    });

    it("counts the test ids that did not map", () => {
      const text = stepSummary({ url: "https://tn.example", cycle: { id: "c1" }, total: 1, counts: { passed: 1, failed: 0, skipped: 0 }, failures: [], unmatched: 0, unmappedIds: 2, drafts: 0, waiting: 0 });
      assert.match(text, /- 2 test ids \(`@TC-<n>`, `@testnexa:<id>`\) did not map: see the run's log\./);
    });

    it("lists at most 50 failed tests", () => {
      const failures = Array.from({ length: 60 }, (_, index) => ({ title: `t${index}`, status: "failed", key: `TC-${index}`, execution: `e${index}` }));
      const text = stepSummary({ url: "https://tn.example", cycle: { id: "c1" }, total: 60, counts: { passed: 0, failed: 60, skipped: 0 }, failures, unmatched: 0, drafts: 0, waiting: 0 });
      assert.equal(text.match(/test-execution\/run\//g).length, 50);
      assert.match(text, /#### Failed tests \(60\)/);
      assert.match(text, /and 10 more failed tests/);
      assert.doesNotMatch(text, /TC-50\]/);
    });

    it("summary: false prints the one-line totals only and writes no step summary", async () => {
      process.env.GITHUB_STEP_SUMMARY = summaryFile;
      mockRun();
      await run(reporter({ cycleName: "CI 1234", summary: false }), [fakeTest({ tags: ["@TC-1"] }), failing("lost")]);
      assert.deepEqual(lines, ['[testnexa] 2 results → cycle "CI 1234" (1 passed, 1 failed, 0 skipped)']);
      assert.deepEqual(await readdir(dir), []);
    });

    it("the token never appears in the console or the step summary", async () => {
      process.env.GITHUB_STEP_SUMMARY = summaryFile;
      // The worst case: the token sits in every name the server and the tests send back.
      mockRun({ name: `CI ${TOKEN}` });
      await run(reporter({ cycleName: `CI ${TOKEN}`, url: `https://tn.example/${TOKEN}/` }), [failing(`leaks ${TOKEN}`, "@TC-2")]);
      const printed = lines.join("\n");
      const text = await readFile(summaryFile, "utf8");
      assert.match(printed, /Open: /);
      assert.match(text, /Failed tests/);
      assert.doesNotMatch(printed, /secret-token-value/);
      assert.doesNotMatch(text, /secret-token-value/);
    });
  });
});
