import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifestPath = join(root, "extension", "manifest.json");
const extensionPackagePath = join(root, "extension", "package.json");
const lockPath = join(root, "package-lock.json");

async function readJson(path) {
  const source = await readFile(path, "utf8");
  return { value: JSON.parse(source), eol: source.includes("\r\n") ? "\r\n" : "\n" };
}

async function writeJson(path, value, eol) {
  const json = JSON.stringify(value, null, 2).replace(/\n/g, eol) + eol;
  await writeFile(path, json, "utf8");
}

const manifest = await readJson(manifestPath);
const currentVersion = manifest.value.version;
const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(currentVersion);
if (!match) {
  throw new Error(`Expected a three-part extension version, got: ${currentVersion}`);
}

const [major, minor, patch] = match.slice(1).map(Number);
if (patch >= 65535) {
  throw new Error(`Chrome extension patch version cannot exceed 65535: ${currentVersion}`);
}

const nextVersion = `${major}.${minor}.${patch + 1}`;
const extensionPackage = await readJson(extensionPackagePath);
const lock = await readJson(lockPath);
if (!lock.value.packages?.extension) {
  throw new Error("package-lock.json does not contain the extension workspace entry");
}

manifest.value.version = nextVersion;
extensionPackage.value.version = nextVersion;
lock.value.packages.extension.version = nextVersion;

await writeJson(manifestPath, manifest.value, manifest.eol);
await writeJson(extensionPackagePath, extensionPackage.value, extensionPackage.eol);
await writeJson(lockPath, lock.value, lock.eol);

execFileSync("git", ["add", "--", "extension/manifest.json", "extension/package.json", "package-lock.json"], {
  cwd: root,
  stdio: "inherit",
});

process.stdout.write(`Extension version: ${currentVersion} -> ${nextVersion}\n`);
