import fs from "node:fs";
import path from "node:path";

function fail(message) {
  console.error(`release-ci-gate: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { workflow: "ci.yml", requiredJobs: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--sha") args.sha = argv[++index];
    else if (arg === "--workflow") args.workflow = argv[++index];
    else if (arg === "--required-jobs") {
      args.requiredJobs = (argv[++index] ?? "").split(",").map((job) => job.trim()).filter(Boolean);
    } else if (arg.startsWith("--sha=")) args.sha = arg.slice("--sha=".length);
    else if (arg.startsWith("--workflow=")) args.workflow = arg.slice("--workflow=".length);
    else if (arg.startsWith("--required-jobs=")) {
      args.requiredJobs = arg
        .slice("--required-jobs=".length)
        .split(",")
        .map((job) => job.trim())
        .filter(Boolean);
    } else fail(`unknown argument: ${arg}`);
  }
  return args;
}

function setOutput(key, value) {
  const output = process.env.GITHUB_OUTPUT;
  if (!output) return;
  fs.appendFileSync(output, `${key}=${value}\n`);
}

const args = parseArgs(process.argv.slice(2));
const sha = args.sha ?? process.env.RELEASE_SHA;
const repository = process.env.GITHUB_REPOSITORY;
const token = process.env.GITHUB_TOKEN;
const apiBase = (process.env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/, "");

if (!sha || !/^[0-9a-f]{40}$/.test(sha)) {
  fail(`a full 40-character release commit SHA is required; got ${JSON.stringify(sha)}`);
}
if (!args.requiredJobs.length) fail("--required-jobs must list at least one CI job");
if (!repository) fail("GITHUB_REPOSITORY is required");
if (!token) fail("GITHUB_TOKEN is required to read CI results");

async function githubJson(relativePath) {
  let response;
  try {
    response = await fetch(`${apiBase}${relativePath}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
    });
  } catch (error) {
    fail(`GitHub API request failed for ${relativePath}: ${error.message}`);
  }
  const text = await response.text();
  if (!response.ok) {
    fail(
      `GitHub API returned ${response.status} for ${relativePath}: ${text.slice(0, 500)}`,
    );
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(`GitHub API returned invalid JSON for ${relativePath}: ${error.message}`);
  }
}

const workflowPath = encodeURIComponent(args.workflow);
const runsResponse = await githubJson(
  `/repos/${repository}/actions/workflows/${workflowPath}/runs?head_sha=${sha}&per_page=100`,
);
const runs = (runsResponse.workflow_runs ?? []).filter((run) => run.head_sha === sha);

if (runs.length === 0) {
  console.log(
    `release-ci-gate: no ${args.workflow} run found for exact commit ${sha}; release will run the required verification once`,
  );
  setOutput("need_verify", "true");
  setOutput("ci_run_url", "");
  process.exit(0);
}

const failures = [];
// Do not let an older successful run mask the latest failed or pending run.
const latestRun = [...runs].sort((a, b) =>
  String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")) || Number(b.id) - Number(a.id)
)[0];
for (const run of [latestRun]) {
  if (run.status !== "completed") {
    failures.push(`run ${run.id} (${run.html_url}) is ${run.status}`);
    continue;
  }
  if (run.conclusion !== "success") {
    failures.push(`run ${run.id} (${run.html_url}) concluded ${run.conclusion}`);
    continue;
  }
  const jobsResponse = await githubJson(
    `/repos/${repository}/actions/runs/${run.id}/jobs?per_page=100`,
  );
  const jobs = jobsResponse.jobs ?? [];
  const missing = [];
  const unsuccessful = [];
  for (const required of args.requiredJobs) {
    const matching = jobs.filter((job) => job.name === required);
    if (matching.length === 0) {
      missing.push(required);
      continue;
    }
    const passed = matching.some(
      (job) => job.status === "completed" && job.conclusion === "success",
    );
    if (!passed) {
      const state = matching
        .map((job) => `${job.status}/${job.conclusion ?? "pending"}`)
        .join(", ");
      unsuccessful.push(`${required}=${state}`);
    }
  }
  if (missing.length === 0 && unsuccessful.length === 0) {
    console.log(
      `release-ci-gate: reusing successful ${args.workflow} run ${run.html_url} for exact commit ${sha} (jobs: ${args.requiredJobs.join(", ")})`,
    );
    setOutput("need_verify", "false");
    setOutput("ci_run_url", run.html_url ?? "");
    process.exit(0);
  }
  if (missing.length > 0) {
    failures.push(`run ${run.id} (${run.html_url}) is missing required jobs: ${missing.join(", ")}`);
  } else {
    failures.push(`run ${run.id} (${run.html_url}) has unsuccessful jobs: ${unsuccessful.join("; ")}`);
  }
}

fail(
  `no successful ${args.workflow} run exists for exact commit ${sha}. Resolve existing CI before releasing:\n- ${failures.join("\n- ")}`,
);
