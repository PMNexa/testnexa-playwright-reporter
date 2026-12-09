// `npx @testnexa/playwright-reporter runner <login|start|check>` (TCO-54).
import { readFileSync } from "node:fs";
import os from "node:os";
import nodePath from "node:path";

import { deviceLogin, findConfig, maskToken, openInBrowser } from "../init.js";
import { RunnerClient } from "./client.js";
import { acquireLock, findConfigFile, homeDir, loadConfig, readJson, RunnerError, runnerFiles, writePrivateJson } from "./config.js";
import { Daemon, discover, resolvePlaywright } from "./daemon.js";

const PACKAGE = "@testnexa/playwright-reporter";
const PREFIX = "[testnexa runner]";

export const USAGE = `Usage: npx ${PACKAGE} runner <command> [options]

Runs tests on this machine when you click Run in TestNexa (Playwright 1.50+).

Commands:
  login    Register this runner: sign in through the browser and approve it
           for the test project (Tester and above). Saves the runner token
           in ${nodePath.join("~", ".config", "testnexa")} (readable by you only).
  start    Start the daemon: waits for runs and executes them one at a time.
  check    Check the config, Playwright and the tests the runner can see.

Options:
  --config <file>  Runner config (default: ./testnexa-runner.json, else
                   ~/.config/testnexa/runner.json)
  --no-open        login: don't open the browser, only print the link
  --help, -h       This help

Config (testnexa-runner.json, next to playwright.config):
  {
    "url": "https://testnexa.example",
    "project": "SHOP",
    "name": "linh-laptop",
    "cwd": ".",
    "testDir": "tests",
    "defaultBaseURL": "http://localhost:3000",
    "allowedBaseURLs": ["http://localhost:3000", "https://staging.example.com"]
  }`;

export function parseRunnerArgs(argv) {
  const options = { command: "", open: true, help: false };
  const args = [...argv];
  while (args.length) {
    const arg = args.shift();
    if (arg === "--config") {
      options.config = args.shift();
      if (!options.config) throw new RunnerError("--config needs a file.", 2);
    } else if (arg.startsWith("--config=")) options.config = arg.slice("--config=".length);
    else if (arg === "--no-open") options.open = false;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (!arg.startsWith("-") && !options.command) options.command = arg;
    else throw new RunnerError(`Unknown option: ${arg}`, 2);
  }
  return options;
}

function packageVersion() {
  try {
    return JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
  } catch {
    return "";
  }
}

function credentialsFor(config, files) {
  const saved = readJson(files.credentials);
  if (!saved?.token) {
    throw new RunnerError(`No runner token for "${config.name}" (${config.project} on ${config.url}). Run: npx ${PACKAGE} runner login`);
  }
  return saved;
}

/** Warns when playwright.config never reads TESTNEXA_BASE_URL (the run's target). */
function baseUrlWarning(config) {
  const file = config.playwrightConfig || findConfig(config.cwd);
  if (!file) return `No playwright.config.* in ${config.cwd}.`;
  const text = readFileSync(file, "utf8");
  if (text.includes("TESTNEXA_BASE_URL")) return "";
  return (
    `${nodePath.basename(file)} does not read TESTNEXA_BASE_URL, so runs ignore their target base URL. ` +
    "Add to its `use`: baseURL: process.env.TESTNEXA_BASE_URL ?? '<your default>'"
  );
}

async function login(config, files, options, io) {
  const log = io.log ?? console.log;
  const result = await deviceLogin({
    url: config.url,
    clientName: config.name,
    purpose: "runner",
    hostLabel: `${os.hostname()} (${process.platform} ${os.arch()})`,
    again: "runner login",
    fetchImpl: io.fetchImpl ?? fetch,
    sleep: io.sleep,
    now: io.now,
    log: (line) => log(line.replace("[testnexa]", PREFIX)),
    openBrowser: options.open === false ? () => {} : (io.openBrowser ?? openInBrowser),
  });
  if (!String(result.token ?? "").startsWith("tnxr_")) throw new RunnerError("TestNexa did not return a runner token - is it up to date?");
  if (String(result.project?.key ?? "").toLowerCase() !== config.project.toLowerCase()) {
    throw new RunnerError(
      `Approved for test project ${result.project?.key}, but the config says "project": "${config.project}". ` +
        "Nothing was saved; revoke that runner in TestNexa (Runners) and log in again picking the right project.",
    );
  }
  writePrivateJson(files.credentials, {
    url: config.url,
    project: result.project,
    runner: result.runner,
    token: result.token,
    savedAt: new Date().toISOString(),
  });
  log(`${PREFIX} Runner "${result.runner?.name ?? config.name}" registered for ${result.project.key} (token ${maskToken(result.token)}).`);
  log(`${PREFIX} Start it: npx ${PACKAGE} runner start`);
}

async function check(config, io) {
  const log = io.log ?? console.log;
  const playwright = resolvePlaywright(config.cwd);
  const found = await (io.discoverImpl ?? discover)(config, playwright);
  log(`${PREFIX} Playwright ${playwright.version}, ${found.tests.length} test(s) in ${config.cwd} (projects: ${found.projects.join(", ") || "-"}).`);
  log(`${PREFIX} testDir ${config.testDir}; base URLs: ${config.allowedBaseURLs.join(", ") || "(none: runs get no TESTNEXA_BASE_URL)"}`);
  const warning = baseUrlWarning(config);
  if (warning) log(`${PREFIX} Warning: ${warning}`);
  return { playwright, found };
}

/** `runner ...`: resolves the exit code. `io` (tests): log, error, fetchImpl, env, cwd, signals. */
export async function runnerMain(argv, io = {}) {
  const log = io.log ?? console.log;
  const error = io.error ?? console.error;
  let options;
  try {
    options = parseRunnerArgs(argv);
  } catch (failure) {
    error(`${PREFIX} ${failure.message}\n\n${USAGE}`);
    return 2;
  }
  if (options.help || !options.command) {
    log(USAGE);
    return options.help ? 0 : 2;
  }
  if (!["login", "start", "check"].includes(options.command)) {
    error(`${PREFIX} Unknown runner command: ${options.command}\n\n${USAGE}`);
    return 2;
  }
  let token = "";
  try {
    const env = io.env ?? process.env;
    const config = loadConfig(findConfigFile(options.config, io.cwd ?? process.cwd(), env));
    const files = runnerFiles(config, homeDir(env));
    if (options.command === "login") {
      await login(config, files, options, io);
      return 0;
    }
    if (options.command === "check") {
      await check(config, io);
      return 0;
    }
    const credentials = credentialsFor(config, files);
    token = credentials.token;
    const release = acquireLock(files.lock);
    try {
      const { playwright, found } = await check(config, io);
      const client = new RunnerClient({ url: config.url, token: credentials.token, fetchImpl: io.fetchImpl ?? fetch });
      const daemon = new Daemon({ config, credentials, files, client, playwright, version: packageVersion(), io });
      const signals = io.signals ?? process;
      let stops = 0;
      const onSignal = () => {
        stops += 1;
        if (stops > 1) {
          error(`${PREFIX} Stopping now.`);
          process.exit(130);
        }
        log(`${PREFIX} Stopping (Ctrl+C again to quit at once)…`);
        daemon.stop();
      };
      signals.on("SIGINT", onSignal);
      signals.on("SIGTERM", onSignal);
      io.onDaemon?.(daemon);
      try {
        log(`${PREFIX} Runner "${credentials.runner?.name ?? config.name}" for ${config.project} on ${config.url} (token ${maskToken(credentials.token)}).`);
        await daemon.run(found);
      } finally {
        signals.off?.("SIGINT", onSignal);
        signals.off?.("SIGTERM", onSignal);
      }
      log(`${PREFIX} Stopped.`);
      return 0;
    } finally {
      release();
    }
  } catch (failure) {
    const message = String(failure?.message ?? failure);
    error(`${PREFIX} ${token ? message.split(token).join("***") : message}`);
    return failure instanceof RunnerError ? failure.exitCode : 1;
  }
}
