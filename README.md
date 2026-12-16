# llm-local Pi package

This package registers the active providers (`llm-local` and loopback `llm-local-lmstudio`) and exposes two slash commands inside Pi TUI:

- `/llm-local-setup` — checks live endpoint status on every run, lets you paste a single key-value JSON object (`LLM_LOCAL_BASE_URL`, `LLM_API_KEY`) to configure or update a remote/local `local-llm` endpoint (origin is derived automatically from the endpoint URL), validates live authenticated connectivity, and persists default settings (`llm-local-env.json`, `llm-local-bridge.json`, and `settings.json` `defaultProvider`/`defaultModel`) so both `/new` and fresh `pi` terminal launches reuse it automatically.
- `/llm-local-model` — automatically activates using the saved key-value env JSON (with Bearer key and `Origin` header), marks all active/concurrent `loaded_models`, switches models, and supports remote/local unload (`/llm-local-model unload all`).

It also keeps the TUI telemetry widget for `llm-local` and records redacted usage tracking (`<pi-agent-dir>/llm-local-usage/YYYY-MM-DD.jsonl` and `llm-local-state.json`).

## Standalone Install on Another Machine (Remote Client)

Clone this repository independently (no Decision Monitor or parent workspace required on the client machine) and install it into Pi:

```powershell
git clone https://github.com/ducknem2086/custom-pi.git
pi install ./custom-pi
```

Open `pi`, run `/llm-local-setup`, and paste the JSON object copied from Decision Monitor (`:1111` → **Model Manager** → **Cấu hình Remote Endpoint & API Key**) or structured like [`llm-local-remote.example.json`](./llm-local-remote.example.json):

```json
{
  "LLM_LOCAL_BASE_URL": "https://llm.example.com",
  "LLM_API_KEY": "sk-local-replace-with-strong-secret-key"
}
```

## Local Setup with Decision Monitor

Inside `decision-project` (where `subtrees/custom-pi` is mounted as a Git submodule via `git submodule update --init --recursive`), you can manage local providers (`local-llm`, `LM Studio`) on Decision Monitor (`:1111`) via Tab **Pi** → **Reload Pi**, or manually install from workspace root:

```powershell
pi install ./subtrees/custom-pi
```
