import { createHash } from "node:crypto"

import type {
  ResponsesApiRequest,
  ResponsesInputItem,
  ResponsesTool,
} from "~/routes/responses/types"

import { state } from "~/lib/state"

// xAI models on Copilot reject namespace tools, hosted search tools,
// additional_tools items and custom tool history with a generic error. Codex
// sends all of them, so every request would fail.
const HOSTED_TOOL_TYPES = new Set([
  "tool_search",
  "web_search",
  "web_search_preview",
])
const MAX_TOOL_NAME_CHARS = 64

interface NamespacedName {
  name: string
  namespace: string
}

export interface XaiAdaptation {
  payload: ResponsesApiRequest
  /** Restores the namespace on a function call the model made. */
  restoreItem?: (item: Record<string, unknown>) => boolean
}

export function adaptXaiPayload(payload: ResponsesApiRequest): XaiAdaptation {
  if (!isXaiModel(payload.model)) return { payload }

  const names = new Map<string, NamespacedName>()
  const adapted = { ...payload }
  if (payload.tools) adapted.tools = flattenTools(payload.tools, names)
  if (Array.isArray(payload.input)) {
    const hasTools = Boolean(adapted.tools?.length)
    adapted.input = payload.input.flatMap((item) => adaptItem(item, hasTools))
  }

  return {
    payload: adapted,
    restoreItem: (item) => {
      if (item.type !== "function_call" || typeof item.name !== "string") {
        return false
      }
      const original = names.get(item.name)
      if (!original) return false
      item.name = original.name
      item.namespace = original.namespace
      return true
    },
  }
}

function isXaiModel(model: string): boolean {
  const vendor = state.models?.data.find((entry) => entry.id === model)?.vendor
  return vendor ? vendor === "xAI" : model.startsWith("grok")
}

function flattenTools(
  tools: Array<ResponsesTool>,
  names: Map<string, NamespacedName>,
): Array<ResponsesTool> {
  return tools.flatMap((tool) => {
    if (HOSTED_TOOL_TYPES.has(tool.type)) return []
    const namespace = tool.name
    if (tool.type !== "namespace" || !namespace || !Array.isArray(tool.tools)) {
      return [tool]
    }
    return (tool.tools as Array<ResponsesTool>).map((inner) => {
      const name = inner.name ?? ""
      const flat = flatName(namespace, name)
      names.set(flat, { name, namespace })
      return { ...inner, name: flat }
    })
  })
}

function adaptItem(
  item: ResponsesInputItem,
  hasTools: boolean,
): Array<ResponsesInputItem> {
  switch (item.type) {
    // Earlier turns of another model declared these; keep them only if they are
    // the sole tool declaration, so a missing tool fails loudly upstream.
    case "additional_tools": {
      return hasTools ? [] : [item]
    }
    case "custom_tool_call": {
      return [
        {
          type: "function_call",
          call_id: item.call_id,
          name: item.name,
          arguments: JSON.stringify({ input: item.input }),
        },
      ]
    }
    case "custom_tool_call_output": {
      return [
        {
          type: "function_call_output",
          call_id: item.call_id,
          output: item.output,
        },
      ]
    }
    // Codex replays xAI reasoning with `content: null`, which xAI rejects.
    case "reasoning": {
      if (item.content !== (null as unknown)) return [item]
      const { content: _content, ...reasoning } = item
      return [reasoning]
    }
    case "function_call": {
      const { namespace, ...call } = item
      if (typeof namespace !== "string" || !call.name) return [item]
      return [{ ...call, name: flatName(namespace, call.name) }]
    }
    default: {
      return [item]
    }
  }
}

function flatName(namespace: string, name: string): string {
  const joined = `${namespace}__${name}`
  if (joined.length <= MAX_TOOL_NAME_CHARS) return joined
  const hash = createHash("sha256").update(joined).digest("hex").slice(0, 8)
  return `${joined.slice(0, MAX_TOOL_NAME_CHARS - 9)}_${hash}`
}
