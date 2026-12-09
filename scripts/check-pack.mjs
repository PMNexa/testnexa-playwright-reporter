#!/usr/bin/env node
// TCO-27: guards what `npm publish` would upload. Fails when the tarball holds
// anything but src/, README.md, LICENSE and package.json, when an entry the
// package needs is missing, or (with RELEASE_TAG=vX.Y.Z) when the tag
// does not match package.json's version. Used by the release workflow on PRs
// (dry run) and before publishing on a tag.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const errors = [];

const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
  cwd: root,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "ignore"],
});
const files = JSON.parse(out)[0].files.map((f) => f.path).sort();

const allowed = (path) => path.startsWith("src/") || ["README.md", "LICENSE", "package.json"].includes(path);
for (const path of files) if (!allowed(path)) errors.push(`unexpected file in the package: ${path}`);
for (const required of ["LICENSE", "README.md", "package.json", "src/index.js", "src/index.d.ts", "src/cli.js", "src/init.js", "src/runner/cli.js", "src/runner/client.js", "src/runner/command.js", "src/runner/config.js", "src/runner/daemon.js"]) {
  if (!files.includes(required)) errors.push(`missing from the package: ${required}`);
}

const exported = pkg.exports?.["."] ?? {};
for (const target of [pkg.main, pkg.types, exported.types, exported.default]) {
  if (!target || !files.includes(target.replace(/^\.\//, ""))) errors.push(`entry point not in the package: ${target}`);
}
// `npx @testnexa/playwright-reporter init` (TCO-31): the one bin, so npx runs it.
const bins = Object.values(pkg.bin ?? {});
if (bins.length !== 1) errors.push("package.json needs exactly one bin (npx runs it)");
for (const target of bins) {
  if (!files.includes(target.replace(/^\.\//, ""))) errors.push(`bin not in the package: ${target}`);
  else if (!readFileSync(join(root, target), "utf8").startsWith("#!/usr/bin/env node")) errors.push(`bin has no node shebang: ${target}`);
}
if (!pkg.license || pkg.license === "UNLICENSED") errors.push("package.json needs an open-source license");
if (pkg.private) errors.push("package.json is private");
if (pkg.publishConfig?.access !== "public") errors.push('publishConfig.access must be "public" (scoped package)');

const tag = process.env.RELEASE_TAG;
if (tag) {
  const expected = `v${pkg.version}`;
  if (tag !== expected) errors.push(`tag ${tag} does not match package.json version (expected ${expected})`);
}
const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
if (!changelog.includes(`## ${pkg.version}`)) errors.push(`CHANGELOG.md has no "## ${pkg.version}" section`);

console.log(`${pkg.name}@${pkg.version} - ${files.length} files:`);
for (const path of files) console.log(`  ${path}`);
if (errors.length) {
  for (const error of errors) console.error(`error: ${error}`);
  process.exit(1);
}
console.log("package contents OK");
