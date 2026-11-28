import type { ChatInitiatorPolicy } from "~/services/copilot/create-chat-completions"

export interface HeaderReader {
  get(name: string): string | null
}

export const CLAUDE_CODE_PROXY_ENV_DEFAULTS = Object.freeze({
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_NON_ESSENTIAL_MODEL_CALLS: "1",
  CLAUDE_CODE_AUTO_MODE_SERVER: "0",
  CLAUDE_CODE_GATEWAY_HINT_HEADERS: "1",
} as const satisfies Readonly<Record<string, string>>)

const REQUEST_CLASS_HEADER = "x-claude-code-request-class"
const AGENT_ID_HEADER = "x-claude-code-agent-id"
const AGENT_REQUEST_CLASSES = new Set([
  "auxiliary",
  "compaction",
  "subagent",
  "workflow",
])

export function resolveClaudeCodeInitiatorPolicy(
  headers: HeaderReader,
): ChatInitiatorPolicy {
  const agentId = headers.get(AGENT_ID_HEADER)?.trim()
  if (agentId) return "agent"

  const requestClass = headers.get(REQUEST_CLASS_HEADER)?.trim().toLowerCase()
  if (requestClass && AGENT_REQUEST_CLASSES.has(requestClass)) return "agent"

  return "from-messages"
}
