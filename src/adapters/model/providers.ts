import { TerminalRunError, type ModelCapabilities, type ModelPricing, type ModelProviderPort } from "../../contracts/index.js";
import { ANTHROPIC_PRESET_OUTPUT_TOKENS, AnthropicFetchAdapter, type AnthropicFetchOptions } from "./anthropic-fetch.js";
import { GoogleGeminiFetchAdapter, type GoogleGeminiFetchOptions } from "./google-fetch.js";
import { OpenAICompatibleFetchAdapter, type OpenAICompatibleFetchOptions } from "./openai-fetch.js";
import { OpenAIResponsesFetchAdapter, type OpenAIResponsesFetchOptions } from "./openai-responses-fetch.js";

export type ModelWireProtocol =
  | "openai-chat"
  | "openai-responses"
  | "anthropic-messages"
  | "google-gemini";

export interface ModelProviderPreset {
  id: string;
  name: string;
  protocol: ModelWireProtocol;
  defaultBaseUrl: string;
  apiKeyOptional?: boolean;
  authHeader?: string;
  authScheme?: string;
  includeUsageInStream?: boolean;
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  chatCompletionsPath?: string;
  messagesPath?: string;
  defaultHeaders?: Record<string, string>;
  capabilities?: ModelCapabilities;
  pricing?: ModelPricing;
}

export const BUILTIN_MODEL_PROVIDERS: Readonly<Record<string, ModelProviderPreset>> = {
  openai: {
    id: "openai",
    name: "OpenAI (Chat Completions)",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.openai.com/v1",
    capabilities: { contextWindow: 128_000, maxOutputTokens: 16_384, supportsTools: true, supportsStructuredOutput: true },
  },
  "openai-responses": {
    id: "openai-responses",
    name: "OpenAI (Responses API)",
    protocol: "openai-responses",
    defaultBaseUrl: "https://api.openai.com/v1",
  },
  openrouter: {
    id: "openrouter",
    name: "OpenRouter",
    protocol: "openai-chat",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
  },
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    protocol: "anthropic-messages",
    defaultBaseUrl: "https://api.anthropic.com",
    capabilities: { contextWindow: 200_000, maxOutputTokens: ANTHROPIC_PRESET_OUTPUT_TOKENS, supportsTools: true, supportsPromptCaching: true },
  },
  google: {
    id: "google",
    name: "Google Gemini",
    protocol: "google-gemini",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    capabilities: { contextWindow: 1_048_576, maxOutputTokens: 8_192, supportsTools: true, supportsStructuredOutput: true },
  },
  "google-openai": {
    id: "google-openai",
    name: "Google Gemini (OpenAI-compatible)",
    protocol: "openai-chat",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  },
  deepseek: {
    id: "deepseek",
    name: "DeepSeek",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.deepseek.com/v1",
  },
  opencode: {
    id: "opencode",
    name: "OpenCode Console (OpenAI Chat Completions)",
    protocol: "openai-chat",
    defaultBaseUrl: "https://opencode.ai/inference/openai/v1",
  },
  "opencode-responses": {
    id: "opencode-responses",
    name: "OpenCode Console (OpenAI Responses)",
    protocol: "openai-responses",
    defaultBaseUrl: "https://opencode.ai/inference/openai/v1",
  },
  "opencode-anthropic": {
    id: "opencode-anthropic",
    name: "OpenCode Console (Anthropic Messages)",
    protocol: "anthropic-messages",
    defaultBaseUrl: "https://opencode.ai/inference/anthropic",
    authHeader: "authorization",
    authScheme: "Bearer",
  },
  "opencode-google": {
    id: "opencode-google",
    name: "OpenCode Console (Google Gemini)",
    protocol: "google-gemini",
    defaultBaseUrl: "https://opencode.ai/inference/google/v1beta",
  },
  "opencode-go": {
    id: "opencode-go",
    name: "OpenCode Go (OpenAI Chat Completions)",
    protocol: "openai-chat",
    defaultBaseUrl: "https://opencode.ai/inference/go/openai/v1",
  },
  "opencode-go-responses": {
    id: "opencode-go-responses",
    name: "OpenCode Go (OpenAI Responses)",
    protocol: "openai-responses",
    defaultBaseUrl: "https://opencode.ai/inference/go/openai/v1",
  },
  "opencode-go-anthropic": {
    id: "opencode-go-anthropic",
    name: "OpenCode Go (Anthropic Messages)",
    protocol: "anthropic-messages",
    defaultBaseUrl: "https://opencode.ai/inference/go/anthropic",
    authHeader: "authorization",
    authScheme: "Bearer",
  },
  "opencode-go-google": {
    id: "opencode-go-google",
    name: "OpenCode Go (Google Gemini)",
    protocol: "google-gemini",
    defaultBaseUrl: "https://opencode.ai/inference/go/google/v1beta",
  },
  groq: {
    id: "groq",
    name: "Groq",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.groq.com/openai/v1",
  },
  together: {
    id: "together",
    name: "Together AI",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.together.xyz/v1",
  },
  fireworks: {
    id: "fireworks",
    name: "Fireworks AI",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.fireworks.ai/inference/v1",
  },
  mistral: {
    id: "mistral",
    name: "Mistral AI",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.mistral.ai/v1",
    includeUsageInStream: false,
  },
  xai: {
    id: "xai",
    name: "xAI (Grok)",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.x.ai/v1",
  },
  perplexity: {
    id: "perplexity",
    name: "Perplexity",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.perplexity.ai",
    includeUsageInStream: false,
  },
  cerebras: {
    id: "cerebras",
    name: "Cerebras",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.cerebras.ai/v1",
  },
  sambanova: {
    id: "sambanova",
    name: "SambaNova",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.sambanova.ai/v1",
  },
  moonshot: {
    id: "moonshot",
    name: "Moonshot AI (Kimi)",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.moonshot.ai/v1",
  },
  qwen: {
    id: "qwen",
    name: "Alibaba DashScope (Qwen)",
    protocol: "openai-chat",
    defaultBaseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  },
  zhipu: {
    id: "zhipu",
    name: "Zhipu AI (GLM)",
    protocol: "openai-chat",
    defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
  },
  minimax: {
    id: "minimax",
    name: "MiniMax",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.minimax.io/v1",
  },
  nvidia: {
    id: "nvidia",
    name: "NVIDIA NIM",
    protocol: "openai-chat",
    defaultBaseUrl: "https://integrate.api.nvidia.com/v1",
  },
  nebius: {
    id: "nebius",
    name: "Nebius AI Studio",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.studio.nebius.com/v1",
  },
  hyperbolic: {
    id: "hyperbolic",
    name: "Hyperbolic",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.hyperbolic.xyz/v1",
  },
  "azure-openai": {
    id: "azure-openai",
    name: "Azure OpenAI",
    protocol: "openai-chat",
    defaultBaseUrl: "https://YOUR_RESOURCE.openai.azure.com/openai/v1",
    authHeader: "api-key",
    authScheme: "",
  },
  ollama: {
    id: "ollama",
    name: "Ollama (Local)",
    protocol: "openai-chat",
    defaultBaseUrl: "http://127.0.0.1:11434/v1",
    apiKeyOptional: true,
  },
  vllm: {
    id: "vllm",
    name: "vLLM (Local)",
    protocol: "openai-chat",
    defaultBaseUrl: "http://127.0.0.1:8000/v1",
    apiKeyOptional: true,
  },
  lmstudio: {
    id: "lmstudio",
    name: "LM Studio (Local)",
    protocol: "openai-chat",
    defaultBaseUrl: "http://127.0.0.1:1234/v1",
    apiKeyOptional: true,
  },
  litellm: {
    id: "litellm",
    name: "LiteLLM Proxy",
    protocol: "openai-chat",
    defaultBaseUrl: "http://127.0.0.1:4000/v1",
    apiKeyOptional: true,
  },
};

export function getModelProviderPreset(providerId: string): ModelProviderPreset | undefined {
  return BUILTIN_MODEL_PROVIDERS[providerId];
}

export function listModelProviderPresets(): readonly ModelProviderPreset[] {
  return Object.values(BUILTIN_MODEL_PROVIDERS);
}

export interface CreateProviderModelAdapterOptions {
  provider: string | ModelProviderPreset;
  apiKey?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  queryParams?: Record<string, string>;
  fetchImpl?: typeof fetch;
  includeUsageInStream?: boolean;
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  authHeader?: string;
  authScheme?: string;
  apiKeyOptional?: boolean;
  anthropicVersion?: string;
}

function attachPresetMetadata(
  adapter: ModelProviderPort,
  preset: ModelProviderPreset,
): ModelProviderPort {
  if (preset.capabilities) {
    Object.defineProperty(adapter, "capabilities", {
      value: preset.capabilities,
      configurable: true,
      enumerable: false,
    });
  }
  if (preset.pricing) {
    Object.defineProperty(adapter, "pricing", {
      value: preset.pricing,
      configurable: true,
      enumerable: false,
    });
  }
  return adapter;
}

export function createProviderModelAdapter(
  options: CreateProviderModelAdapterOptions,
): ModelProviderPort {
  const preset =
    typeof options.provider === "string"
      ? BUILTIN_MODEL_PROVIDERS[options.provider]
      : options.provider;
  if (!preset) {
    throw new TerminalRunError(`Unknown built-in model provider preset "${String(options.provider)}"`);
  }

  const baseUrl = options.baseUrl ?? preset.defaultBaseUrl;
  const headers = { ...preset.defaultHeaders, ...options.headers };
  const apiKeyOptional = options.apiKeyOptional ?? preset.apiKeyOptional;
  const authHeader = options.authHeader ?? preset.authHeader;
  const authScheme = options.authScheme ?? preset.authScheme;

  if (preset.protocol === "anthropic-messages") {
    const cfg: AnthropicFetchOptions = {
      apiKey: options.apiKey,
      apiKeyOptional,
      baseUrl,
      messagesPath: preset.messagesPath,
      authHeader,
      authScheme,
      anthropicVersion: options.anthropicVersion,
      headers,
      fetchImpl: options.fetchImpl,
    };
    return attachPresetMetadata(new AnthropicFetchAdapter(cfg), preset);
  }

  if (preset.protocol === "google-gemini") {
    const cfg: GoogleGeminiFetchOptions = {
      apiKey: options.apiKey,
      apiKeyOptional,
      baseUrl,
      authHeader,
      headers,
      fetchImpl: options.fetchImpl,
    };
    return attachPresetMetadata(new GoogleGeminiFetchAdapter(cfg), preset);
  }

  if (preset.protocol === "openai-responses") {
    const cfg: OpenAIResponsesFetchOptions = {
      apiKey: options.apiKey,
      apiKeyOptional,
      baseUrl,
      headers,
      fetchImpl: options.fetchImpl,
    };
    return attachPresetMetadata(new OpenAIResponsesFetchAdapter(cfg), preset);
  }

  const cfg: OpenAICompatibleFetchOptions = {
    apiKey: options.apiKey,
    apiKeyOptional,
    baseUrl,
    chatCompletionsPath: preset.chatCompletionsPath,
    queryParams: options.queryParams,
    authHeader,
    authScheme,
    includeUsageInStream: options.includeUsageInStream ?? preset.includeUsageInStream,
    maxTokensField: options.maxTokensField ?? preset.maxTokensField,
    headers,
    fetchImpl: options.fetchImpl,
  };
  return attachPresetMetadata(new OpenAICompatibleFetchAdapter(cfg), preset);
}
