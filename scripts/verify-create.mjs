import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "packages", "create-kasitek-runtime", "index.mjs");
const CREATE_PKG_DIR = path.join(ROOT, "packages", "create-kasitek-runtime");

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--runtime-tarball") args.runtimeTarball = argv[++index];
    else if (arg === "--create-tarball") args.createTarball = argv[++index];
    else if (arg.startsWith("--runtime-tarball=")) {
      args.runtimeTarball = arg.slice("--runtime-tarball=".length);
    } else if (arg.startsWith("--create-tarball=")) {
      args.createTarball = arg.slice("--create-tarball=".length);
    } else {
      throw new Error(`verify-create: unknown argument: ${arg}`);
    }
  }
  if (args.runtimeTarball !== undefined && !args.runtimeTarball) {
    throw new Error("verify-create: --runtime-tarball requires a file path");
  }
  if (args.createTarball !== undefined && !args.createTarball) {
    throw new Error("verify-create: --create-tarball requires a file path");
  }
  return args;
}

function resolveSuppliedTarball(value, label) {
  const file = path.resolve(value);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    throw new Error(`verify-create: supplied ${label} not found: ${file}`);
  }
  return file;
}

function assertPackedIdentity(tarball, expected, label) {
  let raw;
  try {
    raw = execFileSync("tar", ["-xOzf", tarball, "package/package.json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const detail = String(error.stderr ?? "").trim() || error.message;
    throw new Error(`verify-create: cannot inspect ${label} ${tarball}: ${detail}`);
  }
  let packed;
  try {
    packed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`verify-create: ${label} ${tarball} has invalid package/package.json: ${error.message}`);
  }
  if (packed.name !== expected.name || packed.version !== expected.version) {
    throw new Error(
      `verify-create: ${label} identity mismatch: expected ${expected.name}@${expected.version}, ` +
        `found ${packed.name}@${packed.version}`,
    );
  }
}

function packRuntime(packDir) {
  fs.mkdirSync(packDir);
  execFileSync("pnpm", ["pack", "--pack-destination", packDir], {
    cwd: ROOT,
    encoding: "utf8",
  });
  const tgzName = fs.readdirSync(packDir).find((file) => file.endsWith(".tgz"));
  if (!tgzName) {
    throw new Error(`pnpm pack did not produce a .tgz in ${packDir}`);
  }
  return path.join(packDir, tgzName);
}

function packCreate(packDir) {
  fs.mkdirSync(packDir);
  execFileSync("npm", ["pack", "--pack-destination", packDir, "--ignore-scripts"], {
    cwd: CREATE_PKG_DIR,
    encoding: "utf8",
  });
  const tgzName = fs.readdirSync(packDir).find((file) => file.endsWith(".tgz"));
  if (!tgzName) {
    throw new Error(`npm pack did not produce a .tgz in ${packDir}`);
  }
  return path.join(packDir, tgzName);
}

function runGeneratedApp(appDir, runtimeTarball) {
  execFileSync(
    "npm",
    ["install", "--no-audit", "--no-fund", "--ignore-scripts", runtimeTarball],
    { cwd: appDir, stdio: "inherit" },
  );
  const output = execFileSync(process.execPath, ["index.mjs"], {
    cwd: appDir,
    encoding: "utf8",
  });
  if (!output.includes("get_time tool ran")) {
    throw new Error(`Generated app did not run as expected:\n${output}`);
  }
}

function runCli(cwd, cliArgs) {
  return execFileSync(process.execPath, [CLI, ...cliArgs], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runCliFailure(cwd, cliArgs) {
  try {
    runCli(cwd, cliArgs);
  } catch (error) {
    return String(error.stderr ?? "");
  }
  throw new Error(`create-kasitek-runtime ${cliArgs.join(" ") || "(no args)"} should have failed`);
}

function assertGeneratedName(appDir, expected) {
  const appPackage = JSON.parse(
    fs.readFileSync(path.join(appDir, "package.json"), "utf8"),
  );
  if (appPackage.name !== expected) {
    throw new Error(`Expected generated package name ${expected}, got ${appPackage.name}`);
  }
}

const args = parseArgs(process.argv.slice(2));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kasitek-create-"));

try {
  const runtimeSource = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const createSource = JSON.parse(
    fs.readFileSync(path.join(CREATE_PKG_DIR, "package.json"), "utf8"),
  );

  const cliDir = path.join(tmpDir, "cli");
  fs.mkdirSync(cliDir);

  const help = runCli(cliDir, ["--help"]);
  if (!help.includes("Usage: npm create kasitek-runtime@latest")) {
    throw new Error(`create-kasitek-runtime --help printed no usage line:\n${help}`);
  }
  const version = runCli(cliDir, ["--version"]).trim();
  if (version !== createSource.version) {
    throw new Error(
      `create-kasitek-runtime --version printed ${version}, expected ${createSource.version}`,
    );
  }
  if (fs.readdirSync(cliDir).length !== 0) {
    throw new Error("create-kasitek-runtime --help or --version wrote into the working directory");
  }

  const occupiedDir = path.join(cliDir, "occupied");
  fs.mkdirSync(occupiedDir);
  fs.writeFileSync(path.join(occupiedDir, "keep.txt"), "keep\n");
  const occupiedErr = runCliFailure(cliDir, ["occupied"]);
  if (!occupiedErr.includes("Target directory is not empty")) {
    throw new Error(`Non-empty target reported the wrong error:\n${occupiedErr}`);
  }
  if (fs.readdirSync(occupiedDir).join() !== "keep.txt") {
    throw new Error("Non-empty target was modified despite the refusal");
  }

  const sanitizeDir = path.join(cliDir, "sanitize");
  fs.mkdirSync(sanitizeDir);
  runCli(sanitizeDir, ["My Agent!"]);
  assertGeneratedName(path.join(sanitizeDir, "My Agent!"), "my-agent");

  const defaultDir = path.join(cliDir, "default");
  fs.mkdirSync(defaultDir);
  runCli(defaultDir, []);
  assertGeneratedName(path.join(defaultDir, "my-agent"), "my-agent");

  let tgzPath;
  if (args.runtimeTarball) {
    tgzPath = resolveSuppliedTarball(args.runtimeTarball, "runtime tarball");
  } else {
    tgzPath = packRuntime(path.join(tmpDir, "pack"));
  }
  assertPackedIdentity(tgzPath, runtimeSource, "runtime tarball");

  let createTgzPath;
  if (args.createTarball) {
    createTgzPath = resolveSuppliedTarball(args.createTarball, "scaffolder tarball");
  } else {
    createTgzPath = packCreate(path.join(tmpDir, "create-pack"));
  }
  assertPackedIdentity(createTgzPath, createSource, "scaffolder tarball");

  const appsDir = path.join(tmpDir, "apps");
  fs.mkdirSync(appsDir);
  execFileSync(process.execPath, [CLI, "demo-agent"], {
    cwd: appsDir,
    stdio: "inherit",
  });

  const appDir = path.join(appsDir, "demo-agent");
  const appPackage = JSON.parse(
    fs.readFileSync(path.join(appDir, "package.json"), "utf8"),
  );
  if (appPackage.name !== "demo-agent") {
    throw new Error(`Expected generated package name demo-agent, got ${appPackage.name}`);
  }
  runGeneratedApp(appDir, tgzPath);

  // Also verify the published bin survives packing and that the packed scaffolder
  // generates a project which runs against the exact Runtime tarball.
  const binConsumerDir = path.join(tmpDir, "bin-consumer");
  fs.mkdirSync(binConsumerDir);
  fs.writeFileSync(
    path.join(binConsumerDir, "package.json"),
    JSON.stringify({ name: "bin-consumer", private: true }, null, 2),
  );
  execFileSync(
    "npm",
    ["install", "--no-audit", "--no-fund", "--ignore-scripts", createTgzPath],
    { cwd: binConsumerDir, stdio: "inherit" },
  );
  const binPath = path.join(binConsumerDir, "node_modules", ".bin", "create-kasitek-runtime");
  if (!fs.existsSync(binPath)) {
    throw new Error("create-kasitek-runtime bin missing after install (bin field stripped during pack?)");
  }
  execFileSync(binPath, ["bin-demo-agent"], { cwd: binConsumerDir, stdio: "inherit" });
  const binAppDir = path.join(binConsumerDir, "bin-demo-agent");
  const binAppPackage = JSON.parse(
    fs.readFileSync(path.join(binAppDir, "package.json"), "utf8"),
  );
  if (binAppPackage.name !== "bin-demo-agent") {
    throw new Error(`Expected generated package name bin-demo-agent, got ${binAppPackage.name}`);
  }
  runGeneratedApp(binAppDir, tgzPath);

  console.log(
    `verify-create: OK (${path.basename(tgzPath)}, ${path.basename(createTgzPath)})`,
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
