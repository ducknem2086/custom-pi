import type { ExtensionAPI, ExtensionContext, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const LOCAL_LLM_PROVIDER_ID = "llm-local";
const MANAGED_PROVIDERS = new Set(["llm-local", "llm-local-lmstudio"]);
const WIDGET_ID = "llm-local-metrics";
const STATUS_ID = "llm-local-status";
const DEFAULT_BASE_URL = "http://127.0.0.1:8080/v1";

const LOOPBACK_TIMEOUTS = {
  refresh: 1500,
  probe: 500,
  status: 350,
  setup: 5000,
};

const REMOTE_TIMEOUTS = {
  refresh: 8000,
  probe: 3000,
  status: 2500,
  setup: 8000,
};

const UNLOAD_TIMEOUT_MS = 10_000;
const MIN_API_KEY_LENGTH = 8;
const MAX_URL_LENGTH = 512;
const UNLOAD_ALL_LABEL_PREFIX = "■ Gỡ (Unload) tất cả model đang chạy nền";

const SENSITIVE_KEY_RE = /^(authorization|x-api-key|api[_-]?key|token|cookie|set-cookie|secret|password|llm_api_key)$/i;
const SENSITIVE_TEXT_PATTERNS = [
  /(authorization\s*[:=]\s*bearer\s+)[^\s"',;]+/gi,
  /(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-local-[A-Za-z0-9._~+/=-]{6,}\b/g,
  /\bsk-lm-[A-Za-z0-9:_-]{6,}\b/g,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
];

type PiModel = {
  id: string;
  name?: string;
  context_length?: number;
  max_context_length?: number;
  max_model_len?: number;
  max_context?: number;
  mode?: string;
  meta?: { n_ctx?: number; slots?: number };
};

type ManifestProvider = {
  id: string;
  source?: string;
  name?: string;
  base_url: string;
  root_url?: string;
  online?: boolean;
  models?: PiModel[];
};

type BridgeManifest = {
  version?: number;
  updated_at?: string;
  active_providers?: ManifestProvider[];
};

type LocalEnvConfig = {
  LLM_LOCAL_BASE_URL: string;
  LLM_ALLOW_ORIGIN: string;
  LLM_API_KEY: string;
};

type Usage = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
};

type Telemetry = {
  request_id?: string;
  request_duration_ms?: number | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  cached_tokens?: number | null;
  prefill_tps?: number | null;
  output_tps?: number | null;
  model?: string | null;
  context?: number | null;
  native_cache_tokens?: number | null;
};

type HealthOffload = {
  mode?: string | null;
  gpu_layers?: string | number | null;
  cpu_expert_layers?: number[];
  offload_ratio?: number | null;
  gpu_mib?: number | null;
  context?: number | null;
};

type CatalogState = "live" | "stale" | "offline";
type TelemetryState = "pending" | "matched" | "unmatched" | "no telemetry";

type ProviderRuntime = {
  spec: ManifestProvider;
  catalog: PiModel[];
  state: CatalogState;
};

type EndpointProbeResult = {
  ok: boolean;
  latencyMs: number;
  models: PiModel[];
  activeModels: string[];
  error?: string;
};

let atomicWriteSeq = 0;

function stripBom(raw: string): string {
  return raw.replace(/^\uFEFF/, "");
}

function truncateLine(text: string, width: number): string {
  if (!Number.isFinite(width) || width <= 0) return "";
  if (text.length <= width) return text;
  if (width === 1) return "…";
  return `${text.slice(0, width - 1)}…`;
}

function resolveAgentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (configured) {
    if (configured === "~") return os.homedir();
    if (configured.startsWith("~/") || configured.startsWith("~\\")) {
      return path.join(os.homedir(), configured.slice(2));
    }
    return path.resolve(configured);
  }
  return path.join(os.homedir(), ".pi", "agent");
}

function redactText(text: string, extraSecret?: string): string {
  let out = text;
  if (extraSecret && extraSecret.length >= 6) {
    out = out.split(extraSecret).join("[REDACTED]");
  }
  for (const re of SENSITIVE_TEXT_PATTERNS) {
    out = out.replace(re, (_, prefix?: string) => (prefix ? `${prefix}[REDACTED]` : "[REDACTED]"));
  }
  return out;
}

export function redactValue(value: unknown, seen = new WeakSet<object>(), extraSecret?: string): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactText(value, extraSecret);
  if (typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, seen, extraSecret));
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_KEY_RE.test(key) ? "[REDACTED]" : redactValue(val, seen, extraSecret);
  }
  return out;
}

function maskApiKey(key: string): string {
  if (!key) return "(không có)";
  if (key.length <= 8) return "*".repeat(key.length);
  return `${key.slice(0, 4)}****${key.slice(-4)}`;
}

/**
 * Escape literal values passed to Pi's ProviderConfigInput (`apiKey`, `headers`).
 * Pi's `resolve-config-value` treats a leading `!` as a shell command and `$VAR`
 * as an environment variable interpolation unless escaped as `$!` and `$$`.
 */
function escapePiConfigLiteral(raw: string): string {
  const escapedDollars = raw.replace(/\$/g, "$$$$");
  return escapedDollars.startsWith("!") ? `$!${escapedDollars.slice(1)}` : escapedDollars;
}

function normalizeBaseUrl(raw: string): string {
  const clean = raw.trim().replace(/\/+$/, "");
  return clean.endsWith("/v1") ? clean : `${clean}/v1`;
}

function rootFromBase(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (!["http:", "https:"].includes(parsed.protocol)) return false;
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

function timeoutsForUrl(url: string) {
  return isLoopbackUrl(url) ? LOOPBACK_TIMEOUTS : REMOTE_TIMEOUTS;
}

function parseStrictBaseUrl(raw: unknown): { rootUrl: string; baseUrl: string; origin: string } {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("Thiếu trường bắt buộc LLM_LOCAL_BASE_URL.");
  }
  const value = raw.trim();
  if (value.length > MAX_URL_LENGTH) {
    throw new Error("LLM_LOCAL_BASE_URL quá dài.");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("LLM_LOCAL_BASE_URL không phải URL hợp lệ.");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new Error("LLM_LOCAL_BASE_URL phải sử dụng giao thức http:// hoặc https://.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("LLM_LOCAL_BASE_URL không được nhúng username/password.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("LLM_LOCAL_BASE_URL không được chứa query string hoặc fragment.");
  }
  const rootUrl = rootFromBase(value);
  const baseUrl = normalizeBaseUrl(rootUrl);
  return { rootUrl, baseUrl, origin: parsed.origin };
}

function parseStrictOrigin(raw: unknown, fallbackOrigin: string): string {
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) {
    return fallbackOrigin;
  }
  if (typeof raw !== "string") {
    throw new Error("LLM_ALLOW_ORIGIN phải là chuỗi URL origin hợp lệ.");
  }
  const value = raw.trim().replace(/\/+$/, "");
  if (value.length > MAX_URL_LENGTH) {
    throw new Error("LLM_ALLOW_ORIGIN quá dài.");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("LLM_ALLOW_ORIGIN không phải URL origin hợp lệ.");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new Error("LLM_ALLOW_ORIGIN phải sử dụng giao thức http:// hoặc https://.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("LLM_ALLOW_ORIGIN không được nhúng username/password.");
  }
  if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    throw new Error("LLM_ALLOW_ORIGIN chỉ được chứa origin (scheme://host[:port]), không chứa đường dẫn.");
  }
  return parsed.origin;
}

function parseSetupJsonPayload(rawInput: string): { env: LocalEnvConfig; rootUrl: string; baseUrl: string } {
  let text = stripBom(rawInput).trim();
  const fenceMatch = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("JSON không hợp lệ. Vui lòng dán đúng object JSON chứa LLM_LOCAL_BASE_URL và LLM_API_KEY.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Đầu vào phải là một JSON object key-value.");
  }
  const obj = parsed as Record<string, unknown>;
  const rawBase = obj.LLM_LOCAL_BASE_URL ?? obj.base_url;
  const rawOrigin = obj.LLM_ALLOW_ORIGIN ?? obj.allow_origin;
  const rawKey = obj.LLM_API_KEY ?? obj.api_key;

  const { rootUrl, baseUrl, origin: derivedOrigin } = parseStrictBaseUrl(rawBase);
  const allowOrigin = parseStrictOrigin(rawOrigin, derivedOrigin);

  if (typeof rawKey !== "string" || !rawKey.trim()) {
    throw new Error("Thiếu trường bắt buộc LLM_API_KEY.");
  }
  const apiKey = rawKey.trim();
  if (apiKey.length < MIN_API_KEY_LENGTH) {
    throw new Error(`LLM_API_KEY phải có ít nhất ${MIN_API_KEY_LENGTH} ký tự.`);
  }
  if (/[\s\r\n\0-\x1f\x7f]/.test(apiKey)) {
    throw new Error("LLM_API_KEY không được chứa khoảng trắng hoặc ký tự điều khiển.");
  }

  return {
    env: {
      LLM_LOCAL_BASE_URL: rootUrl,
      LLM_ALLOW_ORIGIN: allowOrigin,
      LLM_API_KEY: apiKey,
    },
    rootUrl,
    baseUrl,
  };
}

async function writeJsonAtomic(filePath: string, data: unknown, mode?: number): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${++atomicWriteSeq}.tmp`;
  await writeFile(tmpPath, serialized, mode ? { encoding: "utf8", mode } : { encoding: "utf8" });
  await rename(tmpPath, filePath);
}

async function readLocalEnvConfig(agentDir: string): Promise<LocalEnvConfig> {
  const envPath = path.join(agentDir, "llm-local-env.json");
  let fromFile: Partial<LocalEnvConfig> = {};
  try {
    const raw = stripBom(await readFile(envPath, "utf8"));
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      fromFile = {
        LLM_LOCAL_BASE_URL: typeof parsed.LLM_LOCAL_BASE_URL === "string" ? parsed.LLM_LOCAL_BASE_URL.trim() : "",
        LLM_ALLOW_ORIGIN: typeof parsed.LLM_ALLOW_ORIGIN === "string" ? parsed.LLM_ALLOW_ORIGIN.trim() : "",
        LLM_API_KEY: typeof parsed.LLM_API_KEY === "string" ? parsed.LLM_API_KEY.trim() : "",
      };
    }
  } catch {
    // Optional env file; absent on fresh local machines.
  }

  const baseRaw = process.env.LLM_LOCAL_BASE_URL?.trim() || fromFile.LLM_LOCAL_BASE_URL || "";
  const originRaw = process.env.LLM_ALLOW_ORIGIN?.trim() || fromFile.LLM_ALLOW_ORIGIN || "";
  const keyRaw = process.env.LLM_API_KEY?.trim() || fromFile.LLM_API_KEY || "";

  const baseUrl = baseRaw ? rootFromBase(baseRaw) : "";
  let allowOrigin = originRaw.replace(/\/+$/, "");
  if (!allowOrigin && baseUrl && (keyRaw || !isLoopbackUrl(baseUrl))) {
    try {
      allowOrigin = new URL(baseUrl).origin;
    } catch {
      allowOrigin = "";
    }
  }

  return {
    LLM_LOCAL_BASE_URL: baseUrl,
    LLM_ALLOW_ORIGIN: allowOrigin,
    LLM_API_KEY: keyRaw,
  };
}

async function updatePiDefaultModelSettings(agentDir: string, providerId: string, modelId: string): Promise<void> {
  const settingsPath = path.join(agentDir, "settings.json");
  let settings: Record<string, unknown> = {};
  try {
    const raw = stripBom(await readFile(settingsPath, "utf8"));
    if (raw.trim()) {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("settings.json không phải JSON object hợp lệ.");
      }
      settings = parsed as Record<string, unknown>;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      throw error;
    }
  }

  settings.defaultProvider = providerId;
  settings.defaultModel = modelId;

  if (Array.isArray(settings.enabledModels) && settings.enabledModels.length > 0) {
    const wildcard = `${providerId}/*`;
    const exact = `${providerId}/${modelId}`;
    const hasMatch = settings.enabledModels.some(
      (entry) => typeof entry === "string" && (entry === "*" || entry === wildcard || entry === exact),
    );
    if (!hasMatch) {
      settings.enabledModels = [...settings.enabledModels, wildcard];
    }
  }

  await writeJsonAtomic(settingsPath, settings);
}

function buildLocalLlmHeaders(envCfg: LocalEnvConfig, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (envCfg.LLM_API_KEY) {
    headers.Authorization = `Bearer ${envCfg.LLM_API_KEY}`;
  }
  if (envCfg.LLM_ALLOW_ORIGIN) {
    headers.Origin = envCfg.LLM_ALLOW_ORIGIN;
  }
  return { ...headers, ...extra };
}

function timeoutSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const abort = () => controller.abort(parent?.reason);
  controller.signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", abort);
    },
    { once: true },
  );
  if (parent?.aborted) controller.abort(parent.reason);
  else parent?.addEventListener("abort", abort, { once: true });
  return controller.signal;
}

function contextWindow(model: PiModel): number {
  const value = model.context_length ?? model.max_context_length ?? model.max_model_len ?? model.meta?.n_ctx;
  return typeof value === "number" && Number.isFinite(value) && value >= 512 ? Math.floor(value) : 8192;
}

function mapModels(models: PiModel[]): ProviderModelConfig[] {
  return models.map((model) => {
    const context = contextWindow(model);
    return {
      id: model.id,
      name: model.name || model.id,
      reasoning: false,
      input: ["text"] as const,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: context,
      maxTokens: Math.max(1, context - 1),
    };
  });
}

function defaultFallbackProviders(envCfg: LocalEnvConfig): ManifestProvider[] {
  const baseUrl = normalizeBaseUrl(envCfg.LLM_LOCAL_BASE_URL || DEFAULT_BASE_URL);
  return [
    {
      id: LOCAL_LLM_PROVIDER_ID,
      source: "local-llm",
      name: "local-llm",
      base_url: baseUrl,
      root_url: rootFromBase(baseUrl),
      online: true,
      models: [],
    },
  ];
}

async function readBridgeManifest(
  agentDir: string,
  envCfg: LocalEnvConfig,
): Promise<{ exists: boolean; providers: ManifestProvider[] }> {
  const manifestPath = path.join(agentDir, "llm-local-bridge.json");
  try {
    const raw = stripBom(await readFile(manifestPath, "utf8"));
    const parsed = JSON.parse(raw) as BridgeManifest;
    if (!parsed || !Array.isArray(parsed.active_providers)) {
      return { exists: true, providers: envCfg.LLM_LOCAL_BASE_URL ? defaultFallbackProviders(envCfg) : [] };
    }
    const envBase = envCfg.LLM_LOCAL_BASE_URL ? normalizeBaseUrl(envCfg.LLM_LOCAL_BASE_URL) : "";
    const envRoot = envBase ? rootFromBase(envBase) : "";
    const providers: ManifestProvider[] = [];
    let hasLocalLlm = false;

    for (const item of parsed.active_providers) {
      if (!item || typeof item.id !== "string" || !MANAGED_PROVIDERS.has(item.id)) continue;
      if (typeof item.base_url !== "string" || !item.base_url.trim()) continue;
      const isLocal = item.id === LOCAL_LLM_PROVIDER_ID;
      if (isLocal) hasLocalLlm = true;
      const effectiveBase = isLocal && envBase ? envBase : normalizeBaseUrl(item.base_url);
      const effectiveRoot = isLocal && envRoot
        ? envRoot
        : item.root_url
          ? item.root_url.replace(/\/+$/, "")
          : rootFromBase(effectiveBase);
      providers.push({
        id: item.id,
        source: item.source,
        name: item.name || item.id,
        base_url: effectiveBase,
        root_url: effectiveRoot,
        online: item.online !== false,
        models: Array.isArray(item.models)
          ? item.models.filter((m) => typeof m?.id === "string" && m.id.length > 0)
          : [],
      });
    }

    if (!hasLocalLlm && envBase) {
      providers.unshift({
        id: LOCAL_LLM_PROVIDER_ID,
        source: "local-llm",
        name: "local-llm",
        base_url: envBase,
        root_url: envRoot,
        online: true,
        models: [],
      });
    }

    return { exists: true, providers };
  } catch {
    return { exists: false, providers: defaultFallbackProviders(envCfg) };
  }
}

async function parseJsonResponse(res: Response, endpointLabel: string): Promise<any> {
  const raw = await res.text();
  const contentType = (res.headers?.get?.("content-type") || "").toLowerCase();
  if (contentType.includes("text/html") || /^\s*</.test(raw)) {
    throw new Error(`${endpointLabel} trả về HTML thay vì JSON (kiểm tra lại URL Tunnel hoặc trang xác thực trung gian).`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${endpointLabel} trả về phản hồi không phải JSON hợp lệ.`);
  }
}

function formatHttpProbeError(status: number, url: string): string {
  if (status === 401) {
    return "Xác thực thất bại (HTTP 401): LLM_API_KEY không hợp lệ hoặc không khớp server.";
  }
  if (status === 403) {
    return "Bị từ chối truy cập (HTTP 403): LLM_ALLOW_ORIGIN không nằm trong danh sách cho phép hoặc endpoint chưa bật Remote Access.";
  }
  return `Kết nối tới ${url} thất bại (HTTP ${status}).`;
}

function extractActiveModelsFromHealth(payload: any): string[] {
  const active: string[] = [];
  if (Array.isArray(payload?.loaded_models)) {
    for (const entry of payload.loaded_models) {
      const id = typeof entry?.model === "string" ? entry.model : typeof entry?.id === "string" ? entry.id : "";
      if (id && !active.includes(id)) active.push(id);
    }
  }
  if (payload?.loaded && typeof payload?.model === "string" && payload.model && !active.includes(payload.model)) {
    active.push(payload.model);
  }
  return active;
}

async function probeLocalEndpoint(
  rootUrl: string,
  baseUrl: string,
  envCfg: LocalEnvConfig,
  timeoutMs: number,
  requireModels: boolean,
): Promise<EndpointProbeResult> {
  const started = performance.now();
  const headers = buildLocalLlmHeaders(envCfg);
  try {
    const [healthRes, modelsRes] = await Promise.all([
      fetch(`${rootUrl}/health`, { signal: timeoutSignal(undefined, timeoutMs), headers }),
      fetch(`${baseUrl}/models`, { signal: timeoutSignal(undefined, timeoutMs), headers }),
    ]);

    if (!healthRes.ok) {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        models: [],
        activeModels: [],
        error: formatHttpProbeError(healthRes.status, `${rootUrl}/health`),
      };
    }
    if (!modelsRes.ok) {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        models: [],
        activeModels: [],
        error: formatHttpProbeError(modelsRes.status, `${baseUrl}/models`),
      };
    }

    const healthJson = await parseJsonResponse(healthRes, `${rootUrl}/health`);
    const modelsJson = await parseJsonResponse(modelsRes, `${baseUrl}/models`);
    const rawList = Array.isArray(modelsJson?.data)
      ? modelsJson.data
      : Array.isArray(modelsJson?.models)
        ? modelsJson.models
        : null;
    if (!rawList) {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        models: [],
        activeModels: [],
        error: `${baseUrl}/models không trả về danh sách model OpenAI hợp lệ.`,
      };
    }

    const models: PiModel[] = rawList
      .filter((m: any) => typeof m?.id === "string" && m.id.length > 0)
      .map((m: any) => ({
        id: m.id,
        name: typeof m.name === "string" && m.name ? m.name : m.id,
        context_length: contextWindow(m),
      }));

    const activeModels = extractActiveModelsFromHealth(healthJson);
    const latencyMs = Math.round(performance.now() - started);

    if (requireModels && models.length === 0) {
      return {
        ok: false,
        latencyMs,
        models: [],
        activeModels,
        error: `Kết nối thành công tới ${rootUrl} nhưng /v1/models không có model GGUF nào khả dụng.`,
      };
    }

    return { ok: true, latencyMs, models, activeModels };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - started),
      models: [],
      activeModels: [],
      error: `Không thể kết nối tới ${rootUrl}: ${message}`,
    };
  }
}

async function fetchProviderModels(
  spec: ManifestProvider,
  envCfg: LocalEnvConfig,
  signal?: AbortSignal,
): Promise<PiModel[]> {
  const root = spec.root_url || rootFromBase(spec.base_url);
  const timeoutMs = timeoutsForUrl(root).refresh;
  const headers = spec.id === LOCAL_LLM_PROVIDER_ID ? buildLocalLlmHeaders(envCfg) : { Accept: "application/json" };
  const response = await fetch(`${spec.base_url}/models`, {
    signal: timeoutSignal(signal, timeoutMs),
    headers,
  });
  if (!response.ok) throw new Error(`${spec.id} model listing failed (${response.status})`);
  const payload = (await response.json()) as { data?: PiModel[]; models?: PiModel[] };
  const list = Array.isArray(payload.data)
    ? payload.data
    : Array.isArray(payload.models)
      ? payload.models
      : null;
  if (!list) throw new Error(`${spec.id} returned an invalid model listing`);
  const manifestCtxMap = new Map((spec.models || []).map((m) => [m.id, m]));
  return list
    .filter((model) => typeof model?.id === "string" && model.id.length > 0)
    .map((model) => {
      const fromManifest = manifestCtxMap.get(model.id);
      return {
        ...fromManifest,
        ...model,
        context_length: model.context_length ?? fromManifest?.context_length,
      };
    });
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function formatCount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "?";
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return `${Math.round(value)}`;
}

function formatCtxShort(ctx: number): string {
  if (ctx >= 1024 && ctx % 1024 === 0) return `${ctx / 1024}k`;
  if (ctx >= 1000) return `${(ctx / 1000).toFixed(1)}k`;
  return String(ctx);
}

function formatRate(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? "?" : value.toFixed(1);
}

function contextText(ctx: ExtensionContext): string {
  const usage = ctx.getContextUsage?.();
  const tokens = numberOrNull(usage?.tokens);
  const window = numberOrNull(ctx.model?.contextWindow) ?? numberOrNull(usage?.contextWindow);
  if (tokens == null || window == null) return "?";
  const percent = usage?.percent == null ? "" : ` (${Math.round(usage.percent)}%)`;
  return `${formatCount(tokens)}/${formatCount(window)}${percent}`;
}

function statusLabel(state: CatalogState): string {
  if (state === "live") return "online";
  if (state === "stale") return "stale catalog";
  return state;
}

function renderLines(
  ctx: ExtensionContext,
  telemetry: Telemetry | null,
  usage: Usage | null,
  taskMs: number | null,
  running: boolean,
  state: string,
  width: number,
): string[] {
  const model = telemetry?.model || ctx.model?.name || ctx.model?.id || "?";
  const task = running ? "running" : taskMs == null ? "?" : `${(taskMs / 1000).toFixed(1)} s`;
  const input = usage?.input ?? telemetry?.input_tokens ?? null;
  const output = usage?.output ?? telemetry?.output_tokens ?? null;
  const cached = usage?.cacheRead ?? telemetry?.cached_tokens ?? null;
  const first = `llm-local [${state}] ${model}  out ${formatRate(telemetry?.output_tps)} t/s  prefill ${formatRate(telemetry?.prefill_tps)} t/s  Pi ctx ${contextText(ctx)}  task ${task}`;
  const second = `tokens i/o/cached ${formatCount(input)}/${formatCount(output)}/${formatCount(cached)}`;
  if (width >= 72) {
    return [truncateLine(first, width), truncateLine(second, width)];
  }
  return [
    truncateLine(`llm-local [${state}] ${model}`, width),
    truncateLine(`out ${formatRate(telemetry?.output_tps)} t/s  prefill ${formatRate(telemetry?.prefill_tps)} t/s  Pi ctx ${contextText(ctx)}`, width),
    truncateLine(`${second}  task ${task}`, width),
  ];
}

function requestIdHeader(headers: unknown): string | undefined {
  if (headers && typeof (headers as { get?: unknown }).get === "function") {
    const value = (headers as { get(name: string): unknown }).get("x-llm-local-request-id");
    return typeof value === "string" && value ? value : undefined;
  }
  if (!headers || typeof headers !== "object") return undefined;
  const record = headers as Record<string, unknown>;
  const value = record["x-llm-local-request-id"] ?? record["X-LLM-Local-Request-Id"];
  return typeof value === "string" && value ? value : undefined;
}

function sessionIdOf(ctx: ExtensionContext): string {
  const sm = ctx.sessionManager as unknown as { getSessionId?: () => string; sessionId?: string } | undefined;
  return sm?.getSessionId?.() || sm?.sessionId || "default";
}

function isManagedProvider(providerId: string | undefined): providerId is string {
  return typeof providerId === "string" && MANAGED_PROVIDERS.has(providerId);
}

function monitorUnloadEndpoint(): string {
  const raw = process.env.MONITOR_URL?.trim();
  if (raw && isLoopbackUrl(raw)) {
    return `${raw.replace(/\/+$/, "")}/api/model-manager/unload`;
  }
  const port = Number(process.env.MONITOR_PORT || 1111);
  const safePort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 1111;
  return `http://127.0.0.1:${safePort}/api/model-manager/unload`;
}

async function probeLoadedModelsForProvider(
  spec: ManifestProvider,
  envCfg: LocalEnvConfig,
): Promise<Map<string, "active" | "loading">> {
  const map = new Map<string, "active" | "loading">();
  const root = spec.root_url || rootFromBase(spec.base_url);
  if (spec.id === LOCAL_LLM_PROVIDER_ID) {
    if (!isValidHttpUrl(root)) return map;
    try {
      const res = await fetch(`${root}/health`, {
        signal: timeoutSignal(undefined, timeoutsForUrl(root).probe),
        headers: buildLocalLlmHeaders(envCfg),
      });
      if (!res.ok) return map;
      const payload = (await res.json()) as {
        loaded?: boolean;
        model?: string | null;
        status?: string;
        pending_model?: string | null;
        loaded_models?: Array<{ model?: string; id?: string }>;
      };
      for (const id of extractActiveModelsFromHealth(payload)) {
        map.set(id, "active");
      }
      if (
        (payload.status === "loading" || payload.status === "tuning") &&
        typeof (payload.pending_model || payload.model) === "string" &&
        (payload.pending_model || payload.model)
      ) {
        const pendingId = String(payload.pending_model || payload.model);
        if (!map.has(pendingId)) map.set(pendingId, "loading");
      }
    } catch {
      // Best-effort runtime probe; fall back to empty active map.
    }
    return map;
  }

  // LM Studio remains strictly loopback-only
  if (!isLoopbackUrl(root)) return map;
  try {
    if (spec.id === "llm-local-lmstudio") {
      const res = await fetch(`${root}/api/v0/models`, {
        signal: timeoutSignal(undefined, LOOPBACK_TIMEOUTS.probe),
        headers: { Accept: "application/json" },
      });
      if (!res.ok) return map;
      const payload = (await res.json()) as { data?: Array<{ id?: string; modelKey?: string; identifier?: string; state?: string }> };
      for (const item of Array.isArray(payload.data) ? payload.data : []) {
        if (item?.state !== "loaded") continue;
        for (const k of [item.id, item.modelKey, item.identifier]) {
          if (typeof k === "string" && k.trim()) map.set(k.trim(), "active");
        }
      }
    }
  } catch {
    // Best-effort runtime probe; fall back to empty active map.
  }
  return map;
}

async function unloadProviderModel(spec: ManifestProvider, envCfg: LocalEnvConfig, modelId?: string): Promise<void> {
  const root = spec.root_url || rootFromBase(spec.base_url);
  if (spec.id === LOCAL_LLM_PROVIDER_ID) {
    if (!isValidHttpUrl(root)) {
      throw new Error(`Invalid endpoint URL for ${spec.id}`);
    }
    const res = await fetch(`${root}/api/control/unload`, {
      method: "POST",
      headers: buildLocalLlmHeaders(envCfg, { "Content-Type": "application/json" }),
      body: JSON.stringify({ model: modelId || null }),
      signal: timeoutSignal(undefined, UNLOAD_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`local-llm unload failed (HTTP ${res.status})`);
    return;
  }

  if (!isLoopbackUrl(root)) {
    throw new Error(`Refused non-loopback endpoint for ${spec.id}`);
  }
  const url = monitorUnloadEndpoint();
  const res = await fetch(url, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "lm-studio", model: modelId || "" }),
    signal: timeoutSignal(undefined, UNLOAD_TIMEOUT_MS),
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body?.error) msg = body.error;
    } catch {
      // ignore non-json error body
    }
    throw new Error(`LM Studio unload failed (${msg})`);
  }
}

function formatChoiceLabel(providerName: string, model: PiModel, activeState?: "active" | "loading"): string {
  const suffix = activeState === "active" ? " ● active" : activeState === "loading" ? " ◐ loading" : "";
  return `[${providerName}] ${model.id} (${formatCtxShort(contextWindow(model))})${suffix}`;
}

export default async function (pi: ExtensionAPI) {
  const runtimes = new Map<string, ProviderRuntime>();
  let localEnv: LocalEnvConfig = { LLM_LOCAL_BASE_URL: "", LLM_ALLOW_ORIGIN: "", LLM_API_KEY: "" };
  let telemetry: Telemetry | null = null;
  let usage: Usage | null = null;
  let providerError: string | null = null;
  let telemetryState: TelemetryState = "pending";
  let taskStart: number | null = null;
  let taskMs: number | null = null;
  let taskTurns = 0;
  let taskId: string | null = null;
  let running = false;
  let generation = 0;
  let requestId: string | undefined;
  let requestStart: number | null = null;
  let pendingRequestPayload: unknown = null;
  let lastHttpStatus: number | null = null;
  let statusAbortController: AbortController | undefined;
  const toolStartTimes = new Map<string, number>();
  let writeSeq = 0;
  let usageWriteQueue: Promise<void> = Promise.resolve();
  let stateWriteQueue: Promise<void> = Promise.resolve();

  const redactWithSecret = (value: unknown): unknown => redactValue(value, new WeakSet<object>(), localEnv.LLM_API_KEY);

  // Best-effort serialized async disk writers — NEVER throw or block Pi chat flow
  const appendUsageRecord = (record: Record<string, unknown>): void => {
    const ts = typeof record.timestamp === "string" ? record.timestamp : new Date().toISOString();
    const line = `${JSON.stringify({ ...record, timestamp: ts })}\n`;
    const agentDir = resolveAgentDir();
    usageWriteQueue = usageWriteQueue.then(async () => {
      try {
        const usageDir = path.join(agentDir, "llm-local-usage");
        await mkdir(usageDir, { recursive: true });
        const filePath = path.join(usageDir, `${ts.slice(0, 10)}.jsonl`);
        await appendFile(filePath, line, "utf8");
      } catch {
        // Best-effort tracking only.
      }
    });
  };

  const writeLiveState = (ctx: ExtensionContext, status: "running" | "idle" | "offline"): void => {
    const agentDir = resolveAgentDir();
    const ctxUsage = ctx.getContextUsage?.();
    const managed = isManagedProvider(ctx.model?.provider);
    const payload = {
      provider: managed ? ctx.model?.provider : null,
      model: managed ? ctx.model?.id ?? null : null,
      status: managed ? status : "offline",
      context_used: numberOrNull(ctxUsage?.tokens),
      context_window: numberOrNull(ctx.model?.contextWindow) ?? numberOrNull(ctxUsage?.contextWindow),
      context_percent: numberOrNull(ctxUsage?.percent),
      prefill_tps: telemetry?.prefill_tps ?? null,
      output_tps: telemetry?.output_tps ?? null,
      updated_at: new Date().toISOString(),
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    const seq = ++writeSeq;
    stateWriteQueue = stateWriteQueue.then(async () => {
      try {
        await mkdir(agentDir, { recursive: true });
        const statePath = path.join(agentDir, "llm-local-state.json");
        const tmpPath = `${statePath}.${process.pid}.${Date.now()}.${seq}.tmp`;
        await writeFile(tmpPath, serialized, "utf8");
        await rename(tmpPath, statePath);
      } catch {
        // Best-effort live state only.
      }
    });
  };

  const localLlmRootUrl = (): string => {
    const rt = runtimes.get(LOCAL_LLM_PROVIDER_ID);
    if (rt?.spec.root_url) return rt.spec.root_url;
    const base = normalizeBaseUrl(localEnv.LLM_LOCAL_BASE_URL || DEFAULT_BASE_URL);
    return rootFromBase(base);
  };

  async function fetchTelemetry(reqId: string | undefined, parentSignal?: AbortSignal): Promise<Telemetry | null> {
    const root = localLlmRootUrl();
    const signal = timeoutSignal(parentSignal, timeoutsForUrl(root).status);
    const endpointPath = reqId ? `/api/telemetry/${encodeURIComponent(reqId)}` : "/health";
    const response = await fetch(`${root}${endpointPath}`, {
      signal,
      headers: buildLocalLlmHeaders(localEnv),
    });
    if (!response.ok) throw new Error(`llm-local status failed (${response.status})`);
    const payload = (await response.json()) as { telemetry?: Telemetry } & Telemetry;
    if (reqId) return typeof payload.request_id === "string" ? payload : null;
    return payload.telemetry || null;
  }

  async function fetchHealthOffload(): Promise<{ offload: HealthOffload; telemetry: Telemetry | null } | null> {
    try {
      const root = localLlmRootUrl();
      const response = await fetch(`${root}/health`, {
        signal: timeoutSignal(undefined, timeoutsForUrl(root).status),
        headers: buildLocalLlmHeaders(localEnv),
      });
      if (!response.ok) return null;
      const payload = (await response.json()) as {
        mode?: string;
        context?: number;
        profile?: {
          mode?: string;
          ctx?: number;
          gpu_layers?: string | number;
          cpu_expert_layers?: number[];
          gpu_mib?: number;
        };
        telemetry?: Telemetry;
      };
      const profile = payload.profile || {};
      const cpuExperts = Array.isArray(profile.cpu_expert_layers) ? profile.cpu_expert_layers : [];
      let offloadRatio: number | null = null;
      if (profile.mode === "gpu") offloadRatio = 1;
      else if (profile.mode === "ram") offloadRatio = 0;
      else if (profile.gpu_layers === "all" && cpuExperts.length === 0) offloadRatio = 1;
      return {
        offload: {
          mode: profile.mode ?? payload.mode ?? null,
          gpu_layers: profile.gpu_layers ?? null,
          cpu_expert_layers: cpuExperts,
          offload_ratio: offloadRatio,
          gpu_mib: numberOrNull(profile.gpu_mib),
          context: numberOrNull(profile.ctx) ?? numberOrNull(payload.context),
        },
        telemetry: payload.telemetry || null,
      };
    } catch {
      return null;
    }
  }

  async function refreshProvider(providerId: string, signal?: AbortSignal): Promise<ProviderModelConfig[]> {
    const rt = runtimes.get(providerId);
    if (!rt) return [];
    try {
      const liveModels = await fetchProviderModels(rt.spec, localEnv, signal);
      rt.catalog = liveModels;
      rt.state = "live";
      return mapModels(liveModels);
    } catch (error) {
      if (signal?.aborted) throw error;
      rt.state = rt.catalog.length ? "stale" : "offline";
      return mapModels(rt.catalog);
    }
  }

  async function syncProvidersFromManifest(): Promise<{ exists: boolean; providers: ManifestProvider[] }> {
    const agentDir = resolveAgentDir();
    localEnv = await readLocalEnvConfig(agentDir);
    const manifest = await readBridgeManifest(agentDir, localEnv);
    const nextIds = new Set(manifest.providers.map((p) => p.id));

    for (const oldId of [...runtimes.keys()]) {
      if (!nextIds.has(oldId)) {
        runtimes.delete(oldId);
        pi.unregisterProvider?.(oldId);
      }
    }

    for (const spec of manifest.providers) {
      const prev = runtimes.get(spec.id);
      const initialModels = spec.models?.length ? spec.models : (prev?.catalog || []);
      const runtime: ProviderRuntime = {
        spec,
        catalog: initialModels,
        state: spec.online === false ? (initialModels.length ? "stale" : "offline") : (prev?.state || "live"),
      };
      runtimes.set(spec.id, runtime);

      const isLocalLlm = spec.id === LOCAL_LLM_PROVIDER_ID;
      const apiKey = isLocalLlm && localEnv.LLM_API_KEY
        ? escapePiConfigLiteral(localEnv.LLM_API_KEY)
        : "local";
      const headers = isLocalLlm && localEnv.LLM_ALLOW_ORIGIN
        ? { Origin: escapePiConfigLiteral(localEnv.LLM_ALLOW_ORIGIN) }
        : undefined;

      pi.registerProvider(spec.id, {
        name: spec.name || spec.id,
        baseUrl: spec.base_url,
        apiKey,
        ...(headers ? { headers } : {}),
        api: "openai-completions",
        models: mapModels(initialModels),
        refreshModels: async ({ signal }) => refreshProvider(spec.id, signal),
      });
    }

    return manifest;
  }

  // Async startup registration so `pi --list-models`, idle `pi`, and `/new` see cached models immediately
  await syncProvidersFromManifest();

  const cancelStatus = () => {
    statusAbortController?.abort();
    statusAbortController = undefined;
  };

  const clearWidget = (ctx: ExtensionContext) => {
    if (ctx.mode === "tui") ctx.ui.setWidget(WIDGET_ID, undefined);
    ctx.ui.setStatus(STATUS_ID, undefined);
  };

  const render = (ctx: ExtensionContext) => {
    const providerId = ctx.model?.provider;
    if (!isManagedProvider(providerId)) {
      clearWidget(ctx);
      return;
    }
    const rt = runtimes.get(providerId);
    const catState: CatalogState = rt?.state || "live";
    const state = providerError
      ? "inference error"
      : telemetryState === "no telemetry" && telemetry == null && providerId === LOCAL_LLM_PROVIDER_ID
        ? "no telemetry"
        : telemetryState === "unmatched" && providerId === LOCAL_LLM_PROVIDER_ID
          ? "unmatched"
          : statusLabel(catState);
    const label = rt?.spec.name || providerId;
    const status = running
      ? `${label} ${ctx.model?.id || ""} running`
      : providerError
        ? `${label} ${state} (${providerError})`
        : `${label} ${state}`;
    ctx.ui.setStatus(STATUS_ID, status);
    if (ctx.mode !== "tui") return;
    if (providerId !== LOCAL_LLM_PROVIDER_ID) {
      ctx.ui.setWidget(WIDGET_ID, undefined);
      return;
    }
    ctx.ui.setWidget(WIDGET_ID, (tui) => ({
      render: (width: number) => renderLines(ctx, telemetry, usage, taskMs, running, state, width),
      invalidate: () => tui.requestRender(),
    }));
  };

  const refreshStatus = (ctx: ExtensionContext, expectedGeneration: number) => {
    if (ctx.model?.provider !== LOCAL_LLM_PROVIDER_ID) return;
    cancelStatus();
    const controller = new AbortController();
    statusAbortController = controller;
    const correlatedRequestId = requestId;
    void fetchTelemetry(correlatedRequestId, controller.signal)
      .then((next) => {
        if (
          expectedGeneration !== generation ||
          statusAbortController !== controller ||
          ctx.model?.provider !== LOCAL_LLM_PROVIDER_ID
        ) return;
        telemetry = next;
        telemetryState = correlatedRequestId == null ? "unmatched" : next == null ? "no telemetry" : "matched";
        render(ctx);
        writeLiveState(ctx, running ? "running" : "idle");
      })
      .catch(() => {
        if (expectedGeneration !== generation || statusAbortController !== controller) return;
        telemetry = null;
        telemetryState = "no telemetry";
        render(ctx);
      })
      .finally(() => {
        if (statusAbortController === controller) statusAbortController = undefined;
      });
  };

  function allChoiceEntries(
    activeByProvider?: Map<string, Map<string, "active" | "loading">>,
  ): Array<{ label: string; providerId: string; modelId: string; activeState?: "active" | "loading" }> {
    const entries: Array<{ label: string; providerId: string; modelId: string; activeState?: "active" | "loading" }> = [];
    for (const [providerId, rt] of runtimes.entries()) {
      const displayName = rt.spec.name || providerId;
      const activeMap = activeByProvider?.get(providerId);
      for (const model of rt.catalog) {
        const activeState = activeMap?.get(model.id);
        entries.push({
          label: formatChoiceLabel(displayName, model, activeState),
          providerId,
          modelId: model.id,
          activeState,
        });
      }
    }
    return entries;
  }

  async function probeAllActive(
    providers: ManifestProvider[],
  ): Promise<Map<string, Map<string, "active" | "loading">>> {
    const pairs = await Promise.all(
      providers.map(async (spec) => [spec.id, await probeLoadedModelsForProvider(spec, localEnv)] as const),
    );
    return new Map(pairs);
  }

  async function executeUnloadCommand(
    targetArg: string,
    providers: ManifestProvider[],
    ctx: ExtensionContext,
  ): Promise<void> {
    const activeByProvider = await probeAllActive(providers);
    const targets: Array<{ spec: ManifestProvider; modelId: string }> = [];
    const wantAll = !targetArg || targetArg === "all";

    if (wantAll) {
      for (const spec of providers) {
        const activeMap = activeByProvider.get(spec.id);
        if (!activeMap?.size) continue;
        const seen = new Set<string>();
        const rt = runtimes.get(spec.id);
        for (const model of rt?.catalog || []) {
          if (activeMap.has(model.id) && !seen.has(model.id)) {
            seen.add(model.id);
            targets.push({ spec, modelId: model.id });
          }
        }
        // Also unload any active model not in catalog
        for (const key of activeMap.keys()) {
          if (!seen.has(key)) {
            seen.add(key);
            targets.push({ spec, modelId: key });
          }
        }
      }
      if (!targets.length) {
        ctx.ui.notify("Không có model nào đang nạp hoặc chạy nền để gỡ.", "info");
        return;
      }
    } else {
      const entries = allChoiceEntries(activeByProvider);
      const match = entries.find((e) => `${e.providerId}/${e.modelId}` === targetArg || e.modelId === targetArg);
      if (match) {
        const spec = providers.find((p) => p.id === match.providerId);
        if (spec) targets.push({ spec, modelId: match.modelId });
      } else {
        ctx.ui.notify(`Không tìm thấy model "${targetArg}" để gỡ.`, "error");
        return;
      }
    }

    const unloaded: string[] = [];
    const errors: string[] = [];
    let affectedCurrent = false;

    for (const item of targets) {
      try {
        await unloadProviderModel(item.spec, localEnv, item.modelId);
        unloaded.push(`${item.spec.name || item.spec.id}/${item.modelId}`);
        if (ctx.model?.provider === item.spec.id && ctx.model?.id === item.modelId) {
          affectedCurrent = true;
        }
      } catch (error) {
        errors.push(`${item.spec.name || item.spec.id}/${item.modelId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (affectedCurrent) {
      telemetry = null;
      running = false;
      render(ctx);
      writeLiveState(ctx, "offline");
    }

    if (unloaded.length) {
      ctx.ui.notify(
        `Đã gỡ ${unloaded.length} model: ${unloaded.join(", ")}${errors.length ? ` (lỗi: ${errors.join("; ")})` : ""}`,
        errors.length ? "warning" : "info",
      );
    } else if (errors.length) {
      ctx.ui.notify(`Không thể gỡ model: ${errors.join("; ")}`, "error");
    }
  }

  // Command 1: /llm-local-model (uses saved llm-local-env.json + llm-local-bridge.json automatically)
  pi.registerCommand("llm-local-model", {
    description: "Select or unload a model from active local or remote local-llm providers",
    getArgumentCompletions: (prefix: string) => {
      const items = allChoiceEntries()
        .filter((item) => item.modelId.startsWith(prefix) || `${item.providerId}/${item.modelId}`.startsWith(prefix))
        .map((item) => ({ value: `${item.providerId}/${item.modelId}`, label: item.label }));
      if ("unload".startsWith(prefix) || "unload all".startsWith(prefix)) {
        items.push({ value: "unload all", label: `${UNLOAD_ALL_LABEL_PREFIX}` });
      }
      return items;
    },
    handler: async (args, ctx) => {
      const manifest = await syncProvidersFromManifest();
      if (!manifest.providers.length) {
        ctx.ui.notify(
          "Chưa có provider nào được kích hoạt. Chạy /llm-local-setup để cấu hình endpoint hoặc bấm Reload Pi trên Decision Monitor.",
          "warning",
        );
        return;
      }

      // Refresh live catalogs across all active providers
      await Promise.all(manifest.providers.map((p) => refreshProvider(p.id).catch(() => [])));
      const providerIds = manifest.providers.map((p) => p.id);
      try {
        await ctx.modelRegistry.refresh({ allowNetwork: true, force: true, providers: providerIds });
      } catch {
        // Continue with cached/manifest registrations if registry refresh fails.
      }

      const query = args.trim();
      const unloadMatch = query.match(/^(?:unload|--unload)(?:\s+(.*))?$/i);
      if (unloadMatch) {
        await executeUnloadCommand((unloadMatch[1] || "").trim(), manifest.providers, ctx);
        return;
      }

      const activeByProvider = await probeAllActive(manifest.providers);
      const entries = allChoiceEntries(activeByProvider);
      if (!entries.length) {
        ctx.ui.notify(
          "Không tìm thấy model khả dụng. Chạy /llm-local-setup để kiểm tra kết nối hoặc bấm Reload Pi trên Decision Monitor.",
          "warning",
        );
        return;
      }

      let chosen: { label: string; providerId: string; modelId: string } | undefined;
      if (query) {
        chosen = entries.find((e) => `${e.providerId}/${e.modelId}` === query || e.modelId === query);
        if (!chosen) {
          ctx.ui.notify(`Không tìm thấy model "${query}" trong các provider đang active.`, "error");
          return;
        }
      } else {
        if (!ctx.hasUI) {
          ctx.ui.notify("Truyền model ID cho /llm-local-model khi chạy chế độ không có giao diện tương tác.", "warning");
          return;
        }
        const activeCount = entries.filter((e) => Boolean(e.activeState)).length;
        const options = entries.map((e) => e.label);
        const unloadAllLabel = `${UNLOAD_ALL_LABEL_PREFIX} (${activeCount})`;
        if (activeCount > 0) {
          options.push(unloadAllLabel);
        }
        const selectedLabel = await ctx.ui.select("Chọn model local-llm", options);
        if (!selectedLabel) return;
        if (selectedLabel === unloadAllLabel) {
          await executeUnloadCommand("all", manifest.providers, ctx);
          return;
        }
        chosen = entries.find((e) => e.label === selectedLabel);
      }
      if (!chosen) return;

      let model = ctx.modelRegistry.find(chosen.providerId, chosen.modelId);
      if (!model) {
        try {
          await ctx.modelRegistry.refresh({ allowNetwork: true, force: true, providers: [chosen.providerId] });
        } catch {
          // Ignore refresh error and check registry once more.
        }
        model = ctx.modelRegistry.find(chosen.providerId, chosen.modelId);
      }
      if (!model) {
        ctx.ui.notify(
          `Model ${chosen.modelId} chưa có trong catalog của Pi. Chạy /llm-local-setup hoặc /reload để đồng bộ lại.`,
          "error",
        );
        return;
      }
      if (!(await pi.setModel(model))) {
        ctx.ui.notify(`Pi không thể kích hoạt ${chosen.providerId}/${chosen.modelId}.`, "error");
        return;
      }
      try {
        await updatePiDefaultModelSettings(resolveAgentDir(), chosen.providerId, chosen.modelId);
      } catch {
        // Best-effort settings default update on model switch.
      }
      render(ctx);
      writeLiveState(ctx, "idle");
    },
  });

  // Command 2: /llm-local-setup (1-step JSON paste, live status check, strict validation, default persistence)
  pi.registerCommand("llm-local-setup", {
    description: "Check status and configure remote local-llm endpoint + API key via 1-step JSON object",
    handler: async (args, ctx) => {
      if (running || !ctx.isIdle?.()) {
        ctx.ui.notify("Không thể chạy /llm-local-setup khi Pi đang thực thi tác vụ. Hãy chờ tác vụ hoàn tất.", "error");
        return;
      }

      const agentDir = resolveAgentDir();
      const currentEnv = await readLocalEnvConfig(agentDir);
      const currentManifest = await readBridgeManifest(agentDir, currentEnv);
      const currentSpec = currentManifest.providers.find((p) => p.id === LOCAL_LLM_PROVIDER_ID);
      const currentBaseUrl = currentSpec?.base_url || normalizeBaseUrl(currentEnv.LLM_LOCAL_BASE_URL || DEFAULT_BASE_URL);
      const currentRootUrl = currentSpec?.root_url || rootFromBase(currentBaseUrl);

      // Step A: Always check current endpoint status on launch
      const currentStatus = await probeLocalEndpoint(
        currentRootUrl,
        currentBaseUrl,
        currentEnv,
        timeoutsForUrl(currentRootUrl).setup,
        false,
      );
      if (currentStatus.ok) {
        const activeSummary = currentStatus.activeModels.length
          ? ` · Đang nạp: ${currentStatus.activeModels.join(", ")}`
          : "";
        ctx.ui.notify(
          `Trạng thái hiện tại: ONLINE (${currentStatus.latencyMs}ms) · ${currentRootUrl} · Key: ${maskApiKey(currentEnv.LLM_API_KEY)} · ${currentStatus.models.length} model${activeSummary}`,
          "info",
        );
      } else {
        ctx.ui.notify(
          `Trạng thái hiện tại: OFFLINE · ${currentRootUrl} · Key: ${maskApiKey(currentEnv.LLM_API_KEY)} · ${currentStatus.error || "Không kết nối được"}`,
          "warning",
        );
      }

      // Step B: Accept 1-step JSON object (inline arg or interactive paste)
      let rawInput = args.trim();
      if (!rawInput) {
        if (!ctx.hasUI) {
          ctx.ui.notify(
            'Truyền JSON cấu hình trực tiếp: /llm-local-setup {"LLM_LOCAL_BASE_URL":"https://llm.example.com","LLM_API_KEY":"sk-local-..."}',
            "info",
          );
          return;
        }
        const promptTitle = "Dán object JSON cấu hình Remote local-llm (1 bước, Enter để xác nhận, Esc để hủy)";
        const placeholder = '{"LLM_LOCAL_BASE_URL":"https://llm.example.com","LLM_API_KEY":"sk-local-..."}';
        const entered = typeof ctx.ui.input === "function"
          ? await ctx.ui.input(promptTitle, placeholder)
          : typeof ctx.ui.editor === "function"
            ? await ctx.ui.editor(promptTitle, "")
            : undefined;
        rawInput = (entered || "").trim();
        if (!rawInput) {
          ctx.ui.notify("Đã giữ nguyên cấu hình local-llm hiện tại.", "info");
          return;
        }
      }

      // Step C: Strictly parse & validate JSON + live authenticated endpoint connectivity
      let parsedSetup: { env: LocalEnvConfig; rootUrl: string; baseUrl: string };
      try {
        parsedSetup = parseSetupJsonPayload(rawInput);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        return;
      }

      const probe = await probeLocalEndpoint(
        parsedSetup.rootUrl,
        parsedSetup.baseUrl,
        parsedSetup.env,
        timeoutsForUrl(parsedSetup.rootUrl).setup,
        true,
      );
      if (!probe.ok) {
        ctx.ui.notify(probe.error || `Kết nối tới ${parsedSetup.rootUrl} thất bại.`, "error");
        return;
      }

      // Step D: Atomically persist env JSON, bridge manifest (with discovered models), and settings.json defaults
      const defaultModelId =
        probe.activeModels.find((id) => probe.models.some((m) => m.id === id)) || probe.models[0].id;

      const preservedOtherProviders = currentManifest.providers.filter(
        (p) => p.id !== LOCAL_LLM_PROVIDER_ID && MANAGED_PROVIDERS.has(p.id),
      );
      const nextBridge: BridgeManifest = {
        version: 1,
        updated_at: new Date().toISOString(),
        active_providers: [
          {
            id: LOCAL_LLM_PROVIDER_ID,
            source: "local-llm",
            name: "local-llm",
            base_url: parsedSetup.baseUrl,
            root_url: parsedSetup.rootUrl,
            online: true,
            models: probe.models,
          },
          ...preservedOtherProviders,
        ],
      };

      try {
        const derivedOrigin = new URL(parsedSetup.rootUrl).origin;
        const envToPersist: Record<string, string> = {
          LLM_LOCAL_BASE_URL: parsedSetup.env.LLM_LOCAL_BASE_URL,
          LLM_API_KEY: parsedSetup.env.LLM_API_KEY,
        };
        if (parsedSetup.env.LLM_ALLOW_ORIGIN && parsedSetup.env.LLM_ALLOW_ORIGIN !== derivedOrigin) {
          envToPersist.LLM_ALLOW_ORIGIN = parsedSetup.env.LLM_ALLOW_ORIGIN;
        }
        await writeJsonAtomic(path.join(agentDir, "llm-local-env.json"), envToPersist, 0o600);
        await writeJsonAtomic(path.join(agentDir, "llm-local-bridge.json"), nextBridge);
        await updatePiDefaultModelSettings(agentDir, LOCAL_LLM_PROVIDER_ID, defaultModelId);
      } catch (error) {
        ctx.ui.notify(
          `Không thể lưu cấu hình Pi vào ${agentDir}: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
        return;
      }

      // Re-register immediately and activate default model for the current session
      await syncProvidersFromManifest();
      try {
        await ctx.modelRegistry.refresh({ allowNetwork: true, force: true, providers: [LOCAL_LLM_PROVIDER_ID] });
      } catch {
        // Provider registration already holds discovered models snapshot.
      }
      const activatedModel = ctx.modelRegistry.find(LOCAL_LLM_PROVIDER_ID, defaultModelId);
      if (activatedModel) {
        await pi.setModel(activatedModel);
      }
      render(ctx);
      writeLiveState(ctx, "idle");

      ctx.ui.notify(
        `Đã kích hoạt local-llm (${probe.latencyMs}ms): ${parsedSetup.rootUrl} · Key: ${maskApiKey(parsedSetup.env.LLM_API_KEY)} · Mặc định: ${LOCAL_LLM_PROVIDER_ID}/${defaultModelId} (${probe.models.length} model, tự áp dụng cho /new và lệnh pi mới).`,
        "info",
      );
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    generation += 1;
    cancelStatus();
    telemetry = null;
    usage = null;
    providerError = null;
    telemetryState = "pending";
    taskMs = null;
    taskStart = null;
    taskTurns = 0;
    running = false;
    requestId = undefined;
    render(ctx);
    writeLiveState(ctx, "idle");
    const ids = [...runtimes.keys()];
    if (ids.length) {
      void ctx.modelRegistry.refresh({ allowNetwork: true, providers: ids }).catch(() => {});
    }
  });

  pi.on("model_select", async (event, ctx) => {
    generation += 1;
    cancelStatus();
    telemetry = null;
    usage = null;
    providerError = null;
    telemetryState = "pending";
    taskMs = null;
    taskStart = null;
    taskTurns = 0;
    running = false;
    requestId = undefined;
    if (!isManagedProvider(event.model?.provider)) {
      clearWidget(ctx);
      writeLiveState(ctx, "offline");
    } else {
      render(ctx);
      writeLiveState(ctx, "idle");
    }
  });

  pi.on("agent_start", async (_event, ctx) => {
    if (!isManagedProvider(ctx.model?.provider)) return;
    generation += 1;
    cancelStatus();
    taskId = `task-${Date.now()}-${generation}`;
    taskStart = performance.now();
    taskMs = null;
    taskTurns = 0;
    running = true;
    requestId = undefined;
    requestStart = null;
    pendingRequestPayload = null;
    lastHttpStatus = null;
    usage = null;
    providerError = null;
    telemetryState = "pending";
    render(ctx);
    writeLiveState(ctx, "running");
  });

  pi.on("before_provider_request", async (event, ctx) => {
    if (!isManagedProvider(ctx.model?.provider)) return;
    requestStart = performance.now();
    pendingRequestPayload = redactWithSecret(event.payload);
  });

  pi.on("after_provider_response", async (event, ctx) => {
    if (!isManagedProvider(ctx.model?.provider)) return;
    lastHttpStatus = numberOrNull(event.status);
    providerError = event.status >= 400 ? `HTTP ${event.status}` : null;
    requestId = requestIdHeader(event.headers);
  });

  pi.on("message_end", async (event, ctx) => {
    if (!isManagedProvider(ctx.model?.provider) || event.message?.role !== "assistant") return;
    const providerId = ctx.model.provider;
    const modelId = ctx.model.id;
    const msg = event.message as unknown as {
      usage?: Usage;
      content?: unknown;
      stopReason?: string;
      errorMessage?: string;
    };
    const msgUsage = msg.usage || {};
    usage = msgUsage;

    const durationMs = requestStart != null ? Math.round((performance.now() - requestStart) * 100) / 100 : null;
    const reqPayload = pendingRequestPayload;
    const httpStatus = lastHttpStatus;
    const corrReqId = requestId;
    pendingRequestPayload = null;
    requestStart = null;

    let sample: Telemetry | null = null;
    if (providerId === LOCAL_LLM_PROVIDER_ID && corrReqId) {
      try {
        sample = await fetchTelemetry(corrReqId);
        if (sample) telemetry = sample;
      } catch {
        // Best-effort telemetry enrichment.
      }
    }

    const inputTokens = numberOrNull(msgUsage.input) ?? numberOrNull(sample?.input_tokens) ?? 0;
    const outputTokens = numberOrNull(msgUsage.output) ?? numberOrNull(sample?.output_tokens) ?? 0;
    const cacheRead = numberOrNull(msgUsage.cacheRead) ?? numberOrNull(sample?.cached_tokens) ?? 0;
    const cacheWrite = numberOrNull(msgUsage.cacheWrite) ?? 0;
    const totalTokens = numberOrNull(msgUsage.totalTokens) ?? inputTokens + outputTokens + cacheRead + cacheWrite;

    appendUsageRecord({
      type: "request",
      id: corrReqId || `req-${Date.now()}-${generation}`,
      timestamp: new Date().toISOString(),
      session_id: sessionIdOf(ctx),
      provider: providerId,
      model: modelId,
      http_status: httpStatus,
      duration_ms: durationMs ?? sample?.request_duration_ms ?? null,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheRead,
      cache_write_tokens: cacheWrite,
      total_tokens: totalTokens,
      prefill_tps: sample?.prefill_tps ?? null,
      output_tps: sample?.output_tps ?? null,
      context: sample?.context ?? numberOrNull(ctx.model.contextWindow),
      request_payload: reqPayload,
      response_payload: redactWithSecret({
        content: msg.content,
        stopReason: msg.stopReason,
        errorMessage: msg.errorMessage,
      }),
    });
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!isManagedProvider(ctx.model?.provider)) return;
    appendUsageRecord({
      type: "hook_tool",
      kind: "hook",
      name: "tool_call",
      tool_name: event.toolName,
      status: "ok",
      duration_ms: 0,
      session_id: sessionIdOf(ctx),
      provider: ctx.model.provider,
      model: ctx.model.id,
    });
  });

  pi.on("tool_execution_start", async (event, ctx) => {
    if (!isManagedProvider(ctx.model?.provider)) return;
    toolStartTimes.set(event.toolCallId, performance.now());
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    if (!isManagedProvider(ctx.model?.provider)) return;
    const started = toolStartTimes.get(event.toolCallId);
    toolStartTimes.delete(event.toolCallId);
    const duration = numberOrNull(event.durationMs)
      ?? (started != null ? Math.round((performance.now() - started) * 100) / 100 : 0);
    appendUsageRecord({
      type: "hook_tool",
      kind: "tool",
      name: event.toolName,
      status: event.isError ? "error" : "ok",
      duration_ms: duration,
      session_id: sessionIdOf(ctx),
      provider: ctx.model.provider,
      model: ctx.model.id,
    });
  });

  pi.on("tool_result", async (event, ctx) => {
    if (!isManagedProvider(ctx.model?.provider)) return;
    appendUsageRecord({
      type: "hook_tool",
      kind: "hook",
      name: "tool_result",
      tool_name: event.toolName,
      status: event.isError ? "error" : "ok",
      duration_ms: 0,
      session_id: sessionIdOf(ctx),
      provider: ctx.model.provider,
      model: ctx.model.id,
    });
  });

  pi.on("session_compact", async (_event, ctx) => {
    if (!isManagedProvider(ctx.model?.provider)) return;
    appendUsageRecord({
      type: "hook_tool",
      kind: "hook",
      name: "session_compact",
      status: "ok",
      duration_ms: 0,
      session_id: sessionIdOf(ctx),
      provider: ctx.model.provider,
      model: ctx.model.id,
    });
  });

  pi.on("turn_end", async (_event, ctx) => {
    if (!isManagedProvider(ctx.model?.provider)) return;
    taskTurns += 1;
    appendUsageRecord({
      type: "hook_tool",
      kind: "hook",
      name: "turn_end",
      status: "ok",
      duration_ms: 0,
      session_id: sessionIdOf(ctx),
      provider: ctx.model.provider,
      model: ctx.model.id,
    });
    refreshStatus(ctx, generation);
    writeLiveState(ctx, "running");
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (!isManagedProvider(ctx.model?.provider)) return;
    const providerId = ctx.model.provider;
    const modelId = ctx.model.id;
    if (taskStart != null) taskMs = Math.round((performance.now() - taskStart) * 100) / 100;
    const elapsedMs = taskMs;
    const turns = taskTurns;
    const id = taskId || `task-${Date.now()}`;
    taskStart = null;
    running = false;

    let offload: HealthOffload = {
      mode: providerId === LOCAL_LLM_PROVIDER_ID ? "hybrid" : "provider",
      gpu_layers: null,
      cpu_expert_layers: [],
      offload_ratio: null,
      context: numberOrNull(ctx.model.contextWindow),
    };
    let latestTelemetry = telemetry;
    if (providerId === LOCAL_LLM_PROVIDER_ID) {
      const health = await fetchHealthOffload();
      if (health) {
        offload = health.offload;
        if (health.telemetry) latestTelemetry = health.telemetry;
      }
    }

    appendUsageRecord({
      type: "task",
      id,
      timestamp: new Date().toISOString(),
      session_id: sessionIdOf(ctx),
      provider: providerId,
      model: modelId,
      status: event?.aborted ? "aborted" : "completed",
      duration_ms: elapsedMs,
      turns,
      prefill_tps: latestTelemetry?.prefill_tps ?? null,
      output_tps: latestTelemetry?.output_tps ?? null,
      context: offload.context ?? numberOrNull(ctx.model.contextWindow),
      offload,
    });

    render(ctx);
    writeLiveState(ctx, "idle");
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    generation += 1;
    cancelStatus();
    taskStart = null;
    running = false;
    clearWidget(ctx);
    writeLiveState(ctx, "offline");
  });
}
