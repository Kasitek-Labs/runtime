// Fixed catalogue/query pairs for before/after comparisons. Accept a packaged
// dist/index.js path so CI can measure the exact artifact the server imports.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const entry = process.argv[2] ? pathToFileURL(resolve(process.argv[2])) : new URL("../dist/index.js", import.meta.url);
const { searchToolCatalog } = await import(entry.href);
const identity = { principalId: "benchmark", grants: [] };
const sources = ["linear", "github", "notion", "drive", "calendar"];
const actions = ["List", "Get", "Create", "Update", "Delete"];
const nouns = ["Projects", "ProjectUpdates", "Users", "Teams", "Labels", "Documents", "Comments", "Issues",
  "IssueViews", "Milestones", "ProjectMembers", "Files", "IssueLabels", "Tasks", "Reports", "TeamMembers",
  "Events", "Folders", "Pages", "Links", "Schedules", "Reviews", "Resources", "Archives", "Invites",
  "Tags", "Roles", "Notes", "Images", "Templates", "Reactions", "Requests", "Permissions", "Exports",
  "Imports", "Groups", "Rules", "Boards", "Dashboards", "Notifications"];
const cases = [];
const catalogue = [];
for (const source of sources) {
  for (const action of actions) {
    for (const noun of nouns) {
      const words = noun.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
      const name = `mcp_${source}__${action}${noun}`;
      catalogue.push({
        name, description: `${action} ${words} in the ${source} workspace.`,
        inputSchema: { type: "object", properties: {} },
        execute: async () => { throw new Error("Ranking must never execute a tool"); },
      });
      if (["Projects", "ProjectUpdates", "IssueViews", "TeamMembers"].includes(noun)) {
        cases.push({ query: `${action.toLowerCase()} ${words} ${source} workspace`, name });
      }
    }
  }
}
const latency = [];
let top1 = 0, top3 = 0;
const misses = [];
for (const { query, name } of cases) {
  const start = performance.now();
  const hits = searchToolCatalog(catalogue, query, identity, 3);
  latency.push(performance.now() - start);
  const rank = hits.findIndex(tool => tool.name === name);
  if (rank === 0) top1++;
  if (rank >= 0) top3++;
  else misses.push(query);
}
latency.sort((a, b) => a - b);
console.log(JSON.stringify({
  fixture: "discovery-v1", tools: catalogue.length, queries: cases.length, top1, top3,
  p95Ms: Number(latency[Math.ceil(latency.length * 0.95) - 1].toFixed(2)), misses,
}, null, 2));
