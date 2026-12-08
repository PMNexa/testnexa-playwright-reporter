#!/usr/bin/env node
// `npx @testnexa/playwright-reporter init` (TCO-31) - see src/init.js.
import { main } from "./init.js";

process.exitCode = await main(process.argv.slice(2));
