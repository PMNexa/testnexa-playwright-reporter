// The runner's local configuration (TCO-54, TestNexa `docs/runner.md`
// sections 7 and 8): which TestNexa, which test project, where the tests are
// (`cwd`, `testDir`, optional Playwright config) and which base URLs a run
// may target. The local file is the authority: what the server sends is only
// checked against it, never used as a path or a command.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import nodePath from "node:path";

export const CONFIG_FILE = "testnexa-runner.json";

export class RunnerError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** Where tokens, state and lock files live: `$TESTNEXA_RUNNER_HOME`, else
 * `$XDG_CONFIG_HOME/testnexa`, else `~/.config/testnexa`. */
export function homeDir(env = process.env) {
  if (env.TESTNEXA_RUNNER_HOME) return nodePath.resolve(env.TESTNEXA_RUNNER_HOME);
  return nodePath.join(env.XDG_CONFIG_HOME || nodePath.join(os.homedir(), ".config"), "testnexa");
}

/** The config file: `--config`, else `testnexa-runner.json` in the current
 * directory, else `<home>/runner.json`; "" when there is none. */
export function findConfigFile(explicit, cwd = process.cwd(), env = process.env) {
  if (explicit) return nodePath.resolve(cwd, explicit);
  const local = nodePath.join(cwd, CONFIG_FILE);
  if (existsSync(local)) return local;
  const global = nodePath.join(homeDir(env), "runner.json");
  if (existsSync(global)) return global;
  return "";
}

// --- base URLs ------------------------------------------------------------------------

/** `{origin, path}` of an http(s) URL (`origin` with its port), or null. URLs
 * with a user name or password are refused: they would leak into logs. */
export function originPath(text) {
  let url;
  try {
    url = new URL(String(text ?? "").trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password || !url.hostname) return null;
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return { origin: `${url.protocol}//${url.hostname.toLowerCase()}:${port}`, path: url.pathname || "/" };
}

/** Same rule as the server (`runs.base_url_allowed`): same origin as one of
 * `allowed` and a path at or under its path. */
export function baseUrlAllowed(url, allowed) {
  const wanted = originPath(url);
  if (!wanted) return false;
  for (const item of allowed) {
    const theirs = originPath(item);
    if (!theirs) continue;
    const prefix = theirs.path.replace(/\/+$/, "");
    if (wanted.origin === theirs.origin && (!prefix || wanted.path === prefix || wanted.path.startsWith(`${prefix}/`))) {
      return true;
    }
  }
  return false;
}

/** The base URL a run targets: its own (or the local default when the server
 * sent none), checked against the local config. Throws `base_url_not_allowed`. */
export function resolveBaseUrl(requested, config) {
  const url = String(requested ?? "").trim() || config.defaultBaseURL;
  if (!url) return "";
  if (!baseUrlAllowed(url, config.allowedBaseURLs)) {
    const error = new RunnerError(`Base URL ${url} is not allowed by the local runner config (allowedBaseURLs).`);
    error.reason = "base_url_not_allowed";
    throw error;
  }
  return url;
}

// --- the config file ---------------------------------------------------------------------

const KEYS = ["url", "project", "name", "cwd", "testDir", "playwrightConfig", "defaultBaseURL", "allowedBaseURLs", "timeoutMinutes"];

function isInside(child, parent) {
  const relative = nodePath.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !nodePath.isAbsolute(relative));
}

function realDir(path, what) {
  let real;
  try {
    real = realpathSync(path);
  } catch {
    throw new RunnerError(`${what} does not exist: ${path}`);
  }
  if (!statSync(real).isDirectory()) throw new RunnerError(`${what} is not a directory: ${path}`);
  return real;
}

/**
 * Validates a parsed config (`base`: the config file's directory, against
 * which relative paths resolve). Returns the normalized config:
 * `{url, project, name, cwd, testDir, playwrightConfig, defaultBaseURL,
 * allowedBaseURLs, timeoutMinutes}` with real (symlink-free) absolute paths.
 */
export function validateConfig(raw, base, hostname = os.hostname()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new RunnerError("The runner config must be a JSON object.");
  const unknown = Object.keys(raw).filter((key) => !KEYS.includes(key));
  if (unknown.length) throw new RunnerError(`Unknown keys in the runner config: ${unknown.join(", ")} (known: ${KEYS.join(", ")}).`);
  const text = (key) => (raw[key] == null ? "" : String(raw[key]).trim());

  const url = text("url").replace(/\/+$/, "");
  if (!url) throw new RunnerError('Set "url" (the TestNexa URL) in the runner config.');
  if (!originPath(url)) throw new RunnerError(`"url" must be an http(s) URL: ${url}`);
  const project = text("project");
  if (!project) throw new RunnerError('Set "project" (the test project key, for example SHOP) in the runner config.');
  const name = text("name") || hostname;

  const cwd = realDir(nodePath.resolve(base, text("cwd") || "."), '"cwd"');
  if (!text("testDir")) throw new RunnerError('Set "testDir" (the folder with your Playwright tests, relative to "cwd").');
  const testDir = realDir(nodePath.resolve(cwd, text("testDir")), '"testDir"');
  if (!isInside(testDir, cwd)) throw new RunnerError(`"testDir" must be inside "cwd" (${cwd}).`);

  let playwrightConfig = "";
  if (text("playwrightConfig")) {
    const file = nodePath.resolve(cwd, text("playwrightConfig"));
    try {
      playwrightConfig = realpathSync(file);
    } catch {
      throw new RunnerError(`"playwrightConfig" does not exist: ${file}`);
    }
    if (!isInside(playwrightConfig, cwd)) throw new RunnerError(`"playwrightConfig" must be inside "cwd" (${cwd}).`);
  }

  const defaultBaseURL = text("defaultBaseURL");
  if (defaultBaseURL && !originPath(defaultBaseURL)) throw new RunnerError(`"defaultBaseURL" must be an http(s) URL: ${defaultBaseURL}`);
  if (raw.allowedBaseURLs != null && !Array.isArray(raw.allowedBaseURLs)) throw new RunnerError('"allowedBaseURLs" must be a list of URLs.');
  const listed = (raw.allowedBaseURLs ?? []).map((item) => String(item ?? "").trim()).filter(Boolean);
  for (const item of listed) if (!originPath(item)) throw new RunnerError(`"allowedBaseURLs" must hold http(s) URLs: ${item}`);
  if (listed.length > 20) throw new RunnerError('"allowedBaseURLs": 20 URLs at most.');
  // An empty list allows the default only (docs/runner.md section 7).
  const allowedBaseURLs = [...new Set([...listed, ...(defaultBaseURL ? [defaultBaseURL] : [])])];

  let timeoutMinutes = 0;
  if (raw.timeoutMinutes != null) {
    timeoutMinutes = Number(raw.timeoutMinutes);
    if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 120) {
      throw new RunnerError('"timeoutMinutes" must be a whole number from 1 to 120 (a cap on the server\'s timeout).');
    }
  }
  return { url, project, name, cwd, testDir, playwrightConfig, defaultBaseURL, allowedBaseURLs, timeoutMinutes };
}

/** Reads and validates the config file (see `findConfigFile`). */
export function loadConfig(file, hostname = os.hostname()) {
  if (!file) {
    throw new RunnerError(
      `No runner config. Create ${CONFIG_FILE} next to playwright.config (see the README, "Runner") or pass --config <file>.`,
    );
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new RunnerError(`Cannot read the runner config ${file}: ${error.message}`);
  }
  return { ...validateConfig(raw, nodePath.dirname(file), hostname), file };
}

// --- credentials, state and lock files -------------------------------------------------------

/** The files of one runner (TestNexa URL + project + runner name) in `home`. */
export function runnerFiles(config, home = homeDir()) {
  const id = createHash("sha256").update(`${config.url}\n${config.project}\n${config.name}`).digest("hex").slice(0, 12);
  const slug = String(config.name).replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 40) || "runner";
  const stem = nodePath.join(home, `runner-${slug}-${id}`);
  return { credentials: `${stem}.json`, state: `${stem}.state.json`, lock: `${stem}.lock` };
}

/** Writes `data` as JSON readable by the user only (0600, in a 0700 folder). */
export function writePrivateJson(file, data) {
  mkdirSync(nodePath.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows: no POSIX modes
  }
}

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function removeFile(file) {
  rmSync(file, { force: true });
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** One daemon per token: takes the lock file (our PID) or throws when a live
 * daemon holds it. A stale lock (its process is gone) is taken over. */
export function acquireLock(file, pid = process.pid, isAlive = alive) {
  mkdirSync(nodePath.dirname(file), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(pid), { flag: "wx", mode: 0o600 });
      return () => {
        let holder = "";
        try {
          holder = readFileSync(file, "utf8").trim();
        } catch {
          return; // already gone
        }
        if (holder === String(pid)) rmSync(file, { force: true });
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const holder = Number.parseInt(readFileSync(file, "utf8"), 10);
      if (Number.isInteger(holder) && holder > 0 && holder !== pid && isAlive(holder)) {
        throw new RunnerError(`This runner is already started (process ${holder}). One daemon per runner token.`);
      }
      rmSync(file, { force: true });
    }
  }
  throw new RunnerError(`Cannot take the runner lock ${file}.`);
}
