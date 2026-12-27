import type { SSEStreamingApi } from "hono/streaming"

import { type AnthropicResponse, type AnthropicTool } from "./anthropic-types"

/** Heartbeat interval for SSE keepalive. Claude Code's idle timeout is 90s
 *  (CLAUDE_STREAM_IDLE_TIMEOUT_MS); 15s gives a 6× safety margin. */
const PING_INTERVAL_MS = 15_000

export async function writePing(stream: SSEStreamingApi): Promise<void> {
  await stream.writeSSE({
    event: "ping",
    data: JSON.stringify({ type: "ping" }),
  })
}

/** Ping until the returned function is called. */
export function startPings(stream: SSEStreamingApi): () => void {
  const pingTimer = setInterval(() => {
    void writePing(stream).catch(() => {})
  }, PING_INTERVAL_MS)

  return () => clearInterval(pingTimer)
}

type ClientTool = AnthropicTool & { input_schema: Record<string, unknown> }

/** Anthropic's server tools (web search, code execution) have no schema and run
 *  on Anthropic's side, so a translated model can't use them. */
export function clientTools(
  tools: Array<AnthropicTool> | undefined,
): Array<ClientTool> | undefined {
  return tools?.filter(
    (tool): tool is ClientTool => tool.input_schema !== undefined,
  )
}

export function mapOpenAIStopReasonToAnthropic(
  finishReason: "stop" | "length" | "tool_calls" | "content_filter" | null,
): AnthropicResponse["stop_reason"] {
  if (finishReason === null) {
    return null
  }
  const stopReasonMap = {
    stop: "end_turn",
    length: "max_tokens",
    tool_calls: "tool_use",
    // Anthropic's spec uses "refusal" when the model declines to respond
    // due to safety/content policy. Map Copilot's "content_filter" to that
    // so Claude Code can surface a meaningful UX (it has a special render
    // path for refusal blocks).
    content_filter: "refusal",
  } as const
  return stopReasonMap[finishReason]
}
