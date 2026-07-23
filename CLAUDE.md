# CLAUDE.md

Guidance for Claude Code (and other agents) working in this repository.

## What this is

Mentra AI is the voice-first AI assistant app for MentraOS smart glasses ("Hey Mentra..."). It's a Bun-native fullstack app: a Hono backend that implements the MentraOS `AppServer` protocol (glasses WebSocket session, transcription, camera, audio, display) plus a React webview frontend (chat UI + debug tools), served from a single `bun src/index.ts` process.

Two device classes are supported and the whole app branches on which one is connected:
- **HUD glasses** (e.g. Even Realities G1): mic + display, no camera/speaker. Text-only responses shown on a heads-up display.
- **Camera glasses** (e.g. Mentra Live): mic + camera + speaker, no display. Spoken responses, can see what the user sees.

## Tech stack

- **Runtime**: Bun (not Node) — `bun --watch src/index.ts` for dev, `bun src/index.ts` for prod. Bun's own `Bun.serve()` hosts both the HTML-imported React frontend and the Hono backend.
- **Backend framework**: Hono, wrapped by `@mentra/sdk`'s `AppServer` class.
- **AI agent**: `@mastra/core` (Mastra) `Agent`, model `google/gemini-3.1-flash-lite-preview` by default via Vercel AI SDK-style provider strings.
- **DB**: MongoDB via Mongoose — currently used only for user settings (theme); conversation history is in-memory only (see "Known gaps" below).
- **Frontend**: React 19 + Tailwind v4 + Radix UI + framer-motion, built with Bun's bundler (`bun-plugin-tailwind` + a custom `plugins/react-dedupe.ts` plugin to prevent duplicate React copies from `@mentra/react`).
- **Deployment**: Docker (pinned `oven/bun:1.3.10`) → Porter, GitHub Actions triggers on push to `dev` (dev env) and presumably a prod workflow (`porter_app_mentra-ai-2-prod_4689.yml`).

## Architecture at a glance

```
MentraOS glasses  ──WebSocket──▶  MentraAI (AppServer)  ──▶  User (per-user state)
                                                                 ├─ TranscriptionManager  (wake word, STT accumulation)
                                                                 ├─ PhotoManager          (camera capture, current+2 previous)
                                                                 ├─ LocationManager       (GPS → geocode → weather, cached)
                                                                 ├─ NotificationManager   (phone notifications, 5 min TTL)
                                                                 ├─ ChatHistoryManager    (in-memory conversation turns)
                                                                 ├─ AudioManager          (TTS playback)
                                                                 ├─ StorageManager        (MentraOS Simple Storage prefs)
                                                                 ├─ InputManager          (button/touchpad events)
                                                                 └─ QueryProcessor        (orchestrates the pipeline below)

QueryProcessor.processQuery():
  1. read live hardware capabilities from session.capabilities (hasDisplay/hasCamera/hasSpeaker)
  2. resolve photo (pre-captured at wake-word time, or fallback capture with a 10s cap)
  3. broadcast user message + "processing" state to the webview via SSE
  4. fetch location/weather if the query needs it (keyword-based, cached)
  5. build AgentContext (capabilities, location, time, notifications) + chat history messages
  6. generateResponse() → POST to the externally-hosted Hermes Agent's /v1/chat/completions
  7. output: session.layouts.showTextWall() for HUD, AudioManager.speak() (TTS) for speaker
  8. save the turn to ChatHistoryManager, broadcast AI message + "idle" state
```

The React frontend (`src/frontend/`) is a separate concern: it authenticates via `@mentra/react`'s `useMentraAuth()`, then drives a chat UI (`ChatInterface`) that subscribes to the `/api/chat/stream` SSE endpoint for live messages/transcription/photos, and a hidden `DebugOverlay` (10-tap gesture or dev mode) for TTS testing, sound testing, and system logs.

## Where the AI actually lives

There are **two separate AI touchpoints** with two separate backends: the main conversational agent now talks to an externally-hosted **Hermes Agent** (NousResearch) gateway; a second, still-shelved component calls Google's Gemini API directly.

### 1. The main conversational agent (live, in production path) — Hermes Agent

The app no longer runs its own LLM agent or defines its own tools. It calls out to a self-hosted [Hermes Agent](https://hermes-agent.nousresearch.com/docs) instance over HTTP and lets Hermes' own reasoning and tools (including web search) do the work.

- **Hermes Agent is not a hosted API** — it's an MIT-licensed, self-hosted CLI/gateway process (Python + Node) that someone runs themselves (`hermes gateway`, with `API_SERVER_ENABLED=true`) against whatever LLM provider *it's* configured with (OpenRouter, Anthropic, Nous Portal, etc.). That gateway exposes an **OpenAI-compatible HTTP API** (default port 8642). This app assumes that gateway is **already running somewhere external** — `HERMES_API_URL`/`HERMES_API_KEY` point at it. This repo does not build, deploy, or manage the Hermes process itself.
- **`src/server/agent/MentraAgent.ts`** — `generateResponse()` is the entry point called by `QueryProcessor`. It builds an OpenAI-format `messages` array (`system` + one `user`/`assistant` pair per turn from `ChatHistoryManager.getRecentTurns()` + a final multimodal `user` message with `text` and `image_url` parts) and `POST`s it to `` `${HERMES_API_URL}/chat/completions` `` with `Authorization: Bearer ${HERMES_API_KEY}`, non-streaming, guarded by a 30s `AbortController` timeout. The response text is `data.choices[0].message.content` — standard OpenAI chat-completions shape.
- **Photos** are sent as `{type:"image_url", image_url:{url: "data:<mime>;base64,..."}}` parts — current photo first, then up to 2 previous photos, each preceded by the same `[CURRENT photo]` / `[PREVIOUS photo N]` label text part as before, so the model doesn't answer about a stale image. This depends on the externally-hosted Hermes instance being configured with a vision-capable provider — that's outside this repo's control.
- **Model**: `HERMES_SETTINGS.model` in `src/server/constants/config.ts`, defaulting to `hermes-agent`. Per Hermes' own docs this field is **cosmetic** — the real underlying LLM is chosen server-side on the Hermes host and isn't something this app can see or control.
- **System prompt**: still built fresh per query by `src/server/agent/prompt.ts` → `buildSystemPrompt()`, sent as the `system` message (Hermes layers this on top of its own default system prompt rather than replacing it). Sections: identity (now identifies at the agent-platform level — "powered by Hermes Agent, from Nous Research" — rather than naming a specific foundation model, since that's no longer knowable), device capabilities, response length (unchanged hard word caps), a **tool use boundary** section (see below), vision/vision-failed, context (location/weather/time/notifications — conversation history no longer lives here, see next point), and TTS/display formatting.
- **Conversation history** moved out of prompt text and into real `messages`: `ChatHistoryManager.getRecentTurns()` becomes alternating `{role:"user"}`/`{role:"assistant"}` messages ahead of the current turn, instead of a "Conversation History" block inside the system prompt.
- **Tools are gone from this codebase.** Hermes runs with its **default `hermes-api-server` toolset**, which is broad — web search, terminal, file read/write, browser automation, code execution, cron/scheduling, and (if configured) home automation — all available to a spoken query, not scoped down by this app. The `buildToolBoundarySection()` in `prompt.ts` is the mitigation: it explicitly tells the model this is a real-time voice/HUD assistant, not a dev session, and that terminal/file/code-execution/cron/home-automation tools should never fire unless the user names that exact capability. This is prompt-level guidance, not a hard restriction — the capability remains available server-side on the Hermes host. There is no calculator tool anymore; arithmetic is left to the model directly.
- No client-side tool-call visibility exists anymore (non-streaming `/v1/chat/completions`), so the HUD no longer shows a distinct "Searching..." status while Hermes' web search tool runs — only "Thinking..." during the call.

### 2. The visual query classifier (implemented, currently unused at runtime) — unchanged by the Hermes migration

- **`src/server/agent/visual-classifier.ts`** — `isVisualQuery()` makes a **raw `fetch()` to the Gemini REST API directly** (`generativelanguage.googleapis.com/v1beta/models/{MODEL}:generateContent`), completely independent of the main agent, for speed (~200-300ms). It's a yes/no classifier (`temperature: 0`, `maxOutputTokens: 3`) asking "would a photo help answer this query", with an extensive prompt handling figurative language ("I see what you mean" ≠ visual).
- **Current status**: the live pipeline (`TranscriptionManager.processCurrentQuery`) hardcodes `isVisual: true` and always attaches whatever photo was captured — the comment there reads *"Always pass the photo — no classifier, image is always included in context"*. `isVisualQuery()` is exercised only by the eval suite (`bun run test:visual*`) against fixture datasets in `src/server/test/eval-tests/visual/fixtures/`. Treat it as a validated-but-shelved component: don't assume it's gating what's sent to the main agent today.
- Uses `GOOGLE_GENERATIVE_AI_API_KEY` and `LLM_MODEL` — these env vars are now scoped **only** to this classifier, not the main agent (which uses `HERMES_MODEL` instead).

### Other external AI/data APIs (non-LLM)

- **Google Maps Geocoding API** (`LocationManager.refreshGeocoding`) — reverse-geocodes GPS coordinates into street/neighborhood/city/state/country, cached 10 min or until the user moves >~1km. Requires `GOOGLE_MAPS_API_KEY`.
- **Google Weather API** (`LocationManager.refreshWeather`) — current conditions, cached 30 min, only fetched when the query is weather-related (`isWeatherQuery()` keyword match). Requires `GOOGLE_WEATHER_API_KEY`.
- Location/weather fetches only happen when `LocationManager.queryNeedsLocation()` (keyword-based in `utils/location-keywords.ts`) returns true, to avoid a Maps/Weather call on every single query.
- Web search is now Hermes' own `web_search` tool, not a locally-defined tool — see above.

## Key implementation quirks worth knowing before touching this code

- **Wake word detection is regex-based, not ML** (`src/server/utils/wake-word.ts`). It builds fuzzy regexes per wake phrase to tolerate Deepgram splitting a word across utterance boundaries (e.g. "hey mentr" + "a, what time..."), including a residue-stripper for leftover fragments in the *next* utterance.
- **Photo is pre-captured at wake-word time**, in parallel with transcript accumulation, not after the query text is finalized — this hides camera latency behind the user's speech. `QueryProcessor` falls back to a fresh capture (10s cap) only if no pre-photo exists.
- **`AudioManager.speak()` deliberately does not use the SDK's `session.audio.speak()`** — it rebuilds the TTS URL itself because the SDK's URL builder mishandles this app's `/ws/miniapp` WebSocket path.
- **Session lifecycle uses a 60s soft-remove grace period** (`SessionManager` + `MentraAI.onStop`) so a quick glasses reconnect (e.g. brief signal drop) preserves conversation history and in-memory state instead of tearing the `User` down.
- **Chat history is in-memory only** — `ChatHistoryManager` docstring says "MongoDB persistence is disabled for MVP." The `Conversation` Mongoose schema (`db/schemas/conversation.schema.ts`) exists but nothing currently writes to it; only `UserSettings` (theme, chat-history-enabled flag) is actually persisted to MongoDB.
- **Auth model**: three Hono sub-apps in `routes/routes.ts` — `publicApi` (no auth), `protectedApi` (authenticated, works without live glasses — settings), `sessionApi` (authenticated + requires a live `User` in `SessionManager`, else 404). See `issues/auth-by-default/` for the design rationale.
- **`issues/` directory** holds design docs and postmortems for specific bugs/features (race conditions, reconnect handling, wake-word cutoff, etc.) — check there before re-investigating a previously-solved edge case.
- **`ARCHITECTURE_PLAN.md`** at the repo root is the original pre-implementation design doc — useful for intent/history, but this CLAUDE.md and the code itself are the source of truth for current behavior since the plan predates some implementation decisions (e.g. the visual classifier ended up unused, and the original Mastra-based agent was later replaced by the Hermes Agent integration).
- **The main agent has a hard external dependency**: `generateResponse()` throws immediately if `HERMES_API_URL`/`HERMES_API_KEY` aren't set, and every query blocks on a network call to a gateway this repo doesn't run or deploy. If that gateway is down, slow, or misconfigured, every query falls back to `QueryProcessor`'s generic "I had trouble processing that" response (the `try/catch` around `generateResponse()` already handles this) — there's no local fallback model.

## Environment variables

| Variable | Required | Used by |
|---|---|---|
| `PORT` | no (default 3000) | `src/index.ts` |
| `PACKAGE_NAME` | **yes** | `src/index.ts` — must match the MentraOS console app registration |
| `MENTRAOS_API_KEY` | **yes** | `src/index.ts` — glasses session auth |
| `COOKIE_SECRET` | no (falls back to API key) | `src/index.ts` |
| `HERMES_API_URL` | **yes** | `agent/MentraAgent.ts` via `config.ts` — base URL of the externally-hosted Hermes gateway's OpenAI-compatible API |
| `HERMES_API_KEY` | **yes** | `agent/MentraAgent.ts` via `config.ts` — bearer token matching the Hermes gateway's `API_SERVER_KEY` |
| `HERMES_MODEL` | no (default `hermes-agent`, cosmetic) | `agent/MentraAgent.ts` via `config.ts` |
| `HERMES_DISPLAY_NAME` / `HERMES_DISPLAY_PROVIDER` | no (default `Hermes Agent` / `Nous Research`) | `agent/prompt.ts` — self-identity text only |
| `LLM_MODEL` | no (default `gemini-3.1-flash-lite-preview`) | `agent/visual-classifier.ts` **only** (not the main agent anymore) |
| `GOOGLE_GENERATIVE_AI_API_KEY` | for the visual classifier / Gemini calls | `agent/visual-classifier.ts` |
| `GOOGLE_MAPS_API_KEY` | for location/reverse-geocoding | `manager/LocationManager.ts` |
| `GOOGLE_WEATHER_API_KEY` | for weather answers | `manager/LocationManager.ts` |
| `MONGODB_URI` | for persisted user settings (skips silently if unset) | `db/connection.ts` |
| `PUBLIC_URL` | for processing/start sound effects served to glasses | `manager/TranscriptionManager.ts`, `manager/QueryProcessor.ts`, `api/debug.ts` |
| `NODE_ENV` | no | dev-only routes, HMR, debug overlay auto-open |

Note: `.env.example` documents `PORT`, `PACKAGE_NAME`, `MENTRAOS_API_KEY`, `HERMES_API_URL`, `HERMES_API_KEY` — the rest above are inferred from code and should probably be added there too if you're setting up a new environment. `JINA_API_KEY` is gone — web search is now Hermes' own tool.

## Commands

```bash
bun install                # install deps
bun run dev                 # dev server with HMR (NODE_ENV=development)
bun run start                # production start
bun run test                 # full unit test suite (src/server/test/)
bun run test:visual[:easy|:medium|:hard|:realistic]   # visual classifier eval, real Gemini calls
bun run test:prompt          # prompt-builder unit tests
bun run test:disconnect      # session disconnect unit tests
bun run ngrok                # expose local dev server for MentraOS glasses testing
```

## Conventions to follow when editing

- Managers are one-per-responsibility, instantiated in `User` (`src/server/session/User.ts`), each holding a back-reference to `User` for `appSession`/`userId` access — follow this pattern for new per-user state rather than adding globals.
- `api/*.ts` files export pure handler functions taking a Hono `Context`; routing tables live only in `routes/routes.ts` — don't inline route definitions elsewhere.
- New backend endpoints: pick the right sub-app in `routes.ts` (public / protected / session) based on whether the handler needs a live glasses session — see `utils/auth.ts` for the `AuthContext`/`SessionContext` typing pattern.
- Device-capability branching (`hasDisplay`/`hasCamera`/`hasSpeakers`) should always read live from `session.capabilities`, not be inferred from `glassesModel` or from each other — a HUD device can also carry a speaker, camera-only devices can't be assumed to have one.
- When touching prompt text in `agent/prompt.ts`, remember the two very different output channels (spoken TTS vs. glanceable HUD text) have separate formatting rules — don't merge them.
