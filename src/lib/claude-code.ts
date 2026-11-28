import type { ChatInitiatorPolicy } from "~/services/copilot/create-chat-completions"

export interface HeaderReader {
  get(name: string): string | null
}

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
