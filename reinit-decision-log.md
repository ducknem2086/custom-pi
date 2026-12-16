# Re-init review decision log

## Decision

Add `/llm-local-config` as a package-owned Pi TUI screen with a selectable **Re-init provider** action, and add `/llm-local-reinit` for direct command use. Re-init refreshes only `llm-local`, uses `allowNetwork: true` and `force: true`, preserves `live`, `stale`, and `offline` state, and is serialized so concurrent actions cannot publish competing catalogs.

## Alternatives considered

- Modify Pi's built-in `pi config` provider screen. The extension API does not expose that screen, so the package cannot safely add a row there.
- Refresh every provider from the package. This would trigger unrelated network calls and make a local provider action affect other configuration.
- Allow re-init during an active task. This can race model selection and telemetry state, so the command reports that the task must finish first.

## Review objections and resolution

- A missing or failed package load cannot expose a runtime button. The package is documented with the global `pi install ./subtrees/custom-pi` step, and the direct command remains available after startup.
- A refresh failure must not look healthy. The view and status preserve `live`, `stale`, and `offline`, and model-registry errors are shown separately.
- Repeated refreshes can race. An in-flight promise serializes Re-init and model refresh calls are scoped to `llm-local`.
- The endpoint must be visible without leaking credentials. The view displays a sanitized effective endpoint and honors `LLM_LOCAL_BASE_URL` captured at process start.

## Disposition

APPROVED. The package-owned screen is the supported extension-level integration point. A Pi restart remains necessary when changing `LLM_LOCAL_BASE_URL` because provider registration occurs at startup.
