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
  5. build AgentContext (capabilities, location, time, notifications, chat history)
  6. generateResponse() → Mastra Agent.generate() with text + image content parts
  7. output: session.layouts.showTextWall() for HUD, AudioManager.speak() (TTS) for speaker
  8. save the turn to ChatHistoryManager, broadcast AI message + "idle" state
```

The React frontend (`src/frontend/`) is a separate concern: it authenticates via `@mentra/react`'s `useMentraAuth()`, then drives a chat UI (`ChatInterface`) that subscribes to the `/api/chat/stream` SSE endpoint for live messages/transcription/photos, and a hidden `DebugOverlay` (10-tap gesture or dev mode) for TTS testing, sound testing, and system logs.

## Where the AI actually lives

There are **two separate AI touchpoints**, both calling Google's Gemini API — one is Mastra-wrapped and live, the other is a raw-fetch helper that exists but isn't wired into the runtime pipeline:

### 1. The main conversational agent (live, in production path)

- **`src/server/agent/MentraAgent.ts`** — `createMentraAgent()` builds a fresh Mastra `Agent` per query (not a singleton — instructions depend on per-query context like device capabilities and whether a photo was captured). `generateResponse()` is the entry point called by `QueryProcessor`; it calls `agent.generate([...])` with `maxSteps: 5` and a multimodal content array (`text` + `image` parts, current photo first, then up to 2 previous photos each with a `[CURRENT photo]` / `[PREVIOUS photo N]` label so the model doesn't answer about a stale image).
- **Model**: `AGENT_SETTINGS.model` in `src/server/constants/config.ts` — `` `google/${process.env.LLM_MODEL || 'gemini-3.1-flash-lite-preview'}` ``. Swappable purely via the `LLM_MODEL` env var (Mastra/AI-SDK provider-prefixed string, so switching provider would mean changing the `google/` prefix too — see `LLM_PROVIDER` used only for the *display* string in the prompt, not for actually selecting a provider).
- **System prompt**: built fresh per query by `src/server/agent/prompt.ts` → `buildSystemPrompt()`. It's assembled from sections: identity (tells the model its own name/model/provider — `LLM_MODEL`/`LLM_PROVIDER` are injected directly into the prompt text so the assistant can honestly answer "what model are you?"), device capabilities (what hardware is/isn't present — this changes tool-use and refusal behavior), response length (hard word caps: 15 words for HUD, 17/50/100 for speaker QUICK/STANDARD/DETAILED — `classifyResponseMode()` picks the mode via regex on the query), tool usage guidance, vision instructions (only included if a camera exists AND a photo was actually captured this turn), context (location/weather/time/notifications/conversation history), and TTS-specific or display-specific output formatting.
- **Tools** (`src/server/agent/tools/`), all Mastra `createTool()` + Zod schemas:
  - `search.tool.ts` — web search via **Jina AI** (`s.jina.ai`, `X-Respond-With: no-content` for fast SERP snippets, top 5 results). Requires `JINA_API_KEY`; degrades to "not available" text if missing. Prompt explicitly caps the agent at one search call per query.
  - `calculator.tool.ts` — arithmetic via `expr-eval`'s `Parser` (no `eval()`).
  - `thinking.tool.ts` — a scratchpad tool; logs the model's reasoning server-side but returns nothing to the user (no visible chain-of-thought).
- **maxSteps: 5** bounds tool-call iterations per query (`AGENT_SETTINGS.maxSteps`).

### 2. The visual query classifier (implemented, currently unused at runtime)

- **`src/server/agent/visual-classifier.ts`** — `isVisualQuery()` makes a **raw `fetch()` to the Gemini REST API directly** (`generativelanguage.googleapis.com/v1beta/models/{MODEL}:generateContent`), bypassing Mastra entirely for speed (~200-300ms). It's a yes/no classifier (`temperature: 0`, `maxOutputTokens: 3`) asking "would a photo help answer this query", with an extensive prompt handling figurative language ("I see what you mean" ≠ visual).
- **Current status**: the live pipeline (`TranscriptionManager.processCurrentQuery`) hardcodes `isVisual: true` and always attaches whatever photo was captured — the comment there reads *"Always pass the photo — no classifier, image is always included in context"*. `isVisualQuery()` is exercised only by the eval suite (`bun run test:visual*`) against fixture datasets in `src/server/test/eval-tests/visual/fixtures/`. Treat it as a validated-but-shelved component: don't assume it's gating what's sent to the main agent today.
- Uses `GOOGLE_GENERATIVE_AI_API_KEY` and the same `LLM_MODEL` env var as the main agent, but calls the API directly rather than through Mastra's model layer.

### Other external AI/data APIs (non-LLM)

- **Google Maps Geocoding API** (`LocationManager.refreshGeocoding`) — reverse-geocodes GPS coordinates into street/neighborhood/city/state/country, cached 10 min or until the user moves >~1km. Requires `GOOGLE_MAPS_API_KEY`.
- **Google Weather API** (`LocationManager.refreshWeather`) — current conditions, cached 30 min, only fetched when the query is weather-related (`isWeatherQuery()` keyword match). Requires `GOOGLE_WEATHER_API_KEY`.
- **Jina AI Search** — see tools above.
- Location/weather fetches only happen when `LocationManager.queryNeedsLocation()` (keyword-based in `utils/location-keywords.ts`) returns true, to avoid a Maps/Weather call on every single query.

## Key implementation quirks worth knowing before touching this code

- **Wake word detection is regex-based, not ML** (`src/server/utils/wake-word.ts`). It builds fuzzy regexes per wake phrase to tolerate Deepgram splitting a word across utterance boundaries (e.g. "hey mentr" + "a, what time..."), including a residue-stripper for leftover fragments in the *next* utterance.
- **Photo is pre-captured at wake-word time**, in parallel with transcript accumulation, not after the query text is finalized — this hides camera latency behind the user's speech. `QueryProcessor` falls back to a fresh capture (10s cap) only if no pre-photo exists.
- **`AudioManager.speak()` deliberately does not use the SDK's `session.audio.speak()`** — it rebuilds the TTS URL itself because the SDK's URL builder mishandles this app's `/ws/miniapp` WebSocket path.
- **Session lifecycle uses a 60s soft-remove grace period** (`SessionManager` + `MentraAI.onStop`) so a quick glasses reconnect (e.g. brief signal drop) preserves conversation history and in-memory state instead of tearing the `User` down.
- **Chat history is in-memory only** — `ChatHistoryManager` docstring says "MongoDB persistence is disabled for MVP." The `Conversation` Mongoose schema (`db/schemas/conversation.schema.ts`) exists but nothing currently writes to it; only `UserSettings` (theme, chat-history-enabled flag) is actually persisted to MongoDB.
- **Auth model**: three Hono sub-apps in `routes/routes.ts` — `publicApi` (no auth), `protectedApi` (authenticated, works without live glasses — settings), `sessionApi` (authenticated + requires a live `User` in `SessionManager`, else 404). See `issues/auth-by-default/` for the design rationale.
- **`issues/` directory** holds design docs and postmortems for specific bugs/features (race conditions, reconnect handling, wake-word cutoff, etc.) — check there before re-investigating a previously-solved edge case.
- **`ARCHITECTURE_PLAN.md`** at the repo root is the original pre-implementation design doc — useful for intent/history, but this CLAUDE.md and the code itself are the source of truth for current behavior since the plan predates some implementation decisions (e.g. the visual classifier ended up unused).

## Environment variables

| Variable | Required | Used by |
|---|---|---|
| `PORT` | no (default 3000) | `src/index.ts` |
| `PACKAGE_NAME` | **yes** | `src/index.ts` — must match the MentraOS console app registration |
| `MENTRAOS_API_KEY` | **yes** | `src/index.ts` — glasses session auth |
| `COOKIE_SECRET` | no (falls back to API key) | `src/index.ts` |
| `LLM_MODEL` | no (default `gemini-3.1-flash-lite-preview`) | `agent/MentraAgent.ts` via `config.ts`, `agent/prompt.ts`, `agent/visual-classifier.ts` |
| `LLM_PROVIDER` | no (default `Google`, display-only) | `agent/prompt.ts` |
| `GOOGLE_GENERATIVE_AI_API_KEY` | for the visual classifier / Gemini calls | `agent/visual-classifier.ts` |
| `GOOGLE_MAPS_API_KEY` | for location/reverse-geocoding | `manager/LocationManager.ts` |
| `GOOGLE_WEATHER_API_KEY` | for weather answers | `manager/LocationManager.ts` |
| `JINA_API_KEY` | for web search tool | `agent/tools/search.tool.ts` |
| `MONGODB_URI` | for persisted user settings (skips silently if unset) | `db/connection.ts` |
| `PUBLIC_URL` | for processing/start sound effects served to glasses | `manager/TranscriptionManager.ts`, `manager/QueryProcessor.ts`, `api/debug.ts` |
| `NODE_ENV` | no | dev-only routes, HMR, debug overlay auto-open |

Note: only `PORT`, `PACKAGE_NAME`, `MENTRAOS_API_KEY` are documented in `.env.example` today — the rest above are inferred from code and should probably be added there too if you're setting up a new environment.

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
