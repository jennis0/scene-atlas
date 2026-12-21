// Gallery / image grid layout
// Tile width range for the individual view's size slider, in px; tiles are 4:3.
export const TILE_WIDTH = { min: 160, max: 360, step: 40, default: 240 } as const
export const GRID_GAP = 16
export const GRID_PADDING = 16

// Relevance / search scoring
// A search's visual similarity is normalised per query: 1 = its best match, 0 = the
// floor (the 300th best group). Keyword matches add up to 0.95 on top, and results
// below the floor score less than 0, so 0 on the slider shows everything.
export const RELEVANCE_MIN = 0
export const RELEVANCE_MAX = 1
export const RELEVANCE_STEP = 0.01

/**
 * Convert a min-score to a human-readable percentage.
 * The scale maps 0 (= 0%) to 1 (= 100%) linearly.
 */
export function relevanceToPercent(minScore: number): number {
  return Math.round(((minScore - RELEVANCE_MIN) / (RELEVANCE_MAX - RELEVANCE_MIN)) * 100)
}

// Polling
export const ACTIVE_POLL_INTERVAL_MS = 10_000
export const IDLE_POLL_INTERVAL_MS = 60_000
export const SAVED_INDICATOR_DURATION_MS = 1_500

// Input length limits
export const MAX_AUTHOR_LENGTH = 256
export const MAX_NAME_LENGTH = 512
export const MAX_SEARCH_LENGTH = 2048

// Updates (server mode): how an admin upgrades a self-hosted server
export const SERVER_UPGRADE_DOCS_URL =
  'https://jennis0.github.io/scene-atlas/deploy/server#updating'
