#!/usr/bin/env node
// `npx @testnexa/playwright-reporter init` (TCO-31) - see src/init.js;
// `npx @testnexa/playwright-reporter runner login|start|check` (TCO-54) - see src/runner/.
const argv = process.argv.slice(2);
if (argv[0] === "runner") {
  const { runnerMain } = await import("./runner/cli.js");
  process.exitCode = await runnerMain(argv.slice(1));
} else {
  const { main } = await import("./init.js");
  process.exitCode = await main(argv);
}
