// How the runner turns a run request's scope into a Playwright run (TCO-54,
// TestNexa `docs/runner.md` sections 4 and 5, rules R1-R4):
// - The server sends refs, never a command. A ref is ACCEPTED only when the
//   runner's own discovery (`playwright test --list --reporter=json` in the
//   configured cwd) knows a test with that ref - `classname.name` exactly as
//   the reporter computes it, or the test's explicit automation id - and the
//   test's file resolves (realpath, symlinks followed) inside `testDir`.
// - What runs is built from the runner's OWN discovery values: a
//   `--test-list` file (Playwright 1.50+) of `file › describe › title` lines,
//   and a fixed argv for `node <@playwright/test cli> test`, spawned without
//   a shell. Nothing the server sent is ever an argument, a path or an
//   environment value of the child, so shell metacharacters in a ref are
//   inert: such a ref is simply unknown and rejected.
import { realpathSync } from "node:fs";
import nodePath from "node:path";

import { automationId } from "../index.js";

export const MIN_PLAYWRIGHT = [1, 50, 0];
const SEP = " › ";

// --- Playwright version --------------------------------------------------------------

export function parseVersion(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? "").trim());
  return match ? match.slice(1, 4).map(Number) : null;
}

/** Whether `version` (text) is at least `minimum` ([major, minor, patch]). */
export function atLeast(version, minimum = MIN_PLAYWRIGHT) {
  const parts = parseVersion(version);
  if (!parts) return false;
  for (let i = 0; i < 3; i++) {
    if (parts[i] !== minimum[i]) return parts[i] > minimum[i];
  }
  return true;
}

// --- discovery -------------------------------------------------------------------------

/**
 * The tests of a `playwright test --list --reporter=json` report: one row per
 * test (projects merged) - `{key, id, classname, name, file, titles, line,
 * projects}`. `key` = `classname.name` (the reporter's ref), `file` = the
 * file relative to the config's rootDir (what `--test-list` matches),
 * `titles` = describe blocks + title.
 */
export function parseDiscovery(report) {
  const rootDir = String(report?.config?.rootDir ?? "");
  const tests = new Map();
  const walk = (suite, fileSuite, titles) => {
    for (const spec of suite.specs ?? []) {
      const path = [...titles, String(spec.title ?? "")];
      const classname = String(fileSuite.title ?? "");
      const name = path.join(SEP);
      const key = classname ? `${classname}.${name}` : name;
      const first = spec.tests?.[0] ?? {};
      // The JSON reporter strips the "@" of tags; `automationId` reads them with it.
      const id = automationId({
        title: spec.title,
        annotations: first.annotations ?? [],
        tags: (spec.tags ?? []).map((tag) => (String(tag).startsWith("@") ? String(tag) : `@${tag}`)),
      });
      const row = tests.get(key) ?? {
        key,
        id,
        classname,
        name,
        file: String(fileSuite.file ?? fileSuite.title ?? "").replace(/\\/g, "/"),
        titles: path,
        line: spec.line ?? null,
        projects: [],
      };
      for (const test of spec.tests ?? []) {
        if (test.projectName != null && !row.projects.includes(test.projectName)) row.projects.push(String(test.projectName));
      }
      tests.set(key, row);
    }
    for (const child of suite.suites ?? []) walk(child, fileSuite, [...titles, String(child.title ?? "")]);
  };
  for (const fileSuite of report?.suites ?? []) walk(fileSuite, fileSuite, []);
  const projects = (report?.config?.projects ?? []).map((project) => String(project.name ?? "")).filter(Boolean);
  const errors = (report?.errors ?? []).map((error) => String(error?.message ?? error).split("\n")[0]);
  return { rootDir, tests: [...tests.values()], projects, errors };
}

// --- validation ------------------------------------------------------------------------------

function inside(child, parent) {
  const relative = nodePath.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !nodePath.isAbsolute(relative));
}

/** Why a discovered test cannot be written as a `--test-list` line, or "".
 * Playwright splits a line on "›", trims every token, reads `[..]` as a
 * project, `#` as a comment and `:<n>` at the file's end as a line number. */
export function unlistable(test) {
  if (!test.file || /[\r\n›]/.test(test.file) || /^[#[]/.test(test.file) || /:\d+$/.test(test.file)) return "file_not_listable";
  for (const title of test.titles) {
    if (!title || /[\r\n›]/.test(title) || title !== title.trim()) return "title_not_listable";
  }
  return "";
}

/**
 * Splits the server's refs into accepted and rejected against local
 * discovery. `refs`: the claim's `[{ref, ...}]` (only `ref` is read).
 * Returns `{accepted: [server ref], rejected: [{ref, reason}], tests:
 * [discovered test], refOf: Map(test key -> server ref)}`. Reasons:
 * `unknown_ref` (no local test has it), `outside_test_dir` (its file
 * resolves outside `testDir`), `file_not_listable` / `title_not_listable`.
 */
export function validateRefs(refs, discovery, testDir, realpath = realpathSync) {
  const accepted = [];
  const rejected = [];
  const tests = [];
  const refOf = new Map();
  const byKey = new Map(discovery.tests.map((test) => [test.key, [test]]));
  const byId = new Map();
  for (const test of discovery.tests) {
    if (!test.id) continue;
    if (!byId.has(test.id)) byId.set(test.id, []);
    byId.get(test.id).push(test);
  }
  const realTestDir = realpath(testDir);
  const seen = new Set();
  for (const row of refs ?? []) {
    const ref = typeof row === "string" ? row : String(row?.ref ?? "");
    if (seen.has(ref)) continue;
    seen.add(ref);
    const matches = byKey.get(ref) ?? byId.get(ref) ?? [];
    if (!ref || !matches.length) {
      rejected.push({ ref, reason: "unknown_ref" });
      continue;
    }
    let reason = "";
    for (const test of matches) {
      let real;
      try {
        real = realpath(nodePath.resolve(discovery.rootDir, test.file));
      } catch {
        reason = "unknown_ref";
        break;
      }
      if (!inside(real, realTestDir)) {
        reason = "outside_test_dir";
        break;
      }
      reason = unlistable(test);
      if (reason) break;
    }
    if (reason) {
      rejected.push({ ref, reason });
      continue;
    }
    accepted.push(ref);
    for (const test of matches) {
      if (!refOf.has(test.key)) {
        refOf.set(test.key, ref);
        tests.push(test);
      }
    }
  }
  return { accepted, rejected, tests, refOf };
}

/** The `--test-list` file's text: one `file › describe › title` per test. */
export function testListText(tests) {
  const lines = [...new Set(tests.map((test) => [test.file, ...test.titles].join(SEP)))];
  return `# TestNexa runner: tests accepted for this run\n${lines.join("\n")}\n`;
}

// --- the command --------------------------------------------------------------------------

/**
 * The fixed command template (R2): `[node, [cli, "test", ...]]`, spawned with
 * `shell: false`. Every value comes from the local config or the runner's own
 * files: `cli` (the project's `@playwright/test` cli.js), `testList` (a file
 * the runner wrote), `reporter` (this package's reporter module) and the
 * optional Playwright `config`.
 */
export function buildCommand({ node = process.execPath, cli, testList, reporter, config = "" }) {
  if (!cli || !testList || !reporter) throw new Error("buildCommand needs cli, testList and reporter.");
  // Playwright splits `--reporter` on commas.
  if (reporter.includes(",")) throw new Error(`The reporter path holds a comma: ${reporter}`);
  const args = [cli, "test", "--test-list", testList, `--reporter=line,${reporter}`];
  if (config) args.push("--config", config);
  return { command: node, args };
}

/** The discovery command: same template, `--list --reporter=json`. */
export function discoveryCommand({ node = process.execPath, cli, config = "" }) {
  const args = [cli, "test", "--list", "--reporter=json"];
  if (config) args.push("--config", config);
  return { command: node, args };
}

// --- secrets ---------------------------------------------------------------------------------

const TOKEN_PATTERN = /(tnx[prs]_)[A-Za-z0-9_-]+/g;
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY/i;

/** The values to hide in the log (R12): the token in use and env values
 * named like a secret (4+ characters). */
export function secretsOf(token, env = process.env) {
  const values = new Set(token ? [String(token)] : []);
  for (const [name, value] of Object.entries(env)) {
    if (SECRET_NAME.test(name) && value && String(value).length >= 4) values.add(String(value));
  }
  return [...values].sort((a, b) => b.length - a.length);
}

/** `text` with TestNexa tokens and the given secret values masked. */
export function maskSecrets(text, secrets = []) {
  let out = String(text ?? "");
  for (const value of secrets) if (value) out = out.split(value).join("****");
  return out.replace(TOKEN_PATTERN, "$1****");
}
