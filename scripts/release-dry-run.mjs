import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function fail(message) {
  console.error(`release-dry-run: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { root: ROOT, tag: undefined, out: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--tag") args.tag = argv[++index];
    else if (arg === "--out") args.out = path.resolve(argv[++index]);
    else if (arg === "--root") args.root = path.resolve(argv[++index]);
    else if (arg.startsWith("--tag=")) args.tag = arg.slice("--tag=".length);
    else if (arg.startsWith("--out=")) args.out = path.resolve(arg.slice("--out=".length));
    else if (arg.startsWith("--root=")) args.root = path.resolve(arg.slice("--root=".length));
    else fail(`unknown argument: ${arg}`);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (!args.tag || !args.out) {
  fail("usage: node scripts/release-dry-run.mjs --tag vX.Y.Z --out <artifact-dir>");
}
const root = args.root;
const outDir = args.out;
if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0) {
  fail(`output directory ${outDir} already exists and is not empty; choose a fresh directory`);
}

execFileSync(
  process.execPath,
  [path.join(root, "scripts", "release-validate.mjs"), "--tag", args.tag, "--root", root],
  { cwd: root, stdio: "inherit" },
);

const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const createPackageDir = path.join(root, "packages", "create-kasitek-runtime");
const createPackageJson = JSON.parse(
  fs.readFileSync(path.join(createPackageDir, "package.json"), "utf8"),
);
const version = packageJson.version;
const expectedTarball = `kasitek-runtime-${version}.tgz`;
const expectedCreateTarball = `create-kasitek-runtime-${version}.tgz`;

fs.mkdirSync(outDir, { recursive: true });

execFileSync(process.execPath, [path.join(root, "scripts", "release-validate.mjs"),
  "--tag", args.tag, "--root", root, "--notes-out", path.join(outDir, "RELEASE_NOTES.md")],
  { cwd: root, stdio: "inherit" });

execFileSync("pnpm", ["build"], { cwd: root, stdio: "inherit" });
execFileSync("pnpm", ["pack", "--pack-destination", outDir], { cwd: root, stdio: "inherit" });
execFileSync(
  "npm",
  ["pack", "--pack-destination", outDir, "--ignore-scripts"],
  { cwd: createPackageDir, stdio: "inherit" },
);

const tarballs = fs.readdirSync(outDir).filter((file) => file.endsWith(".tgz")).sort();
const expectedTarballs = [expectedCreateTarball, expectedTarball].sort();
if (
  tarballs.length !== expectedTarballs.length ||
  tarballs.some((file, index) => file !== expectedTarballs[index])
) {
  fail(
    `expected exactly ${expectedTarballs.join(", ")} in ${outDir}; found ${tarballs.length === 0 ? "none" : tarballs.join(", ")}`,
  );
}
const tarballPath = path.join(outDir, expectedTarball);
const createTarballPath = path.join(outDir, expectedCreateTarball);
const sha256 = createHash("sha256").update(fs.readFileSync(tarballPath)).digest("hex");
const createSha256 = createHash("sha256")
  .update(fs.readFileSync(createTarballPath))
  .digest("hex");
fs.writeFileSync(
  path.join(outDir, "SHA256SUMS.txt"),
  `${sha256}  ${expectedTarball}\n${createSha256}  ${expectedCreateTarball}\n`,
);

execFileSync(
  process.execPath,
  [path.join(root, "scripts", "verify-pack.mjs"), "--tarball", tarballPath],
  { cwd: root, stdio: "inherit" },
);
execFileSync(
  process.execPath,
  [
    path.join(root, "scripts", "verify-create.mjs"),
    "--runtime-tarball",
    tarballPath,
    "--create-tarball",
    createTarballPath,
  ],
  { cwd: root, stdio: "inherit" },
);

let commit = null;
try {
  commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
} catch {
  // Source commit is informative outside git checkouts.
}
const metadata = {
  package: packageJson.name,
  version,
  tag: args.tag,
  tarball: expectedTarball,
  sha256,
  scaffolderPackage: createPackageJson.name,
  scaffolderVersion: createPackageJson.version,
  scaffolderTarball: expectedCreateTarball,
  scaffolderSha256: createSha256,
  sourceCommit: commit,
};
fs.writeFileSync(
  path.join(outDir, "release-metadata.json"),
  `${JSON.stringify(metadata, null, 2)}\n`,
);

console.log(
  `release-dry-run: OK (${expectedTarball}, sha256 ${sha256}; ${expectedCreateTarball}, sha256 ${createSha256}); no registry writes or publication performed`,
);
