<p align="center">
  <img src="https://imagedelivery.net/nrc8B2Lk8UIoyW7fY8uHVg/97f4b31b-f239-444d-4cc4-82ee94f5be00/square" alt="Mentra AI" width="120" height="120" />
</p>

<h1 align="center">Mentra AI</h1>

<p align="center">
  <strong>Voice-first AI assistant for smart glasses</strong>
</p>

<p align="center">
  Say "Hey Mentra", ask a question, and get a concise spoken or displayed response.<br/>
  See what you see. Search the web. Remember context.
</p>

---

## What It Does

Mentra AI is a voice assistant app for [MentraOS](https://docs.mentra.glass) smart glasses. It adapts its behavior — and its underlying prompt — to whatever hardware is actually connected, and delivers responses in the format that hardware supports.

- **Voice activation** — say "Hey Mentra" (or close variants tolerant of transcription drift) to start listening
- **Vision** — on camera-equipped glasses, a photo is captured the moment the wake word fires and passed to the model alongside the query
- **Web search & agentic tools** — the assistant is backed by [Hermes Agent](https://hermes-agent.nousresearch.com/docs) (Nous Research), which brings its own web search and reasoning — no locally-defined tools to maintain
- **Location & weather aware** — reverse-geocodes GPS and fetches weather only when the query needs it, with per-session caching
- **Conversation memory** — recent turns (up to 30, within a 1-hour window) are folded into the prompt for follow-up questions
- **Phone notification context** — recent phone notifications are available to the model for situational awareness
- **Webview companion app** — a React chat UI mirrors the glasses conversation in real time via SSE, with a debug overlay for TTS/sound testing

## Supported Glasses

The app reads hardware capabilities live from the MentraOS SDK session (not hardcoded per device), but the two shapes it's designed around are:

| Type | Input | Output | Example |
|------|-------|--------|---------|
| HUD + Mic | Voice | Text on display | Even Realities G1 |
| Camera + Speaker + Mic | Voice + Camera | Spoken responses | Mentra Live |

Response length and formatting adapt accordingly: HUD responses are capped at 15 words and can use symbols (°F, $, %); spoken responses are TTS-formatted (numbers and units spelled out, no symbols) and scale from 17 to 100 words depending on query complexity.

## Architecture

Mentra AI is a single Bun process serving both a Hono-based backend (implementing the MentraOS `AppServer` glasses protocol) and a React webview frontend, built with Bun's native bundler.

```
                     ┌─────────────────────────────────────────────┐
  MentraOS glasses ──┤  MentraAI (AppServer, extends Hono)          │
  (WebSocket)         │  onSession() / onStop()                     │
                     └───────────────────┬───────────────────────────┘
                                          │
                              User (per-user state container)
                                          │
       ┌───────────┬───────────┬─────────┼─────────┬───────────┬──────────────┐
       │           │           │         │         │           │              │
Transcription   Photo     Location  Notification  Chat    Audio/Storage   QueryProcessor
  Manager      Manager     Manager    Manager    History     /Input        (orchestrator)
 (STT, wake     (camera    (GPS →     (phone     Manager   Managers
  word)         capture)   geocode →  alerts)   (in-memory
                            weather)              turns)

                                          │
                                          ▼
                          ┌───────────────────────────────┐
                          │ Hermes Agent (external HTTP)   │
                          │  POST /v1/chat/completions     │
                          │  - dynamic system prompt        │
                          │    (layered on top of Hermes'   │
                          │     own)                        │
                          │  - Hermes' own web search / etc │
                          └───────────────────────────────┘
                                          │
                                          ▼
                     HUD text-wall display  ·  TTS spoken response
```

**Query pipeline** (`QueryProcessor.processQuery`, one call per user utterance):

1. Wake word ("Hey Mentra...") is detected in the live transcription stream; a photo capture is kicked off immediately (in parallel with the rest of the utterance being spoken) so camera latency is hidden behind speech.
2. Once the user stops talking (silence timeout, tuned to give a grace period after a finalized utterance so multi-sentence queries aren't cut early), the accumulated query text and the pre-captured photo are handed to the pipeline.
3. Live hardware capabilities (`hasDisplay` / `hasCamera` / `hasSpeaker`) are read from the SDK session — never assumed from the device model.
4. If the query needs location or weather, coordinates are fetched and geocoded/weather-checked (both cached, to avoid hammering Google Maps/Weather on every turn).
5. A fresh system prompt is built for this exact query — it encodes device capabilities, response length limits, vision availability, and current context (location, time, notifications). Conversation history is sent as real chat messages alongside it.
6. `generateResponse()` calls the externally-hosted Hermes Agent gateway's `/v1/chat/completions`, which does its own reasoning and (if needed) its own tool calls server-side, and returns a final answer.
7. The response is pushed to the HUD (raw text) and/or spoken via TTS (reformatted for speech), and broadcast to the webview over SSE.
8. The turn is saved to in-memory chat history for future context.

### Backend layout (`src/server/`)

| Path | Purpose |
|---|---|
| `MentraAI.ts` | `AppServer` subclass — glasses session lifecycle (`onSession`/`onStop`), welcome message, reconnect handling |
| `agent/` | The AI agent: Hermes Agent HTTP client, system prompt builder, visual classifier |
| `manager/` | Per-user manager classes (transcription, photo, location, notifications, chat history, audio, storage, input, query orchestration) |
| `session/User.ts` | Per-user state container that composes all managers |
| `api/` | Pure handler functions for each endpoint (not routed directly) |
| `routes/routes.ts` | The single routing table — public / auth-only / session-required sub-apps |
| `db/` | Mongoose connection + schemas (conversations, user settings) |
| `utils/` | Wake word detection, TTS text formatting, location keyword matching, auth middleware |
| `constants/config.ts` | Response-length limits, cache durations, Hermes Agent connection settings |
| `test/` | Unit tests + LLM eval suite (fixture-driven) |

### Frontend layout (`src/frontend/`)

A React 19 + Tailwind v4 webview, authenticated via `@mentra/react`'s `useMentraAuth()`, that mirrors the glasses conversation:

- `pages/ChatInterface.tsx` — main chat view, subscribes to `/api/chat/stream` SSE for messages, wake-word events, and session state
- `pages/home/` — photo stream viewer, transcription feed, audio test controls
- `components/DebugOverlay.tsx` — hidden debug panel (10-tap gesture, or auto-open in dev) for TTS/sound testing and system logs
- `pages/Settings.tsx` — theme preference, synced to the backend via `/api/settings`

## Where the AI lives

- **The conversational agent** (`src/server/agent/MentraAgent.ts` + `prompt.ts`) calls an **externally-hosted [Hermes Agent](https://hermes-agent.nousresearch.com/docs) gateway** — a self-hosted, MIT-licensed agent from Nous Research that someone runs themselves (`hermes gateway`) and that exposes an OpenAI-compatible `/v1/chat/completions` endpoint. This app is a client of that gateway, not a host of it: it points at `HERMES_API_URL`/`HERMES_API_KEY` and sends a fresh, dynamically-generated system prompt plus conversation history as real chat messages on every query. Hermes handles its own reasoning and tool calls (including web search) server-side — this repo no longer defines or runs any tools itself. Multimodal input (text + up to 3 photos: current + 2 previous, as `image_url` data URLs) is sent when a camera is present, current-first with clear labeling so the model always knows which photo is live.
- **A standalone visual-query classifier** (`src/server/agent/visual-classifier.ts`) — unrelated to the Hermes migration — is a fast, low-token, direct Gemini REST API call that judges whether a query needs the camera photo to answer. It's built and covered by a fixture-based eval suite (`bun run test:visual`), but is not currently wired into the live request path — the pipeline always attaches whatever photo was captured at wake-word time.

Location and weather are handled separately via Google Maps Geocoding and Google Weather APIs — not LLM calls, just cached lookups triggered by keyword-matched queries.

**Security note**: Hermes runs with its default `hermes-api-server` toolset, which is broad (terminal, file access, browser automation, code execution, scheduling, and more), not scoped down by this app. The system prompt explicitly instructs the model to treat this as a real-time voice/HUD assistant and avoid those tools unless a user explicitly names that exact capability — but that's a prompt-level guardrail, not a hard restriction enforced by this codebase. See `CLAUDE.md` for detail.

See [`CLAUDE.md`](./CLAUDE.md) for a deeper technical walkthrough (env vars, implementation quirks, conventions).

## Getting Started

### Prerequisites

1. Install MentraOS: [get.mentraglass.com](https://get.mentraglass.com)
2. Install Bun: [bun.sh](https://bun.sh/docs/installation)
3. Set up ngrok: `brew install ngrok` and create a [static URL](https://dashboard.ngrok.com/)

### Register Your App

1. Go to [console.mentra.glass](https://console.mentra.glass/)
2. Sign in and click "Create App"
3. Set a unique package name (e.g., `com.yourName.mentraAI`)
4. Enter your ngrok URL as "Public URL"
5. Add **microphone** and **camera** permissions

### Run It

```bash
# Install
git clone https://github.com/Mentra-Community/Mentra-AI.git
cd Mentra-AI
bun install
cp .env.example .env

# Configure .env with your credentials — see below
bun run dev

# Expose via ngrok
ngrok http --url=<YOUR_NGROK_URL> 3000
```

### Environment variables

`.env.example` covers the minimum required set. Depending on which features you want working locally, you may also need:

| Variable | Required | Enables |
|---|---|---|
| `PORT`, `PACKAGE_NAME`, `MENTRAOS_API_KEY` | **yes** | Core app / glasses auth |
| `HERMES_API_URL`, `HERMES_API_KEY` | **yes** | The conversational agent — must point at an already-running Hermes gateway (`hermes gateway` with `API_SERVER_ENABLED=true`) |
| `HERMES_MODEL` | no | Cosmetic model label sent to Hermes (defaults to `hermes-agent`) |
| `LLM_MODEL` | no | Overrides the Gemini model used by the **visual classifier only** (not the main agent) |
| `GOOGLE_GENERATIVE_AI_API_KEY` | for Gemini calls | Visual classifier eval suite |
| `GOOGLE_MAPS_API_KEY` | for location answers | Reverse geocoding |
| `GOOGLE_WEATHER_API_KEY` | for weather answers | Current conditions |
| `MONGODB_URI` | for persisted settings | Theme preference storage |
| `PUBLIC_URL` | for audio cues | Wake/processing sound effects on glasses |

### Testing

```bash
bun run test              # full unit test suite
bun run test:visual       # visual classifier eval (real Gemini API calls, needs GOOGLE_GENERATIVE_AI_API_KEY)
bun run test:prompt       # prompt builder unit tests
bun run test:disconnect   # session disconnect / reconnect unit tests
```

## Documentation

- [MentraOS Docs](https://docs.mentra.glass)
- [Developer Console](https://console.mentra.glass)
- [`CLAUDE.md`](./CLAUDE.md) — technical deep dive for contributors and AI coding agents
- [`ARCHITECTURE_PLAN.md`](./ARCHITECTURE_PLAN.md) — original design doc
- [`issues/`](./issues) — design docs and postmortems for specific bugs and edge cases (reconnect handling, wake-word cutoff, race conditions, etc.)

## License

MIT
