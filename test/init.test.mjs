// Unit tests of `init` (TCO-31): node:test, mocked fetch, temp directories.
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import TestNexaReporter, { credentialsOf, parseDotEnv } from "../src/index.js";
import {
  PACKAGE,
  deviceLogin,
  detectPackageManager,
  ensureGitignore,
  envValue,
  findConfig,
  installCommand,
  main,
  maskToken,
  normalizeUrl,
  parseArgs,
  patchConfig,
  setEnvValue,
} from "../src/init.js";

const TOKEN = "tnxp_SECRETsecretSECRETsecretSECRETsecret0123";
const URL_ = "https://testnexa.example";

// What `npm init playwright@latest` writes (Playwright 1.5x), trimmed.
const FRESH_CONFIG = `import { defineConfig, devices } from '@playwright/test';

/**
 * Read environment variables from file.
 * https://github.com/motdotla/dotenv
 */
// import dotenv from 'dotenv';

/**
 * See https://playwright.dev/docs/test-configuration.
 */
export default defineConfig({
  testDir: './tests',
  /* Run tests in files in parallel */
  fullyParallel: true,
  /* Fail the build on CI if you accidentally left test.only in the source code. */
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  /* Reporter to use. See https://playwright.dev/docs/test-reporters */
  reporter: 'html',
  /* Shared settings for all the tests below. See https://playwright.dev/docs/api/class-testoptions. */
  use: {
    /* Base URL to use in actions like \`await page.goto('/')\`. */
    // baseURL: 'http://localhost:3000',
    trace: 'on-first-retry',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
});
`;

/** Evaluates a patched config's `reporter` value (with process.env set). */
function reporterOf(source, env = {}) {
  const body = source
    .replace(/^import .*$/gm, "")
    .replace(/export default defineConfig\(/, "return (")
    .replace(/module\.exports\s*=\s*/, "return ")
    .replace(/export default /, "return ")
    .replace(/\);\s*$/, ");");
  // eslint-disable-next-line no-new-func
  const config = new Function("defineConfig", "devices", "process", body)((c) => c, { "Desktop Chrome": {} }, { env });
  return config.reporter;
}

describe("parseArgs", () => {
  it("reads flags, = values and the command", () => {
    const options = parseArgs(["init", "--url=https://x.example", "--project", "SHOP", "--no-open", "--skip-install"]);
    assert.equal(options.command, "init");
    assert.equal(options.url, "https://x.example");
    assert.equal(options.project, "SHOP");
    assert.equal(options.open, false);
    assert.equal(options.install, false);
  });
  it("--yes needs url, project and token", () => {
    assert.throws(() => parseArgs(["init", "--yes", "--url", URL_]), /--yes needs/);
    assert.ok(parseArgs(["init", "-y", "--url", URL_, "--project", "S", "--token", TOKEN]).yes);
  });
  it("refuses an unknown flag and a token that isn't a project API token", () => {
    assert.throws(() => parseArgs(["init", "--nope"]), /Unknown option/);
    assert.throws(() => parseArgs(["init", "--token", "abc"]), /tnxp_/);
  });
});

describe("helpers", () => {
  it("maskToken never shows the whole token", () => {
    const masked = maskToken(TOKEN);
    assert.ok(masked.startsWith("tnxp_"));
    assert.ok(masked.length < 12);
    assert.ok(!TOKEN.startsWith(masked.replace("…", "")) || masked.replace("…", "").length < TOKEN.length / 3);
  });
  it("normalizeUrl strips slashes and refuses non-http", () => {
    assert.equal(normalizeUrl("https://x.example/"), "https://x.example");
    assert.throws(() => normalizeUrl("ftp://x"), /http/);
    assert.throws(() => normalizeUrl("nope"), /Not a URL/);
  });
  it("installCommand uses the package manager, through a shell on Windows", () => {
    assert.deepEqual(installCommand("npm", "linux"), {
      command: "npm",
      args: ["install", "--save-dev", PACKAGE],
      shell: false,
      display: `npm install --save-dev ${PACKAGE}`,
    });
    assert.equal(installCommand("pnpm", "win32").shell, true);
    assert.deepEqual(installCommand("yarn", "darwin").args, ["add", "--dev", PACKAGE]);
  });
});

describe("Windows paths", () => {
  it("findConfig and detectPackageManager join with backslashes (path.win32)", () => {
    const seen = [];
    const files = new Set(["C:\\work\\app\\playwright.config.mjs", "C:\\work\\app\\pnpm-lock.yaml"]);
    const exists = (file) => {
      seen.push(file);
      return files.has(file);
    };
    assert.equal(findConfig("C:\\work\\app", exists, path.win32), "C:\\work\\app\\playwright.config.mjs");
    assert.equal(detectPackageManager("C:\\work\\app", exists, path.win32), "pnpm");
    assert.ok(seen.every((file) => !file.includes("/")), seen.join(" "));
  });
  it("keeps CRLF line endings in .env and .gitignore", () => {
    const env = setEnvValue("FOO=1\r\nTESTNEXA_URL=old\r\n", "TESTNEXA_URL", URL_);
    assert.equal(env, `FOO=1\r\nTESTNEXA_URL=${URL_}\r\n`);
    assert.equal(ensureGitignore("node_modules/\r\n"), "node_modules/\r\n# TestNexa token (npx @testnexa/playwright-reporter init)\r\n.env\r\n");
  });
});

describe(".env and .gitignore", () => {
  it("setEnvValue replaces or appends; envValue reads quoted values", () => {
    assert.equal(setEnvValue("", "A", "1"), "A=1\n");
    assert.equal(setEnvValue("A=1\nB=2\n", "A", "3"), "A=3\nB=2\n");
    assert.equal(setEnvValue("B=2", "A", "1"), "B=2\nA=1\n");
    assert.equal(envValue('export A="x y"\n', "A"), "x y");
    assert.equal(envValue("B=1\n", "A"), "");
  });
  it("ensureGitignore adds .env once", () => {
    const once = ensureGitignore("node_modules/");
    assert.match(once, /\n\.env\n$/);
    assert.equal(ensureGitignore(once), once);
    assert.equal(ensureGitignore("/.env\n"), "/.env\n");
  });
});

describe("patchConfig", () => {
  it("adds the reporter to a fresh `npm init playwright` config, keeping html", () => {
    const { status, source } = patchConfig(FRESH_CONFIG, "SHOP");
    assert.equal(status, "patched");
    const reporter = reporterOf(source);
    assert.deepEqual(reporter[0], ["html"]);
    assert.equal(reporter[1][0], PACKAGE);
    assert.deepEqual(reporter[1][1], { project: "SHOP", cycleName: "Local runs", build: "", discover: "create-draft" });
    // CI env: cycle per run, build = commit.
    const ci = reporterOf(source, { GITHUB_RUN_ID: "42", GITHUB_SHA: "abc" })[1][1];
    assert.equal(ci.cycleName, "CI 42");
    assert.equal(ci.build, "abc");
    // The rest of the file is unchanged.
    assert.ok(source.includes("trace: 'on-first-retry'"));
    assert.ok(source.includes("// baseURL: 'http://localhost:3000',"));
  });
  it("is idempotent: a second run changes nothing", () => {
    const once = patchConfig(FRESH_CONFIG, "SHOP").source;
    const twice = patchConfig(once, "SHOP");
    assert.equal(twice.status, "present");
    assert.equal(twice.source, once);
    assert.equal(once.split(PACKAGE).length - 1, 1);
  });
  it("appends to a reporter array (with or without trailing comma)", () => {
    for (const list of ["[['list'], ['html']]", "[\n    ['list'],\n  ]", "[]"]) {
      const source = `export default defineConfig({\n  reporter: ${list},\n});\n`;
      const patched = patchConfig(source, "SHOP");
      assert.equal(patched.status, "patched", list);
      const reporter = reporterOf(patched.source);
      assert.equal(reporter[reporter.length - 1][0], PACKAGE, list);
    }
  });
  it("adds a reporter key when there is none (defineConfig, module.exports)", () => {
    const esm = patchConfig("export default defineConfig({\n  testDir: 'e2e',\n});\n", "SHOP");
    assert.equal(esm.status, "patched");
    assert.deepEqual(reporterOf(esm.source)[0], ["list"]);
    const cjs = patchConfig("module.exports = {\n  testDir: 'e2e',\n};\n", "SHOP");
    assert.equal(cjs.status, "patched");
    assert.equal(reporterOf(cjs.source)[1][0], PACKAGE);
  });
  it("leaves a computed or repeated reporter to a person", () => {
    const computed = "export default defineConfig({\n  reporter: process.env.CI ? 'github' : 'list',\n});\n";
    assert.equal(patchConfig(computed, "S").status, "manual");
    assert.equal(patchConfig(computed, "S").source, computed);
    const twice = "export default defineConfig({\n  reporter: 'list',\n  projects: [{ reporter: 'x' }],\n});\n";
    assert.equal(patchConfig(twice, "S").status, "manual");
    assert.equal(patchConfig("const x = 1;\n", "S").status, "manual");
  });
  it("ignores a commented-out reporter", () => {
    const source = "export default defineConfig({\n  // reporter: 'dot',\n  reporter: 'list',\n});\n";
    const patched = patchConfig(source, "S");
    assert.equal(patched.status, "patched");
    assert.equal(reporterOf(patched.source).length, 2);
  });
  it("quotes the project key safely", () => {
    const patched = patchConfig("export default defineConfig({});\n", "A'B");
    assert.equal(reporterOf(patched.source)[1][1].project, "A'B");
  });
});

// --- device-code login ----------------------------------------------------------

function server(script) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const [status, data] = script(url, body, calls);
    return { status, json: async () => data };
  };
  return { fetchImpl, calls };
}

const STARTED = {
  device_code: "tnxd_device",
  user_code: "BCDF-GHJK",
  verification_path: "/cli-login?code=BCDF-GHJK",
  expires_in: 600,
  interval: 5,
};
const APPROVED = { token: TOKEN, token_name: "playwright-init box 2026-12-08", project: { id: "p1", key: "SHOP", name: "Shop" } };

function clock() {
  let now = 0;
  return { now: () => now, sleep: async (ms) => void (now += ms) };
}

describe("deviceLogin", () => {
  it("prints the link + code, opens the browser, polls until approved", async () => {
    let polls = 0;
    const { fetchImpl, calls } = server((url) => {
      if (url.endsWith("/start")) return [201, STARTED];
      polls += 1;
      return polls < 3 ? [400, { error: "authorization_pending" }] : [200, APPROVED];
    });
    const lines = [];
    const opened = [];
    const time = clock();
    const result = await deviceLogin({ url: URL_, clientName: "box", fetchImpl, log: (l) => lines.push(l), openBrowser: (u) => opened.push(u), ...time });
    assert.equal(result.token, TOKEN);
    assert.equal(result.project.key, "SHOP");
    assert.deepEqual(opened, [`${URL_}/cli-login?code=BCDF-GHJK`]);
    assert.equal(calls[0].url, `${URL_}/api/v1/cli-login/start`);
    assert.equal(calls[0].body.client_name, "box");
    assert.ok(calls.slice(1).every((call) => call.body.device_code === "tnxd_device"));
    assert.equal(time.now(), 15_000); // 3 polls, 5 s apart
    assert.ok(lines.join("\n").includes("BCDF-GHJK"));
    assert.ok(!lines.join("\n").includes(TOKEN));
  });
  it("slows down when told to", async () => {
    let polls = 0;
    const { fetchImpl } = server((url) => {
      if (url.endsWith("/start")) return [201, STARTED];
      polls += 1;
      return polls === 1 ? [400, { error: "slow_down" }] : [200, APPROVED];
    });
    const time = clock();
    await deviceLogin({ url: URL_, fetchImpl, log: () => {}, ...time });
    assert.equal(time.now(), 5_000 + 10_000);
  });
  it("stops cleanly when denied", async () => {
    const { fetchImpl } = server((url) => (url.endsWith("/start") ? [201, STARTED] : [400, { error: "access_denied" }]));
    await assert.rejects(deviceLogin({ url: URL_, fetchImpl, log: () => {}, ...clock() }), /Denied in the browser/);
  });
  it("stops when the code expired or was used", async () => {
    const { fetchImpl } = server((url) => (url.endsWith("/start") ? [201, STARTED] : [400, { error: "expired_token" }]));
    await assert.rejects(deviceLogin({ url: URL_, fetchImpl, log: () => {}, ...clock() }), /expired/);
  });
  it("gives up after expires_in even if the server keeps saying pending", async () => {
    const { fetchImpl, calls } = server((url) =>
      url.endsWith("/start") ? [201, { ...STARTED, expires_in: 20 }] : [400, { error: "authorization_pending" }],
    );
    await assert.rejects(deviceLogin({ url: URL_, fetchImpl, log: () => {}, ...clock() }), /expired/);
    assert.equal(calls.length, 1 + 4);
  });
  it("explains a server without CLI login", async () => {
    const { fetchImpl } = server(() => [404, {}]);
    await assert.rejects(deviceLogin({ url: URL_, fetchImpl, log: () => {}, ...clock() }), /no CLI login/);
  });
});

// --- the whole command ---------------------------------------------------------------

async function project({ config = FRESH_CONFIG, env, gitignore = "node_modules/\n", pkg = { name: "app", devDependencies: { "@playwright/test": "^1.50.0" } } } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "tnx-init-"));
  if (config !== null) await writeFile(path.join(dir, "playwright.config.ts"), config);
  if (env !== undefined) await writeFile(path.join(dir, ".env"), env);
  if (gitignore !== null) await writeFile(path.join(dir, ".gitignore"), gitignore);
  if (pkg !== null) await writeFile(path.join(dir, "package.json"), JSON.stringify(pkg));
  return dir;
}

function io({ answers = [], approved = APPROVED } = {}) {
  const lines = [];
  const errors = [];
  const questions = [];
  const installs = [];
  const { fetchImpl, calls } = server((url) => (url.endsWith("/start") ? [201, STARTED] : [200, approved]));
  return {
    lines,
    errors,
    questions,
    installs,
    calls,
    io: {
      log: (line) => lines.push(String(line)),
      error: (line) => errors.push(String(line)),
      prompt: async (question, fallback) => {
        questions.push(question);
        return answers.length ? answers.shift() : fallback;
      },
      fetchImpl,
      openBrowser: () => {},
      run: async (command) => {
        installs.push(command.display);
        return 0;
      },
      ...clock(),
    },
  };
}

describe("init", () => {
  it("fresh project: login, .env, .gitignore, config, install, next steps - token never printed", async () => {
    const dir = await project();
    const run = io();
    const code = await main(["init", "--url", `${URL_}/`, "--cwd", dir], run.io);
    assert.equal(code, 0, run.errors.join("\n"));
    const env = await readFile(path.join(dir, ".env"), "utf8");
    assert.equal(env, `TESTNEXA_URL=${URL_}\nTESTNEXA_TOKEN=${TOKEN}\n`);
    assert.match(await readFile(path.join(dir, ".gitignore"), "utf8"), /^\.env$/m);
    const config = await readFile(path.join(dir, "playwright.config.ts"), "utf8");
    assert.equal(reporterOf(config)[1][1].project, "SHOP");
    assert.deepEqual(run.installs, [`npm install --save-dev ${PACKAGE}`]);
    const out = run.lines.join("\n");
    assert.ok(!out.includes(TOKEN), "token printed");
    assert.ok(out.includes("gh secret set TESTNEXA_TOKEN"));
    assert.ok(out.includes("npx playwright test"));
    assert.ok(out.includes("secrets.TESTNEXA_TOKEN"));
    assert.deepEqual(run.questions, []);

    // The reporter reads url + token from .env.
    assert.deepEqual(credentialsOf({}, {}, dir), { url: URL_, token: TOKEN });
  });

  it("re-running is idempotent and asks before replacing the token", async () => {
    const dir = await project();
    await main(["init", "--url", URL_, "--cwd", dir], io().io);
    const before = {
      env: await readFile(path.join(dir, ".env"), "utf8"),
      config: await readFile(path.join(dir, "playwright.config.ts"), "utf8"),
      gitignore: await readFile(path.join(dir, ".gitignore"), "utf8"),
    };
    // Second run: answer "no" (the default) to replacing the token.
    const again = io();
    assert.equal(await main(["init", "--url", URL_, "--cwd", dir], again.io), 0);
    assert.equal(again.questions.length, 1);
    assert.match(again.questions[0], /already has TESTNEXA_TOKEN \(tnxp_/);
    assert.ok(!again.questions[0].includes(TOKEN));
    assert.equal(again.calls.length, 0, "no new login");
    assert.equal(await readFile(path.join(dir, ".env"), "utf8"), before.env);
    assert.equal(await readFile(path.join(dir, "playwright.config.ts"), "utf8"), before.config);
    assert.equal(await readFile(path.join(dir, ".gitignore"), "utf8"), before.gitignore);

    // Third run: "y" -> a new login, the token in .env replaced, still one reporter entry.
    const NEW = "tnxp_NEWnewNEWnewNEWnewNEWnewNEWnewNEWnew9999";
    const replace = io({ answers: ["y"], approved: { ...APPROVED, token: NEW } });
    assert.equal(await main(["init", "--url", URL_, "--cwd", dir], replace.io), 0);
    assert.equal(envValue(await readFile(path.join(dir, ".env"), "utf8"), "TESTNEXA_TOKEN"), NEW);
    const config = await readFile(path.join(dir, "playwright.config.ts"), "utf8");
    assert.equal(config.split(PACKAGE).length - 1, 1);
    assert.ok(!replace.lines.join("\n").includes(NEW));
  });

  it("keeps other .env values and asks before changing the URL", async () => {
    const dir = await project({ env: "API_KEY=keep\nTESTNEXA_URL=https://old.example\n" });
    const run = io({ answers: ["n"] });
    assert.equal(await main(["init", "--url", URL_, "--cwd", dir], run.io), 0);
    const env = await readFile(path.join(dir, ".env"), "utf8");
    assert.equal(envValue(env, "API_KEY"), "keep");
    assert.equal(envValue(env, "TESTNEXA_URL"), "https://old.example");
    assert.equal(envValue(env, "TESTNEXA_TOKEN"), TOKEN);
  });

  it("--yes: scripted, no login, no questions", async () => {
    const dir = await project({ env: "TESTNEXA_TOKEN=tnxp_oldoldoldoldoldoldold\n" });
    const run = io();
    const code = await main(["init", "--yes", "--url", URL_, "--project", "QA", "--token", TOKEN, "--cwd", dir], run.io);
    assert.equal(code, 0, run.errors.join("\n"));
    assert.deepEqual(run.questions, []);
    assert.equal(run.calls.length, 0);
    assert.equal(envValue(await readFile(path.join(dir, ".env"), "utf8"), "TESTNEXA_TOKEN"), TOKEN);
    assert.equal(reporterOf(await readFile(path.join(dir, "playwright.config.ts"), "utf8"))[1][1].project, "QA");
    assert.ok(!run.lines.join("\n").includes(TOKEN));
  });

  it("prints the snippet when the config can't be patched, and skips an installed package", async () => {
    const config = "export default defineConfig({\n  reporter: process.env.CI ? 'github' : 'list',\n});\n";
    const dir = await project({ config, pkg: { devDependencies: { [PACKAGE]: "^0.6.0" } } });
    const run = io();
    assert.equal(await main(["init", "--url", URL_, "--cwd", dir], run.io), 0);
    assert.equal(await readFile(path.join(dir, "playwright.config.ts"), "utf8"), config);
    const out = run.lines.join("\n");
    assert.ok(out.includes("Couldn't change playwright.config.ts safely"));
    assert.ok(out.includes(`['${PACKAGE}', {`));
    assert.ok(out.includes("already installed"));
    assert.deepEqual(run.installs, []);
  });

  it("denied in the browser: exit 1, nothing written", async () => {
    const dir = await project();
    const run = io();
    const { fetchImpl } = server((url) => (url.endsWith("/start") ? [201, STARTED] : [400, { error: "access_denied" }]));
    run.io.fetchImpl = fetchImpl;
    assert.equal(await main(["init", "--url", URL_, "--cwd", dir], run.io), 1);
    assert.match(run.errors.join("\n"), /Denied in the browser/);
    await assert.rejects(readFile(path.join(dir, ".env"), "utf8"));
    assert.equal(await readFile(path.join(dir, "playwright.config.ts"), "utf8"), FRESH_CONFIG);
  });

  it("help and bad usage", async () => {
    const run = io();
    assert.equal(await main(["--help"], run.io), 0);
    assert.match(run.lines.join("\n"), /Usage: npx @testnexa\/playwright-reporter init/);
    assert.equal(await main(["deploy"], run.io), 2);
  });
});

describe("reporter credentials", () => {
  it("options first, then the environment, then .env", async () => {
    const dir = await project({ env: `TESTNEXA_URL=${URL_}\nTESTNEXA_TOKEN="${TOKEN}"\n` });
    assert.deepEqual(credentialsOf({ url: "https://o", token: "tnxp_o" }, { TESTNEXA_URL: "https://e" }, dir), {
      url: "https://o",
      token: "tnxp_o",
    });
    assert.deepEqual(credentialsOf({}, { TESTNEXA_URL: "https://e" }, dir), { url: "https://e", token: TOKEN });
    assert.deepEqual(credentialsOf({ url: undefined }, {}, dir), { url: URL_, token: TOKEN });
    assert.deepEqual(credentialsOf({}, {}, path.join(dir, "missing")), { url: "", token: "" });
  });
  it("parseDotEnv handles comments, export and quotes", () => {
    assert.deepEqual(parseDotEnv("# c\nexport A=1\r\nB='two words'\nC=x # note\n\nbad line\n"), { A: "1", B: "two words", C: "x" });
  });
  it("the reporter picks them up", () => {
    const reporter = new TestNexaReporter({ url: undefined, token: TOKEN, logger: () => {} });
    assert.equal(reporter.options.token, TOKEN);
  });
});
