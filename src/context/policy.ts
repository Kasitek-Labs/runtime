import type {
  AgentDefinition,
  ContextPolicy,
  InputAccounting,
  Message,
  ModelCapabilities,
  ModelConfig,
  RunLimits,
} from "../contracts/index.js";

export type ContextLimitSource =
  | "model"
  | "context"
  | "legacy"
  | "default"
  | "none"
  | "gateway"
  | "request-bytes"
  | "tool-count";

/**
 * Numeric route bounds for the actual connection in front of the selected
 * model. When `ModelConfig` and provider capabilities disagree, the stricter
 * (smaller) ceiling wins: a larger model window never raises a gateway cap.
 */
export interface ResolvedRouteLimits {
  maxInputTokens?: number;
  maxRequestBytes?: number;
  maxTools?: number;
  maxMessages?: number;
  inputAccounting?: InputAccounting;
  source: ContextLimitSource;
}

function positiveInt(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const n = Math.trunc(value);
  return n > 0 ? n : undefined;
}

function strictest(...values: Array<number | undefined>): number | undefined {
  let result: number | undefined;
  for (const value of values) {
    const n = positiveInt(value);
    if (n === undefined) continue;
    result = result === undefined ? n : Math.min(result, n);
  }
  return result;
}

function resolveAccounting(
  ...values: Array<InputAccounting | undefined>
): InputAccounting | undefined {
  for (const value of values) {
    if (value === "nexus-v1") return value;
  }
  return undefined;
}

/** Resolve hard ceilings for a model config plus provider capabilities. */
export function resolveRouteLimits(
  model: ModelConfig,
  providerCapabilities?: ModelCapabilities,
): ResolvedRouteLimits {
  const modelCapabilities = model.capabilities;
  const maxInputTokens = strictest(
    model.maxInputTokens,
    modelCapabilities?.maxInputTokens,
    providerCapabilities?.maxInputTokens,
  );
  const maxRequestBytes = strictest(
    model.maxRequestBytes,
    modelCapabilities?.maxRequestBytes,
    providerCapabilities?.maxRequestBytes,
  );
  const maxTools = strictest(
    model.maxTools,
    modelCapabilities?.maxTools,
    providerCapabilities?.maxTools,
  );
  const maxMessages = strictest(
    model.maxMessages,
    modelCapabilities?.maxMessages,
    providerCapabilities?.maxMessages,
  );
  const inputAccounting = resolveAccounting(
    model.inputAccounting,
    modelCapabilities?.inputAccounting,
    providerCapabilities?.inputAccounting,
  );
  return {
    ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    ...(maxRequestBytes !== undefined ? { maxRequestBytes } : {}),
    ...(maxTools !== undefined ? { maxTools } : {}),
    ...(maxMessages !== undefined ? { maxMessages } : {}),
    ...(inputAccounting !== undefined ? { inputAccounting } : {}),
    source: maxInputTokens !== undefined ? "gateway" : "none",
  };
}

export interface ResolvedContextPolicy {
  /** The model's real window, before any cost ceiling. */
  contextWindow?: number;
  /** The window used for budgeting after costWindowRatio is applied. */
  effectiveContextWindow?: number;
  costWindowRatio: number;
  overrideTokens?: number;
  reserveOutputTokens: number;
  usableTokens?: number;
  /** Effective hard input-token ceiling for one model call. */
  inputLimitTokens?: number;
  limitSource: ContextLimitSource;
  maxInputTokens?: number;
  maxRequestBytes?: number;
  maxTools?: number;
  maxMessages?: number;
  inputAccounting?: InputAccounting;
  softTargetRatio: number;
  byteSafetyMargin: number;
  requestPlanning: "per-call" | "legacy";
  recovery: boolean;
  maxRecoveryAttempts: number;
  maintenanceAtTokens?: number;
  backgroundAtTokens?: number;
  compactAtTokens?: number;
  hardCapTokens?: number;
  postCompactTargetTokens?: number;
  conversationalToolResults?: boolean;
  maxToolResultTokens: number;
  keepRecentTurns: number;
  keepRecentTokens: number;
  summaryMaxTokens: number;
  toolOutputMaxTokens: number;
  summarizer?: ContextPolicy["summarizer"];
  source: "model" | "context" | "legacy" | "default" | "none";
}

/** Conservative window when the provider or model does not publish one. */
const DEFAULT_CONTEXT_WINDOW = 32_000;

function clampRatio(value: number | undefined, fallback: number, name: string): number {
  const v = value ?? fallback;
  if (!Number.isFinite(v) || v <= 0 || v > 1) {
    throw new Error(`${name} must be between 0 and 1 (got ${String(value)})`);
  }
  return v;
}

export function resolveContextPolicy(
  agent: AgentDefinition,
  modelCapabilities?: ModelCapabilities,
): ResolvedContextPolicy {
  const context: ContextPolicy = agent.context ?? {};
  const legacy = agent.compaction;
  const limits: RunLimits | undefined = agent.limits;

  // Every known window can only lower the effective window. Explicit context
  // and model config still select the intended window, but a smaller provider
  // guarantee is a hard route ceiling.
  const declaredWindows = [
    modelCapabilities?.contextWindow,
    agent.model.capabilities?.contextWindow,
  ]
    .map(positiveInt)
    .filter((value): value is number => value !== undefined);
  const baseWindow =
    context.contextWindow ??
    agent.model.contextWindow ??
    agent.model.capabilities?.contextWindow ??
    modelCapabilities?.contextWindow;
  const modelWindow =
    baseWindow === undefined
      ? undefined
      : declaredWindows.length > 0
        ? strictest(baseWindow, ...declaredWindows)
        : positiveInt(baseWindow);

  const legacyWindow =
    limits?.contextMaxTokens !== undefined && modelWindow === undefined
      ? limits.contextMaxTokens
      : undefined;

  const overrideTokens = context.overrideTokens ?? legacyWindow;
  const rawWindow = overrideTokens ?? modelWindow ?? DEFAULT_CONTEXT_WINDOW;
  const costWindowRatio = clampRatio(
    context.costWindowRatio,
    1,
    "costWindowRatio",
  );
  const effectiveContextWindow = Math.max(
    1,
    Math.floor(rawWindow * costWindowRatio),
  );
  const source: ResolvedContextPolicy["source"] =
    overrideTokens !== undefined
      ? legacyWindow !== undefined
        ? "legacy"
        : "context"
      : modelWindow !== undefined
        ? "model"
        : "default";

  const defaultBackground = legacyWindow !== undefined ? 1 : 0.65;
  const defaultCompact = legacyWindow !== undefined ? 1 : 0.8;
  const defaultHardCap = legacyWindow !== undefined ? 1 : 0.95;
  const defaultTarget = 0.55;
  const defaultMaintenance = legacyWindow !== undefined ? 1 : 0.5;

  const maintenanceRatio = clampRatio(
    context.maintenanceAtRatio,
    defaultMaintenance,
    "maintenanceAtRatio",
  );
  const backgroundRatio = clampRatio(
    context.backgroundAtRatio,
    defaultBackground,
    "backgroundAtRatio",
  );
  const compactRatio = clampRatio(context.compactAtRatio, defaultCompact, "compactAtRatio");
  const hardCapRatio = clampRatio(context.hardCapRatio, defaultHardCap, "hardCapRatio");
  const targetRatio = clampRatio(
    context.postCompactTargetRatio,
    defaultTarget,
    "postCompactTargetRatio",
  );
  if (
    maintenanceRatio > backgroundRatio ||
    backgroundRatio > compactRatio ||
    compactRatio > hardCapRatio
  ) {
    throw new Error(
      "ContextPolicy ratios must satisfy maintenanceAtRatio <= backgroundAtRatio <= compactAtRatio <= hardCapRatio",
    );
  }

  const maxOutput = strictest(
    agent.model.maxOutputTokens,
    agent.model.capabilities?.maxOutputTokens,
    modelCapabilities?.maxOutputTokens,
  );
  const effectiveMaxOutput = maxOutput ?? 0;
  const reserveOutputTokens =
    typeof context.reserveOutputTokens === "number"
      ? Math.min(
          Math.max(0, context.reserveOutputTokens),
          Math.max(1, effectiveContextWindow - 1),
        )
      : overrideTokens !== undefined
        ? 0
        : Math.min(
            Math.max(effectiveMaxOutput, Math.floor(effectiveContextWindow * 0.1), 4096),
            Math.max(4096, Math.floor(effectiveContextWindow * 0.25)),
          );

  // Reserve output is applied once, to the model window only. Gateway and
  // provider input caps are already input-only ceilings, so they bound the
  // usable input directly without another reserve subtraction.
  const windowUsableTokens = Math.max(1, effectiveContextWindow - reserveOutputTokens);
  const route = resolveRouteLimits(agent.model, modelCapabilities);
  const usableTokens =
    route.maxInputTokens !== undefined
      ? Math.min(windowUsableTokens, route.maxInputTokens)
      : windowUsableTokens;
  const inputLimitTokens = usableTokens;
  const limitSource: ContextLimitSource =
    route.maxInputTokens !== undefined && route.maxInputTokens <= windowUsableTokens
      ? "gateway"
      : source;

  const softTargetRatio = clampRatio(context.softTargetRatio, 0.85, "softTargetRatio");
  const byteSafetyMargin =
    typeof context.byteSafetyMargin === "number" &&
    Number.isFinite(context.byteSafetyMargin) &&
    context.byteSafetyMargin > 0
      ? Math.trunc(context.byteSafetyMargin)
      : 0;
  const maxRecoveryAttempts =
    typeof context.maxRecoveryAttempts === "number" &&
    Number.isFinite(context.maxRecoveryAttempts)
      ? Math.max(0, Math.min(5, Math.trunc(context.maxRecoveryAttempts)))
      : 1;

  const maxToolResultTokens =
    context.maxToolResultTokens ??
    Math.max(256, Math.min(12_000, Math.floor(usableTokens * 0.1)));
  const summaryMaxTokens =
    context.summaryMaxTokens ??
    legacy?.summaryMaxTokens ??
    Math.max(400, Math.min(2_000, Math.floor(usableTokens * 0.02)));
  const toolOutputMaxTokens =
    context.toolOutputMaxTokens ??
    legacy?.toolOutputMaxTokens ??
    Math.max(256, Math.min(4_000, Math.floor(usableTokens * 0.04)));
  const keepRecentTokens =
    context.keepRecentTokens ??
    Math.max(256, Math.min(20_000, Math.floor(usableTokens * 0.15)));

  return {
    contextWindow: rawWindow,
    effectiveContextWindow,
    costWindowRatio,
    ...(overrideTokens !== undefined ? { overrideTokens } : {}),
    reserveOutputTokens,
    usableTokens,
    inputLimitTokens,
    limitSource,
    ...(route.maxInputTokens !== undefined ? { maxInputTokens: route.maxInputTokens } : {}),
    ...(route.maxRequestBytes !== undefined ? { maxRequestBytes: route.maxRequestBytes } : {}),
    ...(route.maxTools !== undefined ? { maxTools: route.maxTools } : {}),
    ...(route.maxMessages !== undefined ? { maxMessages: route.maxMessages } : {}),
    ...(route.inputAccounting !== undefined ? { inputAccounting: route.inputAccounting } : {}),
    softTargetRatio,
    byteSafetyMargin,
    requestPlanning: context.requestPlanning ?? "per-call",
    recovery: context.recovery !== false,
    maxRecoveryAttempts,
    maintenanceAtTokens: Math.floor(usableTokens * maintenanceRatio),
    backgroundAtTokens: Math.floor(usableTokens * backgroundRatio),
    compactAtTokens: Math.floor(usableTokens * compactRatio),
    hardCapTokens: Math.floor(usableTokens * hardCapRatio),
    postCompactTargetTokens: Math.floor(usableTokens * targetRatio),
    ...(agent.conversationalToolResults ? { conversationalToolResults: true } : {}),
    maxToolResultTokens,
    keepRecentTurns: context.keepRecentTurns ?? legacy?.keepRecentTurns ?? 6,
    keepRecentTokens,
    summaryMaxTokens,
    toolOutputMaxTokens,
    ...(context.summarizer ?? legacy?.summarizer
      ? { summarizer: context.summarizer ?? legacy?.summarizer }
      : {}),
    source,
  };
}

export function hasUsableContextBudget(policy: ResolvedContextPolicy): boolean {
  return policy.usableTokens !== undefined;
}

export function formatTokenEstimate(value: number | undefined): string {
  return value === undefined ? "unbounded" : String(value);
}

export function isCompactionCandidate(message: Message, threshold: number): boolean {
  if (message.role !== "tool") return false;
  return JSON.stringify(message.content).length / 4 > threshold;
}
