import { chmodSync, utimesSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const version = readFileSync(join(root, "VERSION"), "utf8").trim();
if (!/^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) {
  throw new Error(`VERSION must use x.x.x.x, got ${version}`);
}

const dist = join(root, "dist");
const packageDir = join(dist, "package");
const assetName = `melox-kugou-${version}.melox-plugin`;
const assetPath = join(dist, assetName);

rmSync(dist, { recursive: true, force: true });
mkdirSync(packageDir, { recursive: true });
copyFileSync(join(root, "manifest.json"), join(packageDir, "manifest.json"));
const decoderLicense = readFileSync(join(root, "vendor/fflate.LICENSE"), "utf8");
const decoder = readFileSync(join(root, "vendor/fflate.js"), "utf8");
const entry = readFileSync(join(root, "src/index.js"), "utf8");
writeFileSync(join(packageDir, "index.js"), `/*\n${decoderLicense}*/\n${decoder}\n${entry}`);

const hashes = {};
for (const name of ["manifest.json", "index.js"]) {
  const bytes = readFileSync(join(packageDir, name));
  hashes[name] = createHash("sha256").update(bytes).digest("hex");
}
writeFileSync(
  join(packageDir, "integrity.json"),
  JSON.stringify({ version: 1, files: hashes }, null, 2) + "\n",
);

// ZIP timestamps, permissions and timezone must not change an approved digest.
for (const entry of ["manifest.json", "index.js", "integrity.json"]) {
  const path = join(packageDir, entry);
  chmodSync(path, 0o644);
  utimesSync(path, 946684800, 946684800);
}
execFileSync(
  "zip",
  ["-X", "-q", "-9", assetPath, "manifest.json", "index.js", "integrity.json"],
  { cwd: packageDir, env: { ...process.env, TZ: "UTC", ZIPOPT: "" } },
);

const scriptBytes = statSync(join(packageDir, "index.js")).size;
const archiveBytes = statSync(assetPath).size;
if (scriptBytes > 128 * 1024) throw new Error("entry exceeds 128 KiB");
if (archiveBytes > 4 * 1024 * 1024) throw new Error("archive exceeds 4 MiB");
const digest = createHash("sha256").update(readFileSync(assetPath)).digest("hex");

console.log(`Packed ${assetName}`);
console.log(`  entry: ${scriptBytes} bytes`);
console.log(`  archive: ${archiveBytes} bytes`);
console.log(`  sha256: ${digest}`);
