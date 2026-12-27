# Extension-Decision

English | [简体中文](README_zh.md)

[![License: LGPL-3.0](https://img.shields.io/github/license/lesser0/Extension-Decision)](LICENSE) [![Unit Tests](https://github.com/lesser0/Extension-Decision/actions/workflows/test.yml/badge.svg)](https://github.com/lesser0/Extension-Decision/actions/workflows/test.yml)

Semantic World Info activation for SillyTavern powered by Decisions APIs (`noul`, `choice`, `score`), along with a unified decision evaluation interface for STscript and other extensions.

- **Versus keyword / vector matching**: Evaluates relevance semantically using the active chat messages, character card fields, Author's Note, and scannable extension prompts rather than relying on literal keywords, complex regex patterns, or vector matching—reducing missed triggers and false activations while keeping context length focused on needed entries.

## Features

- **Native fallback**: Automatically restores original keywords and deferred vector activations if a decision request fails, falling back to SillyTavern's native activation flow.
- **Marked keyword overrides**: Wrap decision-specific activation conditions in `~...~` (double tildes such as `~~...~~` are excluded) alongside native keywords. When present, only the unwrapped marked texts are sent to the decision API while other keywords are excluded; if primary keys contain marked entries, unmarked secondary filter keys are also omitted unless marked. All original keys remain intact for native keywords fallback.
- **Full native World Info compatibility**: Preserves constant and disabled entries, trigger-type filters, character filters, decorators (`@@activate` / `@@dont_activate`), timed effects (`delay` / `sticky` / `cooldown`), selective logic hints, recursive scanning and delayed recursion, inclusion groups, probability, and token budget control.
- **Side-effect-free macro evaluation**: Compatible with both the experimental and legacy macro engines; intercepts state-mutating macros (such as `setvar`, `addvar`, and `incvar`) before evaluation so chat variables are never polluted.
- **Context budget control and sequential slicing**: Splits batches automatically by context token budget and max questions per batch. Oversized contexts are evaluated sequentially across complete messages and injected entries from newest to oldest, pruning already-activated entries and falling back natively if any slice returns an error (such as an HTTP 429 TPM rate limit).
- **Ordered multi-API failover with per-API repacking**: Configure multiple APIs in priority order inside **Connection**. When an API fails mid-batch or mid-slice, only unfinished questions and remaining context slices fail over to the next enabled API, repacked against that API's own context and batch limits without losing full question text.
- **Automatic multi-key rotation and retry**: When multiple API keys are configured for the same endpoint host in SillyTavern's Key Manager, keys rotate sequentially in round-robin order and serialize requests per host. On retryable errors (`401`, `402`, `403`, `408`, `429`, `5xx`, network/rotate errors), remaining untried keys for that API are tried before failing over to the next API; non-key `4xx` errors (such as `400`/`404`) fail over immediately. Manually switching the active key resets the rotation cursor.
- **Unified public API**: Exposes `/decision-*` slash commands and the `window.Decision` JavaScript API supporting `noul` (yes/no probability), `choice` (single choice), and `score` (ordered rubric rating).
- **Native security**: No Server Plugin is required. API keys are stored server-side through SillyTavern 1.20.0 `providerRequests` and remain invisible to the extension.
- **Multilingual UI**: Includes English and Simplified Chinese interfaces.

## Screenshot

![Decision settings panel](docs/settings.png)

## Requirements

- **SillyTavern**: `>= 1.20.0` (requires the `providerRequests` v1 API)
- **Decision API account and key**: You must provide an API key for the selected provider or compatible endpoint

## Installation

Install through SillyTavern's built-in extension manager:

1. Open SillyTavern and go to the **Extensions** panel.
2. Click **Install extension**.
3. Enter the repository URL:
   ```text
   https://github.com/lesser0/Extension-Decision
   ```
4. Confirm the installation and reload the page when prompted.

> Extension data can be cleared with **Clean extension data** in the extension manager, which resets all settings to their defaults.

## Quick Start

1. Open **Extensions > Decision** and expand **Connection**.
2. Click **Add API** (or click the edit button on the default entry) to open the connection editor popup.
3. Choose an **API Format** (defaults to `Gemini Decisions`). Optionally fill in **Name (optional)**, **API Endpoint (optional)**, and **Model (optional)**.
4. Click **Manage API Key** and save one or more API keys for the active endpoint host in SillyTavern's Key Manager.
5. Click **Test Connection** to verify this entry (does not fail over to other APIs), then click **Save**.
6. Keep **Enable for World Info** checked to use semantic activation in place of native World Info matching.

## Settings

### Connection (collapsed by default)

Add, drag to reorder, toggle, edit (in an overlay popup), or delete API entries. Entries are tried in order from top to bottom; existing single-API settings migrate automatically into the first entry.

Each API entry supports:

| Setting | Default | Description |
| --- | --- | --- |
| Name (optional) | Empty | Display label in the API list |
| API Format | `Gemini Decisions` | `Gemini Decisions`, `Jev / System One`, or `OpenAI Decisions` |
| API Endpoint (optional) | Format default | Accepts `http://` or `https://` URLs only; embedded credentials are not allowed |
| Auth Method | Synced to format | `x-goog-api-key` or `Authorization: Bearer` |
| API Key | Not configured | Stored server-side via SillyTavern `providerRequests`; multiple keys rotate and retry automatically |
| Model (optional) | Format default | Leave empty to use the selected format's default model |
| Max Context Length (optional) | Format default | Per-request token budget including context and questions (`1024–2000000`) |
| Question Context Reserve (optional) | Format default | Maximum tokens reserved for question definitions (`64–2000000`) |
| Max Questions per Batch (optional) | Format default | Maximum number of questions per request (`1–10000`) |

### API Format Defaults

| Format | Default Endpoint | Default Model | Auth Method | Max Context | Question Reserve | Max Questions |
| --- | --- | --- | --- | --- | --- | --- |
| Gemini Decisions | `https://generativelanguage.googleapis.com/v1beta/decisions` | `gemini-decision-2` | `x-goog-api-key` | `50000` | `10000` | `1000` |
| Jev / System One | `https://api.typesafe.ai/v1/systemone` | `jev-latest` | `Authorization: Bearer` | `64000` (`32000` per question) | `10000` | `1000` |
| OpenAI Decisions | `https://api.openai.com/v1/decisions` | `gpt-6-luna` | `Authorization: Bearer` | `128000` | `20000` | `400` |

### World Info and Evaluation

| Setting | Default | Description |
| --- | --- | --- |
| Enable for World Info | On | Intercepts generations to evaluate World Info entries semantically |
| Activation Threshold | `0.5` | Minimum `noul` probability (`0–1`) required to activate an entry |
| Confidence Threshold (optional) | `0.2` | Minimum `confidence` required when provided by the API; leave empty to disable filtering |
| Scan Depth (optional) | Empty | Overrides both global and per-entry World Info scan depths; leave empty to follow World Info settings |
| Max Recursion Depth (optional) | `2` | Follows the global **Recursive Scan** toggle. `0` = no limit; leave empty to follow global World Info recursion settings. A warning banner appears if global **Max Recursion Steps** is lower than this limit |
| Show error notifications | On | Shows brief error notifications via toast (Test Connection always shows results) |
| Debug logging | Off | Logs requests, responses, bucketing, and fallback details to the browser console without exposing plaintext keys, and shows warning/success toasts |

## Testing Status

- **Gemini Decisions** and **Jev / System One**: Live-tested with SillyTavern 1.20.0+ and built-in Vector Storage.
- **OpenAI Decisions**: Wire encoding, response normalization, and budget splitting are covered by unit tests; live endpoint testing has not yet been performed.
- **Text Completion connections**: Not separately live-tested.

## Native Compatibility and Fallback

- **Skip conditions**: Quiet generations (`quiet`), disabled state, invalid endpoint URL, or missing API key skip semantic scanning and let SillyTavern run its native flow.
- **Dry Run isolation**: Concurrent dry-run scans do not interrupt active generation scans or affect timed effects.
- **Single-step mode**: When global **Max Recursion Steps** is set to `1`, the extension switches to single-step mode and runs pre-activation and semantic evaluation during entry loading.
- **Oversized context handling**: Single-slice buckets run first and oversized multi-slice buckets are evaluated sequentially from newest to oldest, pruning already-activated entries and stopping early when none remain. If any slice request fails (e.g. TPM/rate limits), the extension reports the error and falls back to native activation (including deferred Vector Storage entries) without leaking partial activations.
- **Request-failure fallback**: Any failed or timed-out request fails fast, aborts sibling in-flight requests in the same batch, restores original keywords and deferred Vector Storage activations for native matching, and displays a source-attributed error notification.

## Slash Commands

| Command | Description |
| --- | --- |
| `/decision-wi-enabled [on\|off\|true\|false\|toggle]` | Gets or sets whether Decision is enabled for World Info |
| `/decision-threshold [0–1]` | Gets or sets the activation threshold |
| `/decision-confidence [0–1\|none\|clear\|null]` | Gets, sets, or clears the confidence threshold |
| `/decision-scan-depth [0–1000\|none\|clear\|null]` | Gets, sets, or clears the scan depth override |
| `/decision-wi-max-recursion [0–100\|none\|clear\|null]` | Gets, sets, or clears the max recursion depth override (`0` = no limit) |
| `/decision-decide [args] <question text or JSON>` | Runs a single decision evaluation; per-call overrides do not modify saved settings |

### `/decision-decide` Arguments

- `type`: Question type for plain text input (`noul`, `choice`, or `score`; default `noul`).
- `criteria`: JSON object or array of options or rubric levels for plain text input (do not wrap named JSON arguments in single quotes in STscript).
- `input`: Custom context text; omits to build the default context from the active chat.
- `threshold` / `confidence` / `scan_depth` / `max_recursion` / `max_context` / `question_reserve` / `max_questions`: Per-call setting overrides.
- `return`: Output format: `object` (default), `bool`, `noul`, `choice`, `score`, `ids`, or standard STscript object return formats.

Examples:

```stscript
/decision-decide return=bool "Are the speakers discussing travel plans?" | /echo
/decision-decide type=choice criteria={"calm":"Calm","tense":"Tense","angry":"Angry"} return=choice "What is the mood of the scene?" | /echo
/decision-decide max_context=4096 max_questions=2 ["Is magic involved?","Is combat involved?","Is trade involved?"] | /echo
```

## JavaScript API (`window.Decision`)

When enabled, the extension exposes a frozen global object at `window.Decision`:

- **Constants**: `QUESTION_TYPES`, `API_FORMATS`, `AUTH_MODES`
- **Methods**:
  - `getDecisionSettings()`: Returns a copy of the non-secret setting fields (never includes API keys).
  - `setDecisionSettings(patch)`: Validates and persists supported setting fields and syncs the settings panel UI.
  - `buildDefaultInput({ scanDepth })`: Builds the default decision context string from the active chat.
  - `decide(questions, options)`: Accepts a string, single question object, array, or map; supports mixed `noul` / `choice` / `score` questions and `AbortSignal`.
  - `decideNoul(instructions, options)`: Convenience helper for a single `noul` question.
  - `decideChoice(instructions, choicesOrCriteria, options)`: Convenience helper for a single `choice` question.
  - `decideScore(instructions, levelsOrCriteria, options)`: Convenience helper for a single `score` question.

## Data Handling, Costs, and Affiliation

- **When data is sent**: Nothing is sent to any external service before you configure a valid endpoint and API key. No requests are sent when **Enable for World Info** is off or during quiet generations.
- **Where data is sent**: Requests go only to the default endpoint for the selected format (`generativelanguage.googleapis.com`, `api.typesafe.ai`, or `api.openai.com`) or a custom endpoint you configure. There is no telemetry, analytics, or hidden tracking.
- **What data is sent**:
  - **Test Connection**: Sends only a minimal fixed probe text (`Ping test.`) and a single connectivity question.
  - **World Info scan**: Sends the current assembled context along with each candidate entry's title, trigger hints, filter condition hints, and macro/regex-processed content snippet (up to 5000 characters).
  - **`/decision-decide` / `window.Decision.decide*`**: Sends the caller-provided `input` (or the default assembled chat context if omitted) and the question definitions.
- **Key security**: API keys are stored server-side through SillyTavern 1.20.0 `providerRequests`, are invisible to the extension, are never written to `extensionSettings`, and are never logged or returned in plaintext (multi-key errors include only the non-secret `keyId`).
- **Costs and affiliation**: Using third-party decision APIs requires your own account and may incur charges from the provider. The author has no commercial, organizational, or promotional affiliation with Google, Typesafe (Jev), OpenAI, or any other third-party API provider.

## Error Handling and Debugging

- All public entry points (`window.Decision.*`, `/decision-*`, **Test Connection**, and World Info scanning) emit a single brief toast per call based on its final outcome: `error`, `warning` (succeeded after intermediate errors), or `success`. Clicking an error or warning toast copies the full untruncated non-secret details to the clipboard.
- Error toasts are controlled by **Show error notifications** (or **Debug logging**); warning and success toasts are shown when **Debug logging** is enabled. **Test Connection** always shows its result.
- `createNotificationReporter` / `createErrorReporter` deduplicate repeated error objects across nested call chains; HTTP errors retain the full untruncated response body and multi-key failures append only the non-secret `keyId`.
- Per-round World Info `console.debug` summaries also list the activated entries with their title and opening snippet (truncated when long).
- Enable **Debug logging** to inspect `[Decision][Debug]` call arguments, request/response payloads, bucketing, and fallback events in the browser console.

## Unit Tests

All test files use Node.js's built-in `node:test` runner with zero external dependencies:

```bash
node --test tests/*.test.mjs
```

## License

Released under the **GNU Lesser General Public License v3.0 (LGPL-3.0)**. See [LICENSE](LICENSE) and the companion [COPYING](COPYING) (GPL-3.0).
