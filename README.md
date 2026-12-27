# Extension-Decision

English | [简体中文](README_zh.md)

[![License: LGPL-3.0](https://img.shields.io/github/license/lesser0/Extension-Decision)](LICENSE) [![Unit Tests](https://github.com/lesser0/Extension-Decision/actions/workflows/test.yml/badge.svg)](https://github.com/lesser0/Extension-Decision/actions/workflows/test.yml)

Semantic World Info activation for SillyTavern using Decisions APIs (`noul`, `choice`, `score`), plus a decision interface for STscript and other extensions. It evaluates relevance from the active chat, character fields, Author's Note, and scannable extension prompts instead of matching literal keywords, regex, or vectors.

## Use Cases

- **Messy or brittle keywords**: A lorebook entry for a local fixer only has the keyword `Marlowe`, so talking about "the broker down by the docks" misses it. Meanwhile, a long entry on regional tax law uses the keyword `coin`, pulling the whole entry in whenever someone pays for a drink. Decision checks whether the entry is actually relevant to the current scene.
- **Too many Constant (blue) entries**: Large character cards and lorebooks often mark dozens of locations, factions, and side characters as Constant so they won't be missed, taking up context on every turn. Switch the ones you don't always need to Normal (green) and leave their keywords empty. Decision can still activate them from their title and content when they come up.
- **Chatting in English with a foreign-language card**: If you play a Japanese card whose lorebook keys are in Japanese (e.g., `seitokai`, `kekkai`, `bunkasai`) while chatting in English ("the student council president puts up a barrier before the school festival"), literal keyword matching won't fire. Decision matches meaning across languages without requiring you to translate the keys.
- **Natural-language conditions for card authors**: When a trigger is hard to express with keywords or regex, add a condition wrapped in `~...~` while keeping regular keywords as fallback for users without this extension. For example, keep `lie, hide` and add `~Activate when {{user}} is bluffing, dodging the question, or hiding something~`.
- **Variable-based conditions**: Macros inside keys are evaluated without side effects, so you can combine chat variables with scene context, e.g. `~Current trust is {{getvar::trust}}; activate only when trust >= 70 and {{user}} asks about {{char}}'s past~`.
- **Loading rules or style prompts only when needed**: Combat rules, pacing notes, or formatting guidelines don't have to sit in your constant prompt during casual scenes. Put them in Normal entries with a condition like `~Activate during a fight or chase~` so they only load when relevant.
- **Semantic checks in STscript and extensions**: `/decision-decide` and `window.Decision` support `noul` (yes/no), `choice`, and `score`, so Quick Replies or other extensions can classify scene mood to switch BGM or rate an action to update RPG variables without another call to your main model.

## Features

- **Marked keyword overrides (`~...~` / `～...～`)**: Wrap decision-only conditions in single tildes (`~~...~~` is ignored). When present, only the unwrapped marked text is sent to the Decision API, and unmarked secondary filter keys are skipped when primary keys have markers. Original keys remain untouched for native fallback.
- **Native World Info compatibility**: Keeps constant/disabled entries, trigger and character filters, `@@activate` / `@@dont_activate`, timed effects (`delay` / `sticky` / `cooldown`), selective logic hints, recursion and delayed recursion (including single-step mode when global **Max Recursion Steps** is `1`), inclusion groups, probability, token budget, and dry-run isolation.
- **Side-effect-free macros**: Works with both experimental and legacy macro engines while neutralizing state-mutating macros (`setvar`, `addvar`, `incvar`, etc.) so chat variables are never modified.
- **Context slicing & native fallback**: Splits large batches by token/question limits and scans oversized contexts from newest to oldest, skipping entries once activated. Skips quiet generations or unconfigured setups; if requests fail, it aborts remaining calls and restores original keys and deferred Vector Storage entries for SillyTavern's native matching.
- **Multi-API failover & multi-key rotation**: Configure multiple APIs in priority order and multiple keys per host. On retryable errors (rate limits, auth, server/network errors), untried keys are tried first before failing over unfinished items to the next enabled API, repacked for that API's limits.
- **Public API**: Exposes `/decision-*` slash commands and `window.Decision` for `noul`, `choice`, and `score`.
- **Native security**: API keys are stored server-side through SillyTavern 1.20.0 `providerRequests` and remain invisible to the extension. Server Plugin is not required.

## Screenshot

![Decision settings panel](docs/settings.png)

## Requirements

- **SillyTavern**: `>= 1.20.0` (requires the `providerRequests` v1 API)
- **Decision API account and key**: Provide an API key for the selected provider or compatible endpoint

## Installation

Install through SillyTavern's built-in extension manager:

1. Open SillyTavern and go to the **Extensions** panel.
2. Click **Install extension**.
3. Enter the repository URL:
   ```text
   https://github.com/lesser0/Extension-Decision
   ```
4. Confirm the installation and reload the page when prompted.

> Extension data can be cleared with **Clean extension data** in the extension manager, resetting all settings to their defaults.

## Quick Start

1. Open **Extensions > Decision** and expand **Connection**.
2. Click **Add API** (or edit the default entry) to open the connection editor.
3. Choose an **API Format** (defaults to `Gemini Decisions`) and optionally fill in **Name**, **API Endpoint**, and **Model**.
4. Click **Manage API Key** and save one or more keys for the active host in SillyTavern's Key Manager.
5. Click **Test Connection** to check this entry (does not fail over), then click **Save**.
6. Keep **Enable for World Info** checked.

## Settings

### Connection (collapsed by default)

- **API list**: Add, drag to reorder, toggle, edit in a popup, or delete entries. Requests try enabled entries from top to bottom. Existing single-API settings migrate automatically into the first entry.
- **API Endpoint (optional)**: Accepts `http://` or `https://` URLs only; embedded credentials are not allowed. **Auth Method** follows the selected format, and **API Key** is stored server-side via `providerRequests`.
- **Budget overrides (optional)**: Adjust **Max Context Length** (`1024–2000000`), **Question Context Reserve** (`64–2000000`), and **Max Questions per Batch** (`1–10000`). Leave empty to use the format defaults below.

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
| Confidence Threshold (optional) | `0.2` | Minimum `confidence` required when provided by the API; leave empty to disable |
| Scan Depth (optional) | Empty | Overrides global and per-entry World Info scan depths; leave empty to follow World Info settings |
| Max Recursion Depth (optional) | `2` | Follows the global **Recursive Scan** toggle. `0` = no limit; leave empty to follow global recursion settings. Shows a warning if global **Max Recursion Steps** is lower |
| Show error notifications | On | Shows one brief toast per call on failure; click error or warning toasts to copy the full non-secret details (**Test Connection** always notifies) |
| Debug logging | Off | Logs `[Decision][Debug]` request/response, bucketing, fallback, and per-round activated entries (title and opening snippet) to the console without plaintext keys, and enables warning/success toasts |

## Testing Status

- **Gemini Decisions** and **Jev / System One**: Live-tested with SillyTavern 1.20.0+ and built-in Vector Storage.
- **OpenAI Decisions**: Wire encoding, response normalization, and budget splitting are unit-tested; not yet live-tested against a real endpoint.
- **Text Completion connections**: Not separately live-tested.

## Slash Commands

| Command | Description |
| --- | --- |
| `/decision-wi-enabled [on\|off\|true\|false\|toggle]` | Gets or sets whether Decision is enabled for World Info |
| `/decision-threshold [0–1]` | Gets or sets the activation threshold |
| `/decision-confidence [0–1\|none\|clear\|null]` | Gets, sets, or clears the confidence threshold |
| `/decision-scan-depth [0–1000\|none\|clear\|null]` | Gets, sets, or clears the scan depth override |
| `/decision-wi-max-recursion [0–100\|none\|clear\|null]` | Gets, sets, or clears the max recursion depth override (`0` = no limit) |
| `/decision-decide [args] <question text or JSON>` | Runs a single decision evaluation without modifying saved settings |

### `/decision-decide` Arguments

- `type`: Question type for plain text input (`noul`, `choice`, or `score`; default `noul`).
- `criteria`: JSON object or array of options or rubric levels for plain text input (do not wrap named JSON arguments in single quotes in STscript).
- `input`: Custom context text; omit to build the default context from the active chat.
- `threshold` / `confidence` / `scan_depth` / `max_recursion` / `max_context` / `question_reserve` / `max_questions`: Per-call overrides.
- `return`: Output format (`object` default, `bool`, `noul`, `choice`, `score`, `ids`, or standard STscript object return formats).

```stscript
/decision-decide return=bool "Are the speakers discussing travel plans?" | /echo
/decision-decide type=choice criteria={"calm":"Calm","tense":"Tense","angry":"Angry"} return=choice "What is the mood of the scene?" | /echo
/decision-decide max_context=4096 max_questions=2 ["Is magic involved?","Is combat involved?","Is trade involved?"] | /echo
```

## JavaScript API (`window.Decision`)

When enabled, the extension exposes a frozen global object at `window.Decision`:

- **Constants**: `QUESTION_TYPES`, `API_FORMATS`, `AUTH_MODES`
- **Methods**:
  - `getDecisionSettings()`: Returns a copy of non-secret setting fields.
  - `setDecisionSettings(patch)`: Validates and persists supported settings, syncing the UI.
  - `buildDefaultInput({ scanDepth })`: Builds the default decision context string from the active chat.
  - `decide(questions, options)`: Accepts a string, question object, array, or map; supports mixed `noul` / `choice` / `score` questions and `AbortSignal`.
  - `decideNoul(instructions, options)` / `decideChoice(instructions, choicesOrCriteria, options)` / `decideScore(instructions, levelsOrCriteria, options)`: Single-question convenience helpers.

## Data Handling, Costs, and Affiliation

- **When data is sent**: Nothing is sent before you configure a valid endpoint and API key. No requests are sent when **Enable for World Info** is off or during quiet generations.
- **Where data is sent**: Only to the selected format's default endpoint (`generativelanguage.googleapis.com`, `api.typesafe.ai`, or `api.openai.com`) or a custom endpoint you configure. There is no telemetry, analytics, or hidden tracking.
- **What data is sent**:
  - **Test Connection**: Only a fixed probe text (`Ping test.`) and a single connectivity question.
  - **World Info scan**: The assembled context plus each candidate entry's title, trigger hints, filter hints, and macro/regex-processed content snippet (up to 5000 characters).
  - **`/decision-decide` / `window.Decision.decide*`**: Caller-provided `input` (or the default assembled chat context if omitted) and the question definitions.
- **Key security**: API keys are stored server-side via SillyTavern 1.20.0+ `providerRequests`, are never written to `extensionSettings`, and are never logged or returned in plaintext.
- **Costs and affiliation**: Third-party decision APIs require your own account and may incur provider charges. The author has no commercial, organizational, or promotional affiliation with Google, Typesafe (Jev), OpenAI, or any other third-party API provider.

## Unit Tests

Uses Node.js's built-in `node:test` runner with zero external dependencies:

```bash
node --test tests/*.test.mjs
```

## License

Released under the **GNU Lesser General Public License v3.0 (LGPL-3.0)**. See [LICENSE](LICENSE) and the companion [COPYING](COPYING) (GPL-3.0).
