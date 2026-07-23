/**
 * Mentra AI Configuration Constants
 */

/**
 * Response mode determines the length and depth of responses
 */
export enum ResponseMode {
  QUICK = 'quick',
  STANDARD = 'standard',
  DETAILED = 'detailed',
}

/**
 * Word limits for each response mode
 */
export const WORD_LIMITS = {
  // Speaker glasses (audio output)
  speaker: {
    [ResponseMode.QUICK]: 17,
    [ResponseMode.STANDARD]: 50,
    [ResponseMode.DETAILED]: 100,
  },
  // HUD glasses (visual display) - always short
  hud: {
    [ResponseMode.QUICK]: 15,
    [ResponseMode.STANDARD]: 15,
    [ResponseMode.DETAILED]: 15,
  },
};

/**
 * Conversation history settings
 */
export const CONVERSATION_SETTINGS = {
  // Maximum number of turns to include in context
  maxTurns: 30,
  // Maximum age of turns to include (1 hour in ms)
  maxAgeMs: 60 * 60 * 1000,
};

/**
 * Location caching settings
 */
export const LOCATION_CACHE_SETTINGS = {
  // Minimum movement to trigger geocoding refresh (in degrees, ~1km)
  minMovementDegrees: 0.01,
  // Geocode cache duration (10 minutes in ms)
  geocodeCacheDurationMs: 10 * 60 * 1000,
  // Weather cache duration (30 minutes in ms)
  weatherCacheDurationMs: 30 * 60 * 1000,
};

/**
 * Photo settings
 */
export const PHOTO_SETTINGS = {
  // Number of previous photos to keep for context
  previousPhotosToKeep: 2,
};

/**
 * Hermes Agent settings — the externally-hosted Hermes gateway
 * (`hermes gateway` with API_SERVER_ENABLED=true) that answers queries.
 * Hermes owns its own tool-call loop server-side; there's no client-side
 * step budget to configure here.
 */
export const HERMES_SETTINGS = {
  // Base URL of the Hermes OpenAI-compatible API, e.g. https://your-hermes-host:8642/v1
  apiUrl: process.env.HERMES_API_URL,
  // Bearer token matching the Hermes gateway's API_SERVER_KEY
  apiKey: process.env.HERMES_API_KEY,
  // Cosmetic per Hermes docs — the actual model is chosen server-side on the Hermes host
  model: process.env.HERMES_MODEL || 'hermes-agent',
  // Abort a hung/slow call rather than stall the glasses pipeline indefinitely
  requestTimeoutMs: 30000,
};
