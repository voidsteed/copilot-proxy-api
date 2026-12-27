import type { Context } from "hono"

import consola from "consola"

import { readJsonBody } from "~/lib/request-json"
import { setRequestLogMetadata } from "~/lib/request-log"
import { state } from "~/lib/state"
import { getTokenCount } from "~/lib/tokenizer"

import { type AnthropicMessagesPayload } from "./anthropic-types"
import { countNativeTokens, supportsNativeMessages } from "./native"
import { translateModelName, translateToOpenAI } from "./non-stream-translation"

/** Claude's own count when it serves the model natively, otherwise null. */
async function countWithClaude(c: Context, payload: AnthropicMessagesPayload) {
  const modelId = translateModelName(payload.model)
  const model = state.models?.data.find((m) => m.id === modelId)
  if (!supportsNativeMessages(model)) return null
  setRequestLogMetadata(c, { model: modelId })
  return await countNativeTokens(c, payload, modelId)
}

/**
 * Handles token counting for Anthropic messages
 */
export async function handleCountTokens(c: Context) {
  try {
    const anthropicBeta = c.req.header("anthropic-beta")

    const anthropicPayload = await readJsonBody<AnthropicMessagesPayload>(c)

    const tokens = await countWithClaude(c, anthropicPayload)
    if (tokens !== null) return c.json({ input_tokens: tokens })

    const openAIPayload = translateToOpenAI(anthropicPayload)
    setRequestLogMetadata(c, { model: openAIPayload.model })

    const selectedModel = state.models?.data.find(
      (model) => model.id === openAIPayload.model,
    )

    if (!selectedModel) {
      consola.warn("Model not found, returning default token count")
      return c.json(
        {
          type: "error",
          error: {
            type: "not_found_error",
            message: `Model '${openAIPayload.model}' not found`,
          },
        },
        404,
      )
    }

    const tokenCount = await getTokenCount(openAIPayload, selectedModel)

    if (anthropicPayload.tools && anthropicPayload.tools.length > 0) {
      let mcpToolExist = false
      if (anthropicBeta?.startsWith("claude-code")) {
        mcpToolExist = anthropicPayload.tools.some((tool) =>
          tool.name.startsWith("mcp__"),
        )
      }
      if (!mcpToolExist) {
        if (anthropicPayload.model.startsWith("claude")) {
          // https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/overview#pricing
          tokenCount.input = tokenCount.input + 346
        } else if (anthropicPayload.model.startsWith("grok")) {
          tokenCount.input = tokenCount.input + 480
        }
      }
    }

    // Anthropic's /v1/messages/count_tokens returns INPUT tokens only
    // (https://docs.anthropic.com/en/api/messages-count-tokens). Including
    // an estimated output count would mislead Claude Code's auto-compact
    // accounting (autoCompact.ts uses this to gate when to compact).
    let finalTokenCount = tokenCount.input
    if (anthropicPayload.model.startsWith("claude")) {
      finalTokenCount = Math.round(finalTokenCount * 1.15)
    } else if (anthropicPayload.model.startsWith("grok")) {
      finalTokenCount = Math.round(finalTokenCount * 1.03)
    }

    consola.debug("Token count:", finalTokenCount)

    return c.json({
      input_tokens: finalTokenCount,
    })
  } catch (error) {
    consola.error("Error counting tokens:", error)
    return c.json(
      {
        type: "error" as const,
        error: {
          type: "api_error",
          message:
            error instanceof Error ? error.message : "Failed to count tokens",
        },
      },
      500,
    )
  }
}
