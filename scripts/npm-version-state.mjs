import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";

function fail(message) {
  console.error(`npm-version-state: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--package") args.packageName = argv[++index];
    else if (arg === "--version") args.version = argv[++index];
    else if (arg === "--tarball") args.tarball = argv[++index];
    else if (arg.startsWith("--package=")) args.packageName = arg.slice("--package=".length);
    else if (arg.startsWith("--version=")) args.version = arg.slice("--version=".length);
    else if (arg.startsWith("--tarball=")) args.tarball = arg.slice("--tarball=".length);
    else fail(`unknown argument: ${arg}`);
  }
  return args;
}

function writeOutput(key, value) {
  if (!process.env.GITHUB_OUTPUT) return;
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

const args = parseArgs(process.argv.slice(2));
if (!args.packageName || !args.version) {
  fail("usage: node scripts/npm-version-state.mjs --package <name> --version <version> [--tarball <file>]");
}

if (args.tarball) {
  let rawPackedPackage;
  try {
    rawPackedPackage = execFileSync("tar", ["-xOzf", args.tarball, "package/package.json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const detail = String(error.stderr ?? "").trim() || error.message;
    fail(`cannot inspect release tarball ${args.tarball}: ${detail}`);
  }
  let packedPackage;
  try {
    packedPackage = JSON.parse(rawPackedPackage);
  } catch (error) {
    fail(`release tarball ${args.tarball} has invalid package/package.json: ${error.message}`);
  }
  if (packedPackage.name !== args.packageName || packedPackage.version !== args.version) {
    fail(
      `release tarball ${args.tarball} identity mismatch: expected ${args.packageName}@${args.version}, ` +
        `found ${packedPackage.name}@${packedPackage.version}`,
    );
  }
}

const npmBin = process.env.NPM_BIN ?? "npm";
let stdout;
try {
  stdout = execFileSync(
    npmBin,
    ["view", `${args.packageName}@${args.version}`, "--json"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
} catch (error) {
  const stderr = String(error.stderr ?? "");
  const output = String(error.stdout ?? "");
  if (/\bE404\b/i.test(stderr) || /\bE404\b/i.test(output) || /404 Not Found/i.test(stderr)) {
    console.log(
      `${args.packageName}@${args.version} is confirmed missing from the registry; publication is required`,
    );
    writeOutput("state", "missing");
    process.exit(0);
  }
  const detail = stderr.trim() || output.trim() || error.message;
  fail(
    `registry lookup failed for ${args.packageName}@${args.version}; refusing to treat this as missing: ${detail}`,
  );
}

let metadata;
try {
  metadata = JSON.parse(stdout);
} catch (error) {
  fail(`npm view returned invalid JSON for ${args.packageName}@${args.version}: ${error.message}`);
}
if (
  !metadata ||
  typeof metadata !== "object" ||
  metadata.name !== args.packageName ||
  metadata.version !== args.version
) {
  fail(
    `npm view returned an unexpected identity for ${args.packageName}@${args.version} ` +
      `(found ${metadata?.name}@${metadata?.version}): ${String(stdout).slice(0, 300)}`,
  );
}

const publishedIntegrity = metadata.dist?.integrity;
if (typeof publishedIntegrity !== "string" || !publishedIntegrity.startsWith("sha512-")) {
  fail(
    `${args.packageName}@${args.version} is published but has no sha512 dist.integrity; refusing to overwrite or skip unverified`,
  );
}

if (args.tarball) {
  let bytes;
  try {
    bytes = fs.readFileSync(args.tarball);
  } catch {
    fail(`cannot read release tarball ${args.tarball}`);
  }
  const localIntegrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (localIntegrity !== publishedIntegrity) {
    fail(
      `${args.packageName}@${args.version} is already published with a different artifact integrity ` +
        `(published ${publishedIntegrity}, release ${localIntegrity}). Refusing to overwrite or skip; ` +
        `bump the package version instead of reusing this version.`,
    );
  }
  console.log(
    `${args.packageName}@${args.version} is already published with matching integrity ${publishedIntegrity}; skipping publication`,
  );
} else {
  console.log(
    `${args.packageName}@${args.version} is already published (${publishedIntegrity}); skipping publication`,
  );
}
writeOutput("state", "published");
