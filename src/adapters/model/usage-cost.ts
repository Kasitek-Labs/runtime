/** Preserve explicit USD cost without treating an absent or invalid amount as zero.
 * OpenAI-compatible gateways use `cost` (OpenRouter USD credits), `cost_usd`
 * or `costUsd`. Token counts and cost_details breakdowns are not extra charges.
 */
export function usageCost(usage: unknown): { costUsd?: number } {
  if (!usage || typeof usage !== "object") return {};
  const record = usage as Record<string, unknown>;
  for (const key of ["costUsd", "cost_usd", "cost"]) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return { costUsd: value };
  }
  return {};
}
