/**
 * Mentra Agent - calls the externally-hosted Hermes Agent gateway
 *
 * Hermes (https://hermes-agent.nousresearch.com/docs) is a self-hosted agent
 * that exposes an OpenAI-compatible /v1/chat/completions endpoint and owns
 * its own tools (web search, etc.) server-side — we no longer define or
 * execute tools in this app. This module just builds the request and parses
 * the response; QueryProcessor's call site is otherwise unaffected.
 */

import { buildSystemPrompt, classifyResponseMode, type AgentContext } from "./prompt";
import { HERMES_SETTINGS } from "../constants/config";
import type { LocationContext } from "../manager/LocationManager";
import type { ConversationTurn } from "../manager/ChatHistoryManager";

/**
 * OpenAI-format content parts for multimodal messages
 */
type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

/**
 * OpenAI-format chat message
 */
interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | ContentPart[];
}

/**
 * Agent generation options
 */
export interface GenerateOptions {
  query: string;
  photos?: { buffer: Buffer; mimeType: string }[];
  context: {
    hasDisplay: boolean;
    hasSpeakers: boolean;
    hasCamera: boolean;
    hasPhotos: boolean;
    glassesType: 'display' | 'camera';
    location: LocationContext | null;
    localTime: string;
    timezone?: string;
    notifications: string;
    conversationHistory: ConversationTurn[];
  };
}

/**
 * Agent generation result
 */
export interface GenerateResult {
  response: string;
}

/**
 * Generate a response by calling the Hermes Agent gateway's
 * OpenAI-compatible chat completions endpoint.
 */
export async function generateResponse(options: GenerateOptions): Promise<GenerateResult> {
  const { query, photos, context } = options;

  // Classify response mode
  const responseMode = classifyResponseMode(query, context.hasDisplay);

  // Build system prompt context (no conversation history here — history
  // travels as real chat messages below, not as prose in the prompt)
  const agentContext: AgentContext = {
    hasDisplay: context.hasDisplay,
    hasSpeakers: context.hasSpeakers,
    hasCamera: context.hasCamera,
    hasPhotos: context.hasPhotos,
    hasMicrophone: true,  // Always true
    glassesType: context.glassesType,
    responseMode,
    location: context.location,
    localTime: context.localTime,
    timezone: context.timezone,
    notifications: context.notifications,
  };

  const messages: ChatMessage[] = [
    { role: "system", content: buildSystemPrompt(agentContext) },
  ];

  // Conversation history as real user/assistant turns
  for (const turn of context.conversationHistory) {
    messages.push({ role: "user", content: turn.query });
    messages.push({ role: "assistant", content: turn.response });
  }

  // Current turn — text plus photos (current + previous). Photos are
  // ordered current-first (see PhotoManager.getPhotosForContext). Each
  // image is prefixed with a label so the model knows which one to answer
  // about — without it, an identical visual query ("how many fingers?")
  // can latch onto a stale photo.
  const userContent: ContentPart[] = [{ type: "text", text: query }];
  if (photos && photos.length > 0) {
    photos.forEach((photo, i) => {
      userContent.push({
        type: "text",
        text: i === 0
          ? "[CURRENT photo — what the user is looking at right now. Answer about THIS image.]"
          : `[PREVIOUS photo ${i} — older context only. Ignore unless the user explicitly asks about something earlier.]`,
      });
      userContent.push({
        type: "image_url",
        image_url: { url: `data:${photo.mimeType};base64,${photo.buffer.toString("base64")}` },
      });
    });
  }
  messages.push({ role: "user", content: userContent });

  console.log(`🤖 Generating response for: "${query.slice(0, 50)}${query.length > 50 ? '...' : ''}"`);
  console.log(`   Mode: ${responseMode}, Photos: ${photos?.length || 0}, hasPhotos: ${context.hasPhotos}, History: ${context.conversationHistory.length}`);

  if (!HERMES_SETTINGS.apiUrl || !HERMES_SETTINGS.apiKey) {
    throw new Error("HERMES_API_URL / HERMES_API_KEY not configured");
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), HERMES_SETTINGS.requestTimeoutMs);

  try {
    const res = await fetch(`${HERMES_SETTINGS.apiUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${HERMES_SETTINGS.apiKey}`,
      },
      body: JSON.stringify({
        model: HERMES_SETTINGS.model,
        messages,
        stream: false,
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Hermes API error ${res.status}: ${errText.slice(0, 200)}`);
    }

    const data = await res.json() as {
      choices?: { message?: { content?: string } }[];
    };
    const response = data.choices?.[0]?.message?.content ?? "";

    console.log(`✅ Response generated (${response.length} chars)`);

    return { response };

  } catch (error) {
    console.error("❌ Hermes agent generation error:", error);
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Quick helper to get response mode from query
 */
export { classifyResponseMode } from "./prompt";
export { ResponseMode } from "../constants/config";
