// `npx @testnexa/playwright-reporter init` (TCO-31): connects a Playwright
// project to TestNexa in one command.
// 1. TestNexa URL (`--url` or asked).
// 2. Device-code login (RFC 8628): prints a code + link and opens the browser;
//    a Test Manager approves in TestNexa (`/cli-login`) and picks the test
//    project; the CLI polls and receives a new project API token.
// 3. Writes TESTNEXA_URL / TESTNEXA_TOKEN to `.env` (asks before replacing a
//    value) and makes sure `.gitignore` lists `.env`.
// 4. Adds the reporter to `playwright.config.{ts,js,mjs,cjs}` - or prints the
//    snippet when it can't patch safely.
// 5. Installs the package with the project's package manager.
// 6. Prints the next steps (first run, CI secret, workflow step).
// The token is never printed in full. No runtime dependencies.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { createInterface } from "node:readline/promises";

export const PACKAGE = "@testnexa/playwright-reporter";
export const CONFIG_NAMES = ["playwright.config.ts", "playwright.config.js", "playwright.config.mjs", "playwright.config.cjs", "playwright.config.mts", "playwright.config.cts"];
const PREFIX = "[testnexa]";

export class InitError extends Error {}

// --- arguments ---------------------------------------------------------------

export const USAGE = `Usage: npx ${PACKAGE} init [options]

Connects this Playwright project to TestNexa: signs in through the browser,
writes TESTNEXA_URL / TESTNEXA_TOKEN to .env, adds the reporter to
playwright.config and installs it.

Options:
  --url <url>        TestNexa URL, for example https://testnexa.example
  --project <key>    Test project key (with --token; otherwise picked in the browser)
  --token <tnxp_...> Use this project API token instead of signing in
  --yes, -y          Don't ask: replace existing values, needs --url, --project and --token
  --no-open          Don't open the browser, only print the link
  --skip-install     Don't install ${PACKAGE}
  --cwd <dir>        Project directory (default: the current one)
  --help, -h         This help

Runner (run tests from TestNexa's Run button on this machine):
  npx ${PACKAGE} runner --help`;

export function parseArgs(argv) {
  const options = { command: "", yes: false, open: true, install: true, help: false };
  const args = [...argv];
  const value = (name) => {
    const next = args.shift();
    if (next === undefined || next.startsWith("--")) throw new InitError(`${name} needs a value.`);
    return next;
  };
  while (args.length) {
    const arg = args.shift();
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const take = (name) => (inline !== undefined ? inline : value(name));
    if (flag === "--url") options.url = take("--url");
    else if (flag === "--project") options.project = take("--project");
    else if (flag === "--token") options.token = take("--token");
    else if (flag === "--cwd") options.cwd = take("--cwd");
    else if (flag === "--yes" || flag === "-y") options.yes = true;
    else if (flag === "--no-open") options.open = false;
    else if (flag === "--skip-install") options.install = false;
    else if (flag === "--help" || flag === "-h") options.help = true;
    else if (!flag.startsWith("-") && !options.command) options.command = flag;
    else throw new InitError(`Unknown option: ${flag}`);
  }
  if (options.yes && !(options.url && options.project && options.token)) {
    throw new InitError("--yes needs --url, --project and --token.");
  }
  if (options.token && !options.token.startsWith("tnxp_")) {
    throw new InitError("--token must be a project API token (tnxp_...).");
  }
  return options;
}

// --- small helpers -----------------------------------------------------------

/** `tnxp_AbCdEfGh…` - enough to tell tokens apart, never the whole token. */
export function maskToken(token) {
  const text = String(token ?? "");
  if (!text) return "";
  return `${text.slice(0, Math.min(9, Math.floor(text.length / 3)))}…`;
}

/** `https://x.example/` -> `https://x.example`; an http(s) URL or an error. */
export function normalizeUrl(text) {
  const raw = String(text ?? "").trim().replace(/\/+$/, "");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new InitError(`Not a URL: ${raw || "(empty)"}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new InitError(`Use an http(s) URL: ${raw}`);
  return raw;
}

/** The Playwright config file in `dir` (`pathImpl`: node:path, or path.win32 in tests). */
export function findConfig(dir, exists = existsSync, pathImpl = nodePath) {
  for (const name of CONFIG_NAMES) {
    const file = pathImpl.join(dir, name);
    if (exists(file)) return file;
  }
  return "";
}

/** The package manager from the lockfile in `dir`: pnpm, yarn, bun, else npm. */
export function detectPackageManager(dir, exists = existsSync, pathImpl = nodePath) {
  if (exists(pathImpl.join(dir, "pnpm-lock.yaml"))) return "pnpm";
  if (exists(pathImpl.join(dir, "yarn.lock"))) return "yarn";
  if (exists(pathImpl.join(dir, "bun.lockb")) || exists(pathImpl.join(dir, "bun.lock"))) return "bun";
  return "npm";
}

/** How to install the package as a dev dependency. On Windows the package
 * managers are `.cmd` shims, which Node only runs through a shell. */
export function installCommand(manager, platform = process.platform) {
  const args = {
    npm: ["install", "--save-dev", PACKAGE],
    pnpm: ["add", "--save-dev", PACKAGE],
    yarn: ["add", "--dev", PACKAGE],
    bun: ["add", "--dev", PACKAGE],
  }[manager] ?? ["install", "--save-dev", PACKAGE];
  return { command: manager, args, shell: platform === "win32", display: `${manager} ${args.join(" ")}` };
}

/** Whether `package.json` (text) already lists the package. */
export function hasPackage(packageJson) {
  try {
    const data = JSON.parse(packageJson);
    return Boolean(data.devDependencies?.[PACKAGE] || data.dependencies?.[PACKAGE]);
  } catch {
    return false;
  }
}

// --- .env / .gitignore ---------------------------------------------------------

const ENV_LINE = (key) => new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=\\s*(.*)$`);

/** The value of `key` in a `.env` text, or "" (quotes removed). */
export function envValue(text, key) {
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const match = ENV_LINE(key).exec(line);
    if (match) {
      let value = match[1].trim();
      if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
      return value;
    }
  }
  return "";
}

/** `text` with `key=value` set: the existing line replaced, else appended.
 * Keeps the file's line endings (CRLF on Windows). */
export function setEnvValue(text, key, value) {
  const source = String(text ?? "");
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.length ? source.split(/\r?\n/) : [];
  const index = lines.findIndex((line) => ENV_LINE(key).test(line));
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (index >= 0) lines[index] = `${key}=${value}`;
  else lines.push(`${key}=${value}`);
  return `${lines.join(eol)}${eol}`;
}

/** `.gitignore` text that ignores `.env` (unchanged when it already does). */
export function ensureGitignore(text) {
  const source = String(text ?? "");
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const ignored = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) => line === ".env" || line === "/.env" || line === ".env*" || line === "*.env");
  if (ignored) return source;
  const sep = source && !source.endsWith("\n") ? eol : "";
  return `${source}${sep}# TestNexa token (npx ${PACKAGE} init)${eol}.env${eol}`;
}

// --- playwright.config -----------------------------------------------------------

/** The reporter entry `init` adds (`indent`: of the entry's own line). */
export function reporterEntry(project, indent = "    ") {
  const inner = `${indent}  `;
  return [
    `['${PACKAGE}', {`,
    `${inner}// url / token: TESTNEXA_URL / TESTNEXA_TOKEN from the environment, else from .env (TestNexa init).`,
    `${inner}project: '${String(project).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}',`,
    `${inner}cycleName: process.env.GITHUB_RUN_ID ? \`CI \${process.env.GITHUB_RUN_ID}\` : 'Local runs',`,
    `${inner}build: process.env.GITHUB_SHA ?? '',`,
    `${inner}discover: 'create-draft',`,
    `${indent}}]`,
  ].join("\n");
}

/** What to paste when the config can't be patched. */
export function reporterSnippet(project) {
  return `  reporter: [\n    ['list'],\n    ${reporterEntry(project, "    ")},\n  ],`;
}

/** Index of the bracket closing the one at `open` (skips strings and comments), or -1. */
function closingBracket(source, open) {
  const pairs = { "[": "]", "{": "}", "(": ")" };
  const stack = [];
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      for (i++; i < source.length && source[i] !== ch; i++) if (source[i] === "\\") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) return -1;
      i = end + 1;
      continue;
    }
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (ch === "]" || ch === "}" || ch === ")") {
      if (stack.pop() !== ch) return -1;
      if (!stack.length) return i;
    }
  }
  return -1;
}

/**
 * Adds the reporter to a Playwright config's source. Returns `{ status,
 * source }`: `present` (already there - unchanged), `patched`, or `manual`
 * (a shape it doesn't know - unchanged; print `reporterSnippet`). Known
 * shapes: `reporter: 'html'` (a string), `reporter: [ ... ]` (an array), or
 * no `reporter` in `defineConfig({ ... })` / `export default { ... }` /
 * `module.exports = { ... }`.
 */
export function patchConfig(source, project) {
  const text = String(source ?? "");
  if (text.includes(PACKAGE)) return { status: "present", source: text };
  // Comments aside, a `reporter:` key - more than one (or a computed one) is left to a person.
  const code = text.replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length)).replace(/(^|[^:])\/\/.*$/gm, (m, p) => p + " ".repeat(m.length - p.length));
  const keys = [...code.matchAll(/(^|[\s{,])reporter\s*:/g)];
  if (keys.length > 1) return { status: "manual", source: text };
  if (keys.length === 1) {
    const at = keys[0].index + keys[0][1].length;
    const lineStart = text.lastIndexOf("\n", at) + 1;
    const indent = /^\s*/.exec(text.slice(lineStart))[0];
    const after = at + /^reporter\s*:\s*/.exec(code.slice(at))[0].length;
    const rest = code.slice(after);
    const string = /^(['"])([^'"\n]*)\1/.exec(rest);
    if (string) {
      const entry = reporterEntry(project, `${indent}  `);
      const replacement = `[\n${indent}  [${string[0]}],\n${indent}  ${entry},\n${indent}]`;
      return { status: "patched", source: text.slice(0, after) + replacement + text.slice(after + string[0].length) };
    }
    if (rest.startsWith("[")) {
      const close = closingBracket(text, after);
      if (close < 0) return { status: "manual", source: text };
      const body = text.slice(after + 1, close);
      const trimmed = body.replace(/\s+$/, "");
      const entry = reporterEntry(project, `${indent}  `);
      if (!trimmed.trim()) {
        return { status: "patched", source: `${text.slice(0, after)}[\n${indent}  ${entry},\n${indent}]${text.slice(close + 1)}` };
      }
      const comma = trimmed.endsWith(",") ? "" : ",";
      const insert = `${trimmed}${comma}\n${indent}  ${entry},\n${indent}`;
      return { status: "patched", source: text.slice(0, after + 1) + insert + text.slice(close) };
    }
    return { status: "manual", source: text };
  }
  const opener = /(defineConfig\(\s*\{|export\s+default\s+\{|module\.exports\s*=\s*\{)/.exec(code);
  if (!opener) return { status: "manual", source: text };
  const brace = opener.index + opener[0].length; // just after `{`
  const nextLine = /\n([ \t]*)\S/.exec(text.slice(brace));
  const indent = nextLine ? nextLine[1] : "  ";
  const entry = reporterEntry(project, `${indent}  `);
  const block = `\n${indent}reporter: [\n${indent}  ['list'],\n${indent}  ${entry},\n${indent}],`;
  return { status: "patched", source: text.slice(0, brace) + block + text.slice(brace) };
}

// --- device-code login -----------------------------------------------------------

const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function postJson(fetchImpl, url, body) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new InitError(`TestNexa unreachable at ${url}: ${error?.cause?.message ?? error?.message ?? error}`);
  }
  let data = {};
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  return { status: response.status, data };
}

/** Runs the device-code login; resolves `{ token, project: {id, key, name}, tokenName, runner }`.
 * `purpose: "runner"` (TCO-54) registers a runner named `clientName` instead: a Tester or above
 * approves, and `runner` is `{id, name}`. `again`: the command to name when the code expired. */
export async function deviceLogin({ url, clientName = os.hostname(), purpose = "", hostLabel = "", again = "init", fetchImpl = fetch, sleep = sleepFor, openBrowser = () => {}, log = console.log, now = Date.now }) {
  const api = `${url}/api/v1/cli-login`;
  const body = purpose ? { client_name: clientName, purpose, host_label: hostLabel } : { client_name: clientName };
  const started = await postJson(fetchImpl, `${api}/start`, body);
  if (started.status === 404) throw new InitError(`${url} has no CLI login - is it a TestNexa server, and up to date?`);
  if (started.status !== 201 || !started.data.device_code) {
    throw new InitError(`TestNexa answered ${started.status} when starting the login: ${started.data.message ?? ""}`.trim());
  }
  const { device_code: deviceCode, user_code: userCode, verification_path: path } = started.data;
  const link = `${url}${path}`;
  let interval = Number(started.data.interval || 5) * 1000;
  const deadline = now() + Number(started.data.expires_in || 600) * 1000;
  log(`${PREFIX} Open ${link}`);
  log(`${PREFIX} and check the code: ${userCode}`);
  log(`${PREFIX} Then pick the test project and approve${purpose === "runner" ? " the runner" : ""}. Waiting… (Ctrl+C to stop)`);
  try {
    await openBrowser(link);
  } catch {
    // no browser here: the printed link is enough
  }
  while (now() < deadline) {
    await sleep(interval);
    const polled = await postJson(fetchImpl, `${api}/token`, { device_code: deviceCode });
    if (polled.status === 200 && polled.data.token) {
      return { token: polled.data.token, project: polled.data.project, tokenName: polled.data.token_name, runner: polled.data.runner };
    }
    const error = polled.data.error;
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      interval += 5000;
      continue;
    }
    if (error === "access_denied") throw new InitError("Denied in the browser - nothing was changed.");
    if (error === "expired_token") throw new InitError(`The code expired (10 minutes) or was already used. Run ${again} again.`);
    throw new InitError(`TestNexa answered ${polled.status}: ${polled.data.error_description ?? polled.data.message ?? "unexpected answer"}`);
  }
  throw new InitError(`The code expired (10 minutes). Run ${again} again.`);
}

/** Opens `url` in the default browser (best effort). */
export function openInBrowser(url, platform = process.platform, spawnImpl = spawn) {
  const [command, args] =
    platform === "darwin" ? ["open", [url]] : platform === "win32" ? ["cmd", ["/c", "start", '""', `"${url}"`]] : ["xdg-open", [url]];
  return new Promise((resolve) => {
    try {
      const child = spawnImpl(command, args, { stdio: "ignore", detached: true, windowsVerbatimArguments: platform === "win32" });
      child.on("error", () => resolve(false));
      child.unref?.();
      resolve(true);
    } catch {
      resolve(false);
    }
  });
}

// --- next steps -------------------------------------------------------------------

export function nextSteps({ url, configPatched }) {
  return [
    "",
    `${PREFIX} Done. Next:`,
    `  1. Run your tests: npx playwright test`,
    `     Results land in TestNexa; tests with no test case become Draft test cases (Automated tests inbox).`,
    `  2. CI: store the token and URL (GitHub Actions):`,
    `       gh secret set TESTNEXA_TOKEN      (paste the TESTNEXA_TOKEN value from .env when asked)`,
    `       gh variable set TESTNEXA_URL --body ${url}`,
    `  3. In the workflow, pass them to the test step:`,
    `       - run: npx playwright test`,
    `         env:`,
    `           TESTNEXA_URL: \${{ vars.TESTNEXA_URL }}`,
    `           TESTNEXA_TOKEN: \${{ secrets.TESTNEXA_TOKEN }}`,
    ...(configPatched ? [] : [`  !  Add the reporter to playwright.config yourself (snippet above).`]),
  ].join("\n");
}

// --- the command --------------------------------------------------------------------

function defaultPrompt() {
  return async (question, fallback = "") => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = (await rl.question(question)).trim();
      return answer || fallback;
    } finally {
      rl.close();
    }
  };
}

const yes = (answer) => /^y(es)?$/i.test(String(answer).trim());

function readText(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Runs `init`. `io` (tests): `prompt`, `log`, `fetchImpl`, `sleep`, `openBrowser`, `run` (installs). */
export async function runInit(options, io = {}) {
  const log = io.log ?? console.log;
  const prompt = io.prompt ?? defaultPrompt();
  const pathImpl = io.path ?? nodePath;
  const cwd = pathImpl.resolve(options.cwd ?? process.cwd());
  const envFile = pathImpl.join(cwd, ".env");
  const ask = async (question, fallback) => (options.yes ? fallback : prompt(question, fallback));

  // 1. URL
  let envText = readText(envFile) ?? "";
  const savedUrl = envValue(envText, "TESTNEXA_URL");
  const url = normalizeUrl(options.url || (await ask(`TestNexa URL${savedUrl ? ` [${savedUrl}]` : ""}: `, savedUrl)));

  // 2. token: --token, the one in .env (kept unless replaced), or a device-code login.
  const savedToken = envValue(envText, "TESTNEXA_TOKEN");
  let token = options.token ?? "";
  let projectKey = options.project ?? "";
  if (!token && savedToken) {
    const replace = await ask(`.env already has TESTNEXA_TOKEN (${maskToken(savedToken)}). Replace it with a new token? [y/N] `, "n");
    if (!yes(replace)) {
      token = savedToken;
      log(`${PREFIX} Keeping the token in .env.`);
    }
  } else if (token && savedToken && token !== savedToken && !options.yes) {
    const replace = await prompt(`.env already has TESTNEXA_TOKEN (${maskToken(savedToken)}). Replace it with ${maskToken(token)}? [y/N] `, "n");
    if (!yes(replace)) token = savedToken;
  }
  if (!token) {
    const login = await deviceLogin({
      url,
      fetchImpl: io.fetchImpl ?? fetch,
      sleep: io.sleep,
      log,
      openBrowser: options.open === false ? () => {} : (io.openBrowser ?? openInBrowser),
      now: io.now,
    });
    token = login.token;
    projectKey = projectKey || login.project?.key || "";
    log(`${PREFIX} Approved: project ${login.project?.key ?? ""} ${login.project?.name ?? ""}, token "${login.tokenName}" (${maskToken(token)}).`);
  }

  // 3. .env + .gitignore
  if (savedUrl && savedUrl !== url && !options.yes) {
    const replace = await prompt(`.env has TESTNEXA_URL=${savedUrl}. Replace it with ${url}? [Y/n] `, "y");
    if (yes(replace)) envText = setEnvValue(envText, "TESTNEXA_URL", url);
  } else if (savedUrl !== url) envText = setEnvValue(envText, "TESTNEXA_URL", url);
  if (savedToken !== token) envText = setEnvValue(envText, "TESTNEXA_TOKEN", token);
  writeFileSync(envFile, envText);
  log(`${PREFIX} Wrote TESTNEXA_URL and TESTNEXA_TOKEN to .env`);
  const gitignoreFile = pathImpl.join(cwd, ".gitignore");
  const gitignore = readText(gitignoreFile) ?? "";
  const ignored = ensureGitignore(gitignore);
  if (ignored !== gitignore) {
    writeFileSync(gitignoreFile, ignored);
    log(`${PREFIX} Added .env to .gitignore`);
  }

  // 4. playwright.config
  const configFile = findConfig(cwd, existsSync, pathImpl);
  let configPatched = false;
  if (!configFile) {
    log(`${PREFIX} No playwright.config.* in ${cwd}. Add this to your Playwright config:`);
    log(reporterSnippet(projectKey || "<PROJECT KEY>"));
  } else {
    const source = readFileSync(configFile, "utf8");
    if (source.includes(PACKAGE)) {
      configPatched = true;
      log(`${PREFIX} ${pathImpl.basename(configFile)} already has the reporter - unchanged.`);
    } else {
      if (!projectKey) projectKey = await ask("Test project key (for example SHOP): ", "");
      if (!projectKey) throw new InitError("Need the test project key: pass --project <key>.");
      const patched = patchConfig(source, projectKey);
      if (patched.status === "patched") {
        writeFileSync(configFile, patched.source);
        configPatched = true;
        log(`${PREFIX} Added the reporter to ${pathImpl.basename(configFile)}`);
      } else {
        log(`${PREFIX} Couldn't change ${pathImpl.basename(configFile)} safely. Add this to its config:`);
        log(reporterSnippet(projectKey));
      }
    }
  }

  // 5. install
  const packageJson = readText(pathImpl.join(cwd, "package.json"));
  if (options.install === false) log(`${PREFIX} Skipped installing ${PACKAGE}.`);
  else if (packageJson === null) log(`${PREFIX} No package.json here - install ${PACKAGE} yourself.`);
  else if (hasPackage(packageJson)) log(`${PREFIX} ${PACKAGE} is already installed.`);
  else {
    const install = installCommand(detectPackageManager(cwd, existsSync, pathImpl));
    log(`${PREFIX} ${install.display}`);
    const run = io.run ?? runCommand;
    const code = await run(install, cwd);
    if (code !== 0) log(`${PREFIX} The install failed (exit ${code}). Run it yourself: ${install.display}`);
  }

  // 6.
  log(nextSteps({ url, configPatched }));
  return { url, project: projectKey, configPatched };
}

function runCommand({ command, args, shell }, cwd) {
  return new Promise((resolve) => {
    const child = spawn(shell ? [command, ...args].join(" ") : command, shell ? [] : args, { cwd, stdio: "inherit", shell });
    child.on("error", () => resolve(1));
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

/** The `testnexa-playwright` bin: `init`, `--help`. Resolves the exit code. */
export async function main(argv, io = {}) {
  const log = io.log ?? console.log;
  const error = io.error ?? console.error;
  let options;
  try {
    options = parseArgs(argv);
  } catch (failure) {
    error(`${PREFIX} ${failure.message}\n\n${USAGE}`);
    return 2;
  }
  if (options.help || !options.command) {
    log(USAGE);
    return options.help ? 0 : 2;
  }
  if (options.command !== "init") {
    error(`${PREFIX} Unknown command: ${options.command}\n\n${USAGE}`);
    return 2;
  }
  try {
    await runInit(options, io);
    return 0;
  } catch (failure) {
    // Never the token: it is only in .env and in memory.
    const message = failure instanceof InitError ? failure.message : String(failure?.message ?? failure);
    error(`${PREFIX} ${options.token ? message.split(options.token).join("***") : message}`);
    return 1;
  }
}
