export type Limit = { kind: string; percentUsed: number; resetsAt?: string }

export type CacheTotals = { read: number; total: number }

/** The context window: tokens the next request re-sends, out of the model's window. */
/** `estimate`: counted locally after a compaction, until the next response reports the real fill. */
/** `before`: with `estimate`, the engine's figure at the compaction; a reading this large is still the old one. */
export type ContextFill = { tokens: number; window: number; percent: number; estimate?: boolean; before?: number }

/** The main conversation's last response: time to first token, output speed. */
export type Speed = { ttfbMs: number; tokensPerSec: number }

/** The context's in-use rows by group, from the local breakdown: system prompt and tools, MCP and other tools, memory files, the conversation. */
export type Breakdown = { system: number; tools: number; memory: number; messages: number }

/** The main conversation's current or last turn: when it began and ended, its requests, output tokens and the range of their times to first token. */
export type TurnStats = { startedAt: number; endedAt?: number; requests: number; outputTokens: number; ttfbMin?: number; ttfbMax?: number }

declare module 'claude-code' {
  interface PluginState {
    'cc-capsule': {
      limits: Limit[]
      context: ContextFill | null
      cache: CacheTotals
      speed: Speed | null
      cacheExpiresAt: number | null
      /** When the armed auto compact runs; null while none is armed. */
      autoCompactAt: number | null
      breakdown: Breakdown | null
      turn: TurnStats | null
      /** Whether the desktop card is open (a click on the capsule toggles it). */
      expanded: boolean
      /** Whether /idlecompact off turned auto compact off for this session. */
      autoOff: boolean
    }
  }
}
