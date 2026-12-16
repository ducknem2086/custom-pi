import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import extensionFactory from "../extensions/llm-local.ts";

function makeFakePi() {
  const providers = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const setModelCalls: any[] = [];

  const pi: any = {
    registerProvider(name: string, config: any) {
      providers.set(name, config);
    },
    unregisterProvider(name: string) {
      providers.delete(name);
    },
    registerCommand(name: string, options: any) {
      commands.set(name, options);
    },
    on(event: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(event) || [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    async setModel(model: any) {
      setModelCalls.push(model);
      return true;
    },
  };

  async function emit(eventName: string, event: any, ctx: any) {
    for (const fn of handlers.get(eventName) || []) {
      await fn(event, ctx);
    }
  }

  return { pi, providers, commands, handlers, setModelCalls, emit };
}

function makeCtx(overrides: Record<string, any> = {}) {
  const notifications: Array<{ message: string; level: string }> = [];
  const statuses = new Map<string, string | undefined>();
  const widgets = new Map<string, any>();
  const registryModels = new Map<string, any>();

  const ctx: any = {
    mode: "tui",
    hasUI: true,
    cwd: process.cwd(),
    model: undefined,
    sessionManager: { getSessionId: () => "sess-test-1" },
    isIdle: () => true,
    getContextUsage: () => ({ tokens: 1024, contextWindow: 8192, percent: 12.5 }),
    ui: {
      notify(message: string, level = "info") {
        notifications.push({ message, level });
      },
      setStatus(key: string, text: string | undefined) {
        statuses.set(key, text);
      },
      setWidget(key: string, value: any) {
        widgets.set(key, value);
      },
      async select(_title: string, options: string[]) {
        return options[0];
      },
      async input(_title: string, _placeholder?: string) {
        return undefined;
      },
      async editor(_title: string, _prefill?: string) {
        return undefined;
      },
    },
    modelRegistry: {
      find(provider: string, id: string) {
        return registryModels.get(`${provider}::${id}`);
      },
      async refresh({ providers: ids }: { providers?: string[] } = {}) {
        return { errors: new Map(), aborted: false, providers: ids };
      },
    },
    ...overrides,
  };

  return { ctx, notifications, statuses, widgets, registryModels };
}

function saveAndClearEnv() {
  const saved = {
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    LLM_LOCAL_BASE_URL: process.env.LLM_LOCAL_BASE_URL,
    LLM_ALLOW_ORIGIN: process.env.LLM_ALLOW_ORIGIN,
    LLM_API_KEY: process.env.LLM_API_KEY,
    MONITOR_PORT: process.env.MONITOR_PORT,
  };
  delete process.env.LLM_LOCAL_BASE_URL;
  delete process.env.LLM_ALLOW_ORIGIN;
  delete process.env.LLM_API_KEY;
  return () => {
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  };
}

test("extension registers /llm-local-model and /llm-local-setup, ignores ollama, and loads manifest dynamically", async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), "custom-pi-ext-"));
  const manifestPath = path.join(agentDir, "llm-local-bridge.json");
  await writeFile(
    manifestPath,
    JSON.stringify({
      version: 1,
      updated_at: new Date().toISOString(),
      active_providers: [
        {
          id: "llm-local",
          source: "local-llm",
          name: "local-llm",
          base_url: "http://127.0.0.1:18080/v1",
          root_url: "http://127.0.0.1:18080",
          online: true,
          models: [{ id: "qwen-small", name: "Qwen Small", context_length: 8192 }],
        },
        {
          id: "llm-local-ollama",
          source: "ollama",
          name: "Ollama",
          base_url: "http://127.0.0.1:11434/v1",
          root_url: "http://127.0.0.1:11434",
          online: true,
          models: [{ id: "llama3.2:3b", name: "llama3.2:3b", context_length: 16384 }],
        },
      ],
    }),
  );

  const restoreEnv = saveAndClearEnv();
  const prevFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.startsWith("http://127.0.0.1:18080/v1/models")) {
      return new Response(JSON.stringify({ data: [{ id: "qwen-small", context_length: 8192 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("http://127.0.0.1:1234/v1/models")) {
      return new Response(JSON.stringify({ data: [{ id: "lm-chat", context_length: 4096 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", { status: 404 });
  }) as any;

  try {
    const { pi, providers, commands, setModelCalls } = makeFakePi();
    const initResult = extensionFactory(pi);
    assert.ok(initResult && typeof (initResult as Promise<void>).then === "function", "factory must be async");
    await initResult;

    // Exactly two commands registered: /llm-local-model and /llm-local-setup
    assert.deepEqual([...commands.keys()], ["llm-local-model", "llm-local-setup"]);
    assert.equal(commands.has("llm-local-config"), false);
    assert.equal(commands.has("llm-local-reinit"), false);

    // Ollama is completely ignored; local-llm is registered
    assert.equal(providers.has("llm-local"), true);
    assert.equal(providers.has("llm-local-ollama"), false);
    assert.equal(providers.get("llm-local").models[0].id, "qwen-small");
    assert.equal(providers.get("llm-local").models[0].contextWindow, 8192);

    // Update manifest on disk: switch to lm-studio -> /llm-local-model re-reads dynamically
    await writeFile(
      manifestPath,
      JSON.stringify({
        version: 1,
        updated_at: new Date().toISOString(),
        active_providers: [
          {
            id: "llm-local-lmstudio",
            source: "lm-studio",
            name: "LM Studio",
            base_url: "http://127.0.0.1:1234/v1",
            root_url: "http://127.0.0.1:1234",
            online: true,
            models: [{ id: "lm-chat", name: "LM Chat", context_length: 4096 }],
          },
        ],
      }),
    );

    const { ctx, registryModels } = makeCtx();
    const lmModel = { provider: "llm-local-lmstudio", id: "lm-chat", name: "LM Chat", contextWindow: 4096 };
    registryModels.set("llm-local-lmstudio::lm-chat", lmModel);

    let capturedChoices: string[] = [];
    ctx.ui.select = async (_title: string, options: string[]) => {
      capturedChoices = options;
      return options[0];
    };

    await commands.get("llm-local-model").handler("", ctx);
    assert.equal(providers.has("llm-local-lmstudio"), true, "added provider should be registered");
    assert.match(capturedChoices[0], /\[LM Studio\].*lm-chat/);
    assert.equal(setModelCalls.length, 1);
    assert.equal(setModelCalls[0].id, "lm-chat");

    // Switching model via /llm-local-model persists defaultProvider/defaultModel in settings.json
    const settings = JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8"));
    assert.equal(settings.defaultProvider, "llm-local-lmstudio");
    assert.equal(settings.defaultModel, "lm-chat");
  } finally {
    globalThis.fetch = prevFetch;
    restoreEnv();
  }
});

test("extension records redacted JSONL tracking, redacts configured LLM_API_KEY, and ignores cloud & ollama", async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), "custom-pi-track-"));
  await writeFile(
    path.join(agentDir, "llm-local-env.json"),
    JSON.stringify({
      LLM_LOCAL_BASE_URL: "http://127.0.0.1:18080",
      LLM_ALLOW_ORIGIN: "http://127.0.0.1:18080",
      LLM_API_KEY: "custom-secret-token-987654",
    }),
  );
  await writeFile(
    path.join(agentDir, "llm-local-bridge.json"),
    JSON.stringify({
      version: 1,
      updated_at: new Date().toISOString(),
      active_providers: [
        {
          id: "llm-local",
          source: "local-llm",
          name: "local-llm",
          base_url: "http://127.0.0.1:18080/v1",
          root_url: "http://127.0.0.1:18080",
          online: true,
          models: [{ id: "qwen-small", context_length: 8192 }],
        },
      ],
    }),
  );

  const restoreEnv = saveAndClearEnv();
  const prevFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.includes("/api/telemetry/req-xyz")) {
      return new Response(
        JSON.stringify({
          request_id: "req-xyz",
          prefill_tps: 320.5,
          output_tps: 44.2,
          input_tokens: 120,
          output_tokens: 30,
          cached_tokens: 10,
          context: 8192,
          model: "qwen-small",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/health")) {
      return new Response(
        JSON.stringify({
          loaded: true,
          model: "qwen-small",
          mode: "hybrid",
          context: 8192,
          profile: {
            mode: "hybrid",
            ctx: 8192,
            gpu_layers: "all",
            cpu_expert_layers: [0, 1],
            gpu_mib: 4096,
          },
          telemetry: { prefill_tps: 320.5, output_tps: 44.2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ data: [{ id: "qwen-small", context_length: 8192 }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as any;

  try {
    const { pi, emit } = makeFakePi();
    await extensionFactory(pi);

    const { ctx } = makeCtx({
      model: { provider: "llm-local", id: "qwen-small", name: "Qwen Small", contextWindow: 8192 },
    });

    await emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    await emit("agent_start", { type: "agent_start" }, ctx);
    await emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          headers: { Authorization: "Bearer super-secret-key", "x-api-key": "raw-api-key" },
          api_key: "secret-2",
          messages: [{ role: "user", content: "Do not leak custom-secret-token-987654 or sk-local-abcdef123456" }],
        },
      },
      ctx,
    );
    await emit(
      "after_provider_response",
      {
        type: "after_provider_response",
        status: 200,
        headers: { "x-llm-local-request-id": "req-xyz" },
      },
      ctx,
    );
    await emit(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Hybrid keeps hot tensors on GPU." }],
          usage: { input: 120, output: 30, cacheRead: 10, cacheWrite: 0, totalTokens: 160 },
        },
      },
      ctx,
    );
    await emit("tool_call", { type: "tool_call", toolCallId: "tc-1", toolName: "read", input: {} }, ctx);
    await emit("tool_execution_start", { type: "tool_execution_start", toolCallId: "tc-1", toolName: "read", args: {} }, ctx);
    await emit("tool_execution_end", { type: "tool_execution_end", toolCallId: "tc-1", toolName: "read", isError: false, durationMs: 18 }, ctx);
    await emit("tool_result", { type: "tool_result", toolCallId: "tc-1", toolName: "read", isError: false, content: [] }, ctx);
    await emit("turn_end", { type: "turn_end", turnIndex: 0 }, ctx);
    await emit("session_compact", { type: "session_compact", reason: "manual" }, ctx);
    await emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);

    // Cloud & removed Ollama providers MUST NOT be recorded
    for (const ignored of [
      { provider: "anthropic", id: "claude-sonnet", name: "Claude", contextWindow: 200000 },
      { provider: "llm-local-ollama", id: "llama3.2:3b", name: "Ollama", contextWindow: 16384 },
    ]) {
      const otherCtx = makeCtx({ model: ignored }).ctx;
      await emit("agent_start", { type: "agent_start" }, otherCtx);
      await emit(
        "message_end",
        {
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "ignored" }], usage: { input: 999, output: 999 } },
        },
        otherCtx,
      );
      await emit("agent_settled", { type: "agent_settled", aborted: false }, otherCtx);
    }

    await new Promise((r) => setTimeout(r, 80));

    const today = new Date().toISOString().slice(0, 10);
    const rawJsonl = await readFile(path.join(agentDir, "llm-local-usage", `${today}.jsonl`), "utf8");
    const entries = rawJsonl.trim().split("\n").map((line) => JSON.parse(line));

    assert.ok(entries.every((e) => e.provider === "llm-local"), "cloud/ollama records must never be written");
    const reqRec = entries.find((e) => e.type === "request");
    assert.ok(reqRec, "request record must be written");
    assert.equal(reqRec.http_status, 200);
    assert.equal(reqRec.input_tokens, 120);
    assert.equal(reqRec.output_tokens, 30);
    assert.equal(reqRec.prefill_tps, 320.5);
    assert.equal(reqRec.request_payload.headers.Authorization, "[REDACTED]");
    assert.equal(reqRec.request_payload.headers["x-api-key"], "[REDACTED]");
    assert.equal(reqRec.request_payload.api_key, "[REDACTED]");
    assert.doesNotMatch(rawJsonl, /super-secret-key|raw-api-key|secret-2|custom-secret-token-987654|sk-local-abcdef123456/);

    const taskRec = entries.find((e) => e.type === "task");
    assert.ok(taskRec, "task record must be written");
    assert.equal(taskRec.turns, 1);
    assert.equal(taskRec.offload.mode, "hybrid");
    assert.deepEqual(taskRec.offload.cpu_expert_layers, [0, 1]);

    const toolRec = entries.find((e) => e.type === "hook_tool" && e.kind === "tool" && e.name === "read");
    assert.ok(toolRec, "tool execution record must be written");
    assert.equal(toolRec.duration_ms, 18);

    const stateJson = JSON.parse(await readFile(path.join(agentDir, "llm-local-state.json"), "utf8"));
    assert.equal(stateJson.provider, "llm-local");
    assert.equal(stateJson.model, "qwen-small");
    assert.equal(stateJson.status, "idle");
  } finally {
    globalThis.fetch = prevFetch;
    restoreEnv();
  }
});

test("extension disk write errors never throw or break Pi handlers", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "custom-pi-err-"));
  const blockingFile = path.join(dir, "not-a-dir");
  await writeFile(blockingFile, "block");
  const restoreEnv = saveAndClearEnv();
  process.env.PI_CODING_AGENT_DIR = blockingFile;
  try {
    const { pi, emit } = makeFakePi();
    await extensionFactory(pi);
    const { ctx } = makeCtx({
      model: { provider: "llm-local", id: "qwen-small", name: "Qwen Small", contextWindow: 8192 },
    });
    await emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    await emit("agent_start", { type: "agent_start" }, ctx);
    await emit("message_end", { type: "message_end", message: { role: "assistant", content: [], usage: { input: 10, output: 5 } } }, ctx);
    await emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);
    await new Promise((r) => setTimeout(r, 30));
  } finally {
    restoreEnv();
  }
});

test("/llm-local-setup checks status on every run, guards running tasks, and rejects invalid inputs without modifying files", async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), "custom-pi-setup-err-"));
  const envPath = path.join(agentDir, "llm-local-env.json");
  const bridgePath = path.join(agentDir, "llm-local-bridge.json");
  const settingsPath = path.join(agentDir, "settings.json");

  const initialEnv = JSON.stringify(
    {
      LLM_LOCAL_BASE_URL: "https://working.example.com",
      LLM_ALLOW_ORIGIN: "https://working.example.com",
      LLM_API_KEY: "sk-work-key-1234",
    },
    null,
    2,
  );
  const initialBridge = JSON.stringify(
    {
      version: 1,
      updated_at: "2026-12-15T00:00:00.000Z",
      active_providers: [
        {
          id: "llm-local",
          source: "local-llm",
          name: "local-llm",
          base_url: "https://working.example.com/v1",
          root_url: "https://working.example.com",
          online: true,
          models: [{ id: "qwen-working", context_length: 8192 }],
        },
      ],
    },
    null,
    2,
  );
  const initialSettings = JSON.stringify(
    {
      packages: ["./custom-pi"],
      theme: "dark",
      defaultProvider: "llm-local",
      defaultModel: "qwen-working",
    },
    null,
    2,
  );
  await writeFile(envPath, initialEnv, "utf8");
  await writeFile(bridgePath, initialBridge, "utf8");
  await writeFile(settingsPath, initialSettings, "utf8");

  const restoreEnv = saveAndClearEnv();
  const prevFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const statusHits: string[] = [];
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url === "https://working.example.com/health") {
      statusHits.push(url);
      return new Response(
        JSON.stringify({ loaded: true, model: "qwen-working", loaded_models: [{ model: "qwen-working", slots: 1 }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://working.example.com/v1/models") {
      statusHits.push(url);
      return new Response(JSON.stringify({ data: [{ id: "qwen-working", context_length: 8192 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("https://bad-502.example.com")) {
      return new Response("Bad Gateway", { status: 502, headers: { "content-type": "text/plain" } });
    }
    if (url.startsWith("https://bad-401.example.com")) {
      return new Response(JSON.stringify({ detail: "Invalid API key" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("https://bad-403.example.com")) {
      return new Response(JSON.stringify({ detail: "Origin not allowed" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("https://bad-html.example.com")) {
      return new Response("<!doctype html><html><body>Cloudflare Access Login</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    if (url === "https://bad-empty.example.com/health") {
      return new Response(JSON.stringify({ loaded: false, status: "idle" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "https://bad-empty.example.com/v1/models") {
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Network failure for ${url}`);
  }) as any;

  try {
    const { pi, commands, emit } = makeFakePi();
    await extensionFactory(pi);

    // 1. Active agent task guard
    const runningHarness = makeCtx({
      model: { provider: "llm-local", id: "qwen-working", name: "qwen-working", contextWindow: 8192 },
    });
    await emit("agent_start", { type: "agent_start" }, runningHarness.ctx);
    await commands.get("llm-local-setup").handler("", runningHarness.ctx);
    assert.ok(runningHarness.notifications.some((n) => n.level === "error"));
    await emit("agent_settled", { type: "agent_settled", aborted: false }, runningHarness.ctx);

    // 2. Always probes current status on launch and reports masked key (never raw key)
    const cancelHarness = makeCtx();
    cancelHarness.ctx.ui.input = async () => undefined;
    await commands.get("llm-local-setup").handler("", cancelHarness.ctx);
    assert.ok(statusHits.includes("https://working.example.com/health"));
    assert.ok(statusHits.includes("https://working.example.com/v1/models"));
    assert.ok(cancelHarness.notifications.some((n) => /working\.example\.com/.test(n.message) && /sk-w\*\*\*\*1234/.test(n.message)));
    assert.ok(cancelHarness.notifications.every((n) => !n.message.includes("sk-work-key-1234")), "raw API key must never appear in UI notifications");

    // 3. Invalid inputs must fail with error notification and leave all 3 files untouched
    const invalidInputs = [
      "{not-json",
      JSON.stringify({ LLM_LOCAL_BASE_URL: "https://working.example.com" }), // missing API key
      JSON.stringify({ LLM_API_KEY: "sk-local-12345678" }), // missing URL
      JSON.stringify({ LLM_LOCAL_BASE_URL: "https://working.example.com", LLM_API_KEY: "short" }),
      JSON.stringify({ LLM_LOCAL_BASE_URL: "ftp://bad.example.com", LLM_API_KEY: "sk-local-12345678" }),
      JSON.stringify({
        LLM_LOCAL_BASE_URL: "https://working.example.com",
        LLM_ALLOW_ORIGIN: "https://working.example.com/v1",
        LLM_API_KEY: "sk-local-12345678",
      }),
      JSON.stringify({ LLM_LOCAL_BASE_URL: "https://bad-502.example.com", LLM_API_KEY: "sk-local-12345678" }),
      JSON.stringify({ LLM_LOCAL_BASE_URL: "https://bad-401.example.com", LLM_API_KEY: "sk-local-wrongkey" }),
      JSON.stringify({ LLM_LOCAL_BASE_URL: "https://bad-403.example.com", LLM_API_KEY: "sk-local-12345678" }),
      JSON.stringify({ LLM_LOCAL_BASE_URL: "https://bad-html.example.com", LLM_API_KEY: "sk-local-12345678" }),
      JSON.stringify({ LLM_LOCAL_BASE_URL: "https://bad-empty.example.com", LLM_API_KEY: "sk-local-12345678" }),
      JSON.stringify({ LLM_LOCAL_BASE_URL: "https://unreachable.example.com", LLM_API_KEY: "sk-local-12345678" }),
    ];

    for (const bad of invalidInputs) {
      const { ctx, notifications } = makeCtx();
      await commands.get("llm-local-setup").handler(bad, ctx);
      assert.ok(
        notifications.some((n) => n.level === "error"),
        `Expected error notification for invalid input: ${bad}`,
      );
      assert.equal(await readFile(envPath, "utf8"), initialEnv, `env file mutated for ${bad}`);
      assert.equal(await readFile(bridgePath, "utf8"), initialBridge, `bridge file mutated for ${bad}`);
      assert.equal(await readFile(settingsPath, "utf8"), initialSettings, `settings file mutated for ${bad}`);
    }
  } finally {
    globalThis.fetch = prevFetch;
    restoreEnv();
  }
});

test("/llm-local-setup 1-step JSON paste persists remote defaults for /new and idle pi, escapes special chars, and supports update", async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), "custom-pi-setup-ok-"));
  await writeFile(
    path.join(agentDir, "settings.json"),
    JSON.stringify({
      packages: ["./custom-pi"],
      theme: "nord",
      enabledModels: ["anthropic/claude-sonnet"],
    }),
  );
  await writeFile(
    path.join(agentDir, "llm-local-bridge.json"),
    JSON.stringify({
      version: 1,
      updated_at: "2026-12-15T00:00:00.000Z",
      active_providers: [
        {
          id: "llm-local-lmstudio",
          source: "lm-studio",
          name: "LM Studio",
          base_url: "http://127.0.0.1:1234/v1",
          root_url: "http://127.0.0.1:1234",
          online: true,
          models: [{ id: "lm-chat", context_length: 4096 }],
        },
      ],
    }),
  );

  const restoreEnv = saveAndClearEnv();
  const prevFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const seenHeaders: Array<{ url: string; auth: string | null; origin: string | null }> = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    const hdrs = new Headers(init?.headers || {});
    seenHeaders.push({ url, auth: hdrs.get("authorization"), origin: hdrs.get("origin") });

    if (url === "https://llm.example.com/health") {
      if (hdrs.get("authorization") !== "Bearer sk-local-secret9999") return new Response("{}", { status: 401 });
      if (hdrs.get("origin") !== "https://llm.example.com") return new Response("{}", { status: 403 });
      return new Response(
        JSON.stringify({
          loaded: true,
          model: "qwen-remote-2",
          loaded_models: [{ model: "qwen-remote-2", slots: 4 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://llm.example.com/v1/models") {
      if (hdrs.get("authorization") !== "Bearer sk-local-secret9999") return new Response("{}", { status: 401 });
      if (hdrs.get("origin") !== "https://llm.example.com") return new Response("{}", { status: 403 });
      return new Response(
        JSON.stringify({
          data: [
            { id: "qwen-remote-1", context_length: 8192 },
            { id: "qwen-remote-2", context_length: 32768 },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://llm2.example.com/health") {
      if (hdrs.get("authorization") !== "Bearer !key$test1234") return new Response("{}", { status: 401 });
      return new Response(JSON.stringify({ loaded: false, status: "idle" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "https://llm2.example.com/v1/models") {
      if (hdrs.get("authorization") !== "Bearer !key$test1234") return new Response("{}", { status: 401 });
      return new Response(JSON.stringify({ data: [{ id: "qwen-second", context_length: 16384 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", { status: 404 });
  }) as any;

  try {
    const { pi, providers, commands, setModelCalls } = makeFakePi();
    await extensionFactory(pi);

    const { ctx, notifications, registryModels } = makeCtx();
    // Simulate interactive paste of unified 2-key JSON object (endpoint URL == allow-origin) in ctx.ui.input
    ctx.ui.input = async () =>
      JSON.stringify({
        LLM_LOCAL_BASE_URL: "https://llm.example.com",
        LLM_API_KEY: "sk-local-secret9999",
      });
    ctx.modelRegistry.refresh = async () => {
      const reg = providers.get("llm-local");
      for (const m of reg?.models || []) {
        registryModels.set(`llm-local::${m.id}`, { provider: "llm-local", ...m });
      }
      return { errors: new Map(), aborted: false };
    };

    await commands.get("llm-local-setup").handler("", ctx);

    // Verified auth + origin headers were sent on probe
    assert.ok(
      seenHeaders.some(
        (h) =>
          h.url === "https://llm.example.com/v1/models" &&
          h.auth === "Bearer sk-local-secret9999" &&
          h.origin === "https://llm.example.com",
      ),
    );

    // Verified all 3 persisted files (UTF-8 no BOM) — unified 2-key env JSON
    const envRaw = await readFile(path.join(agentDir, "llm-local-env.json"), "utf8");
    assert.equal(envRaw.charCodeAt(0) === 0xfeff, false, "must not write UTF-8 BOM");
    assert.deepEqual(JSON.parse(envRaw), {
      LLM_LOCAL_BASE_URL: "https://llm.example.com",
      LLM_API_KEY: "sk-local-secret9999",
    });

    const bridgeJson = JSON.parse(await readFile(path.join(agentDir, "llm-local-bridge.json"), "utf8"));
    const localProv = bridgeJson.active_providers.find((p: any) => p.id === "llm-local");
    const lmProv = bridgeJson.active_providers.find((p: any) => p.id === "llm-local-lmstudio");
    assert.ok(localProv, "llm-local entry written to bridge manifest");
    assert.ok(lmProv, "existing lm-studio entry preserved");
    assert.equal(localProv.base_url, "https://llm.example.com/v1");
    assert.equal(localProv.root_url, "https://llm.example.com");
    assert.equal(localProv.models.length, 2);

    const settingsJson = JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8"));
    assert.equal(settingsJson.defaultProvider, "llm-local");
    assert.equal(settingsJson.defaultModel, "qwen-remote-2"); // preferred currently loaded model
    assert.equal(settingsJson.theme, "nord");
    assert.deepEqual(settingsJson.packages, ["./custom-pi"]);
    assert.ok(settingsJson.enabledModels.includes("llm-local/*"));

    // Immediate activation in current session & no key leak
    assert.equal(setModelCalls.at(-1)?.id, "qwen-remote-2");
    assert.ok(notifications.every((n) => !n.message.includes("sk-local-secret9999")));

    // Simulate brand new Pi boot (idle terminal `pi` or `/new`) with ZERO network calls at startup
    const bootFetchBackup = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("startup must not require network to register cached remote models");
    }) as any;
    try {
      const fresh = makeFakePi();
      await extensionFactory(fresh.pi);
      const reg = fresh.providers.get("llm-local");
      assert.ok(reg, "fresh Pi boot registers llm-local immediately");
      assert.equal(reg.baseUrl, "https://llm.example.com/v1");
      assert.equal(reg.apiKey, "sk-local-secret9999");
      assert.deepEqual(reg.headers, { Origin: "https://llm.example.com" });
      assert.deepEqual(
        reg.models.map((m: any) => m.id),
        ["qwen-remote-1", "qwen-remote-2"],
      );
    } finally {
      globalThis.fetch = bootFetchBackup;
    }

    // Update/replace via inline JSON argument (auto-deriving origin and escaping leading `!` and `$`)
    const updateHarness = makeCtx();
    updateHarness.ctx.modelRegistry.refresh = async () => {
      const reg = providers.get("llm-local");
      for (const m of reg?.models || []) {
        updateHarness.registryModels.set(`llm-local::${m.id}`, { provider: "llm-local", ...m });
      }
      return { errors: new Map(), aborted: false };
    };
    await commands.get("llm-local-setup").handler(
      JSON.stringify({
        LLM_LOCAL_BASE_URL: "https://llm2.example.com/v1",
        LLM_API_KEY: "!key$test1234",
      }),
      updateHarness.ctx,
    );

    const updatedEnv = JSON.parse(await readFile(path.join(agentDir, "llm-local-env.json"), "utf8"));
    assert.deepEqual(updatedEnv, {
      LLM_LOCAL_BASE_URL: "https://llm2.example.com",
      LLM_API_KEY: "!key$test1234",
    });

    const updatedSettings = JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8"));
    assert.equal(updatedSettings.defaultProvider, "llm-local");
    assert.equal(updatedSettings.defaultModel, "qwen-second");

    // Escaped literal for pi-coding-agent resolve-config-value (prevents `!` command execution & `$` interpolation)
    assert.equal(providers.get("llm-local").apiKey, "$!key$$test1234");
  } finally {
    globalThis.fetch = prevFetch;
    restoreEnv();
  }
});

test("/llm-local-model automatically syncs remote env JSON, marks multi-GGUF loaded_models active, and supports remote unload", async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), "custom-pi-unload-"));
  await writeFile(
    path.join(agentDir, "llm-local-env.json"),
    JSON.stringify({
      LLM_LOCAL_BASE_URL: "https://remote.example.com",
      LLM_ALLOW_ORIGIN: "https://remote.example.com",
      LLM_API_KEY: "sk-local-remote5678",
    }),
  );
  await writeFile(
    path.join(agentDir, "llm-local-bridge.json"),
    JSON.stringify({
      version: 1,
      updated_at: new Date().toISOString(),
      active_providers: [
        {
          id: "llm-local",
          source: "local-llm",
          name: "local-llm",
          base_url: "https://remote.example.com/v1",
          root_url: "https://remote.example.com",
          online: true,
          models: [
            { id: "qwen-a", context_length: 8192 },
            { id: "qwen-b", context_length: 16384 },
          ],
        },
        {
          id: "llm-local-lmstudio",
          source: "lm-studio",
          name: "LM Studio",
          base_url: "http://127.0.0.1:1234/v1",
          root_url: "http://127.0.0.1:1234",
          online: true,
          models: [{ id: "lm-chat", context_length: 4096 }],
        },
      ],
    }),
  );

  const restoreEnv = saveAndClearEnv();
  const prevFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.MONITOR_PORT = "1111";

  const unloadRequests: Array<{ url: string; body: any; auth: string | null; origin: string | null }> = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const hdrs = new Headers(init?.headers || {});
    if (url === "https://remote.example.com/v1/models") {
      if (hdrs.get("authorization") !== "Bearer sk-local-remote5678") return new Response("{}", { status: 401 });
      return new Response(
        JSON.stringify({
          data: [
            { id: "qwen-a", context_length: 8192 },
            { id: "qwen-b", context_length: 16384 },
          ],
        }),
        { status: 200 },
      );
    }
    if (url === "https://remote.example.com/health") {
      if (hdrs.get("authorization") !== "Bearer sk-local-remote5678") return new Response("{}", { status: 401 });
      return new Response(
        JSON.stringify({
          loaded: true,
          model: "qwen-a",
          status: "ready",
          loaded_models: [
            { model: "qwen-a", slots: 1 },
            { model: "qwen-b", slots: 1 },
          ],
        }),
        { status: 200 },
      );
    }
    if (url === "https://remote.example.com/api/control/unload") {
      unloadRequests.push({ url, body, auth: hdrs.get("authorization"), origin: hdrs.get("origin") });
      return new Response(JSON.stringify({ supported: true, loaded: false }), { status: 200 });
    }
    if (url === "http://127.0.0.1:1234/v1/models") {
      return new Response(JSON.stringify({ data: [{ id: "lm-chat", context_length: 4096 }] }), { status: 200 });
    }
    if (url === "http://127.0.0.1:1234/api/v0/models") {
      return new Response(JSON.stringify({ data: [{ id: "lm-chat", state: "loaded" }] }), { status: 200 });
    }
    if (url === "http://127.0.0.1:1111/api/model-manager/unload") {
      unloadRequests.push({ url, body, auth: hdrs.get("authorization"), origin: hdrs.get("origin") });
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }) as any;

  try {
    const { pi, commands } = makeFakePi();
    await extensionFactory(pi);
    assert.deepEqual([...commands.keys()], ["llm-local-model", "llm-local-setup"]);

    const { ctx, notifications, registryModels } = makeCtx({
      model: { provider: "llm-local", id: "qwen-a", name: "qwen-a", contextWindow: 8192 },
    });
    registryModels.set("llm-local::qwen-a", ctx.model);

    let capturedOptions: string[] = [];
    ctx.ui.select = async (_title: string, options: string[]) => {
      capturedOptions = options;
      return undefined;
    };

    await commands.get("llm-local-model").handler("", ctx);
    assert.match(capturedOptions[0], /qwen-a.*● active/);
    assert.match(capturedOptions[1], /qwen-b.*● active/);
    assert.match(capturedOptions[2], /lm-chat.*● active/);
    assert.match(capturedOptions[capturedOptions.length - 1], /Gỡ \(Unload\)/);

    // Run `/llm-local-model unload all` -> sends remote Bearer + Origin unload and LM Studio loopback unload
    await commands.get("llm-local-model").handler("unload all", ctx);
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(
      unloadRequests.some(
        (r) =>
          r.url === "https://remote.example.com/api/control/unload" &&
          r.auth === "Bearer sk-local-remote5678" &&
          r.origin === "https://remote.example.com" &&
          r.body?.model === "qwen-a",
      ),
    );
    assert.ok(
      unloadRequests.some(
        (r) =>
          r.url === "https://remote.example.com/api/control/unload" &&
          r.auth === "Bearer sk-local-remote5678" &&
          r.body?.model === "qwen-b",
      ),
    );
    assert.ok(
      unloadRequests.some(
        (r) =>
          r.url === "http://127.0.0.1:1111/api/model-manager/unload" &&
          r.body?.provider === "lm-studio" &&
          r.body?.model === "lm-chat",
      ),
    );
    assert.ok(notifications.some((n) => n.level === "info" && /Đã gỡ/.test(n.message)));

    const liveState = JSON.parse(await readFile(path.join(agentDir, "llm-local-state.json"), "utf8"));
    assert.equal(liveState.status, "offline");
  } finally {
    globalThis.fetch = prevFetch;
    restoreEnv();
  }
});
