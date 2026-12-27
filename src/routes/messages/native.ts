/**
 * Claude models are served by Copilot's Anthropic endpoint, so Claude receives
 * the request the client built: thinking signatures stay valid, and deferred
 * tools, betas and newer features work without the proxy knowing about them.
 * Translating to chat completions lost all of that.
 */
import type { Context } from "hono"

import consola from "consola"
import { events } from "fetch-event-stream"
import { streamSSE, type SSEStreamingApi } from "hono/streaming"
import { createHash } from "node:crypto"

import type { Model } from "~/services/copilot/get-models"

import { copilotBaseUrl, copilotHeaders } from "~/lib/api-config"
import {
  copilotFetch,
  isLikelyContextOverflowTimeout,
} from "~/lib/copilot-fetch"
import { HTTPError } from "~/lib/error"
import { createPromptTooLongError } from "~/lib/prompt-too-long"
import { state } from "~/lib/state"

import type { AnthropicMessagesPayload } from "./anthropic-types"

import { translateReasoningEffort } from "./reasoning-effort"
import { startPings } from "./utils"

const MAX_REPAIRS = 4

/** What one endpoint and model have refused. */
interface Refusals {
  messages: Set<string>
  thinking: Set<string>
}

const refusals = new Map<string, Refusals>()

interface Block {
  type: string
  [key: string]: unknown
}

interface NativeMessage {
  role: string
  content: string | Array<Block>
}

type NativeBody = Record<string, unknown> & {
  messages: Array<NativeMessage>
  model: string
}

interface NativeRequest {
  path: string
  body: NativeBody
  headers: Record<string, string>
  signal: AbortSignal
}

export interface NativeMessagesOptions {
  clientModel: string
  model: string
  requestId: string
}

export function supportsNativeMessages(model: Model | undefined): boolean {
  return (
    process.env.COPILOT_PROXY_NATIVE_CLAUDE !== "0"
    && Boolean(model?.id.startsWith("claude-"))
    && Boolean(model?.supported_endpoints?.includes("/v1/messages"))
  )
}

/** Returns null when the request has to be translated instead. */
export async function handleNativeMessages(
  c: Context,
  payload: AnthropicMessagesPayload,
  options: NativeMessagesOptions,
): Promise<Response | null> {
  const body = prepareBody(payload, options.model)
  const response = await sendNative({
    path: "/v1/messages",
    body,
    headers: nativeHeaders(c, body),
    signal: c.req.raw.signal,
  })

  if (!response.ok) {
    const errorText = await response.text()
    if (needsTranslation(response.status, errorText)) {
      consola.warn(
        `[${options.requestId}] Translating instead: Copilot's Anthropic endpoint rejected the request (${errorMessage(errorText)})`,
      )
      return null
    }
    throw new HTTPError(
      "Copilot rejected the request",
      new Response(errorText, { status: response.status }),
    )
  }

  if (!payload.stream) {
    const message = (await response.json()) as Record<string, unknown>
    return c.json({ ...message, model: options.clientModel })
  }
  return streamSSE(c, (stream) => relayEvents(stream, response, options))
}

/** Claude's own count, or null to fall back to the local estimate. */
export async function countNativeTokens(
  c: Context,
  payload: AnthropicMessagesPayload,
  model: string,
): Promise<number | null> {
  try {
    const body = prepareBody(payload, model)
    delete body.max_tokens
    delete body.stream
    const response = await sendNative({
      path: "/v1/messages/count_tokens",
      body,
      headers: nativeHeaders(c, body),
      signal: c.req.raw.signal,
    })
    if (!response.ok) return null
    const result = (await response.json()) as { input_tokens?: number }
    return result.input_tokens ?? null
  } catch (error) {
    consola.debug("Native token count failed:", error)
    return null
  }
}

function prepareBody(
  payload: AnthropicMessagesPayload,
  model: string,
): NativeBody {
  const { messages, output_config, ...rest } = payload
  const config = supportedOutputConfig(model, output_config)
  return {
    ...rest,
    model,
    // Forwarded as sent, including block types this proxy doesn't know.
    messages: cleanHistory(messages as unknown as Array<NativeMessage>),
    ...(config && { output_config: config }),
  }
}

// Drop only what Claude is sure to reject: thinking without a signature (left by
// translated replies), empty text, and a trailing assistant prefill.
function cleanHistory(messages: Array<NativeMessage>): Array<NativeMessage> {
  const cleaned = messages.flatMap((message) => {
    if (typeof message.content === "string") {
      return message.content ? [message] : []
    }
    const content = message.content.filter((block) => isAcceptedBlock(block))
    if (content.length === 0) return []
    return content.length === message.content.length ?
        [message]
      : [{ ...message, content }]
  })
  while (cleaned.at(-1)?.role === "assistant") cleaned.pop()
  return cleaned
}

function isAcceptedBlock(block: Block): boolean {
  if (block.type === "thinking") return Boolean(block.signature)
  if (block.type === "text") {
    return typeof block.text === "string" && block.text.trim() !== ""
  }
  return true
}

/** Efforts differ per model (haiku 4.5 takes none). */
function supportedOutputConfig(
  model: string,
  config: AnthropicMessagesPayload["output_config"],
) {
  if (!config) return undefined
  const { effort, ...others } = config
  const supported = translateReasoningEffort(model, effort)
  const next = { ...others, ...(supported && { effort: supported }) }
  return Object.keys(next).length > 0 ? next : undefined
}

function nativeHeaders(c: Context, body: NativeBody): Record<string, string> {
  const beta = c.req.header("anthropic-beta")
  return {
    ...copilotHeaders(state, hasVisualInput(body.messages)),
    "X-Initiator":
      body.messages.some((m) => m.role === "assistant") ? "agent" : "user",
    "anthropic-version": c.req.header("anthropic-version") ?? "2023-06-01",
    ...(beta && { "anthropic-beta": beta }),
  }
}

function isVisualBlock(block: Block): boolean {
  if (block.type === "image" || block.type === "document") return true
  return (
    block.type === "tool_result"
    && Array.isArray(block.content)
    && (block.content as Array<Block>).some((part) => isVisualBlock(part))
  )
}

function hasVisualInput(messages: Array<NativeMessage>): boolean {
  return messages.some(
    (message) =>
      Array.isArray(message.content)
      && message.content.some((block) => isVisualBlock(block)),
  )
}

async function send(request: NativeRequest): Promise<Response> {
  const body = JSON.stringify(request.body)
  try {
    return await copilotFetch(`${copilotBaseUrl(state)}${request.path}`, {
      method: "POST",
      headers: request.headers,
      body,
      signal: request.signal,
    })
  } catch (error) {
    const bodyBytes = Buffer.byteLength(body, "utf8")
    if (isLikelyContextOverflowTimeout(error, bodyBytes)) {
      throw createPromptTooLongError({
        bodyBytes,
        model: request.body.model,
        maxOutputTokens: Number(request.body.max_tokens ?? 0),
      })
    }
    throw error
  }
}

/** Send, removing whatever Copilot says it can't accept: it can lag behind the
 *  newest client, and that shouldn't fail every request. */
async function sendNative(request: NativeRequest): Promise<Response> {
  let attempt = withoutRefused(request)
  let response = await send(attempt)
  for (let repair = 0; repair < MAX_REPAIRS; repair++) {
    if (response.status !== 400) break
    const message = errorMessage(await response.clone().text())
    const next = copyRequest(attempt)
    if (!repairRejected(next, message)) break
    consola.warn(`Retrying without what Copilot rejected: ${message}`)
    attempt = next
    response = await send(attempt)
  }
  return response
}

function copyRequest(request: NativeRequest): NativeRequest {
  return {
    ...request,
    body: structuredClone(request.body),
    headers: { ...request.headers },
  }
}

function refusalsFor({ path, body }: NativeRequest): Refusals {
  const scope = `${path} ${body.model}`
  const known = refusals.get(scope) ?? {
    messages: new Set<string>(),
    thinking: new Set<string>(),
  }
  refusals.set(scope, known)
  return known
}

/** Clients send their history again on every turn. Leaving out what was already
 *  refused makes it cost one failed request instead of one per turn. */
function withoutRefused(request: NativeRequest): NativeRequest {
  const { messages, thinking } = refusalsFor(request)
  if (messages.size === 0 && thinking.size === 0) return request

  const copy = copyRequest(request)
  for (const message of messages) removeUnsupported(copy, message)
  if (thinking.size > 0) dropThinking(copy.body, (hash) => thinking.has(hash))
  return copy
}

function errorMessage(errorText: string): string {
  try {
    const parsed = JSON.parse(errorText) as { error?: { message?: unknown } }
    const message = parsed.error?.message
    return typeof message === "string" ? message : errorText
  } catch {
    return errorText
  }
}

/** Removes what a rejection names, and remembers it. */
function repairRejected(request: NativeRequest, message: string): boolean {
  const known = refusalsFor(request)
  if (removeUnsupported(request, message)) {
    known.messages.add(message)
    return true
  }

  // A signature from another model or provider can never be replayed. Edited
  // history ("bound to a different conversation") is left to the client, which
  // removes the stale blocks from its transcript for good.
  if (
    message.includes("Invalid `signature` in `thinking` block")
    && !message.includes("different conversation")
  ) {
    const dropped = dropThinking(request.body)
    // All of them stay out: later replies were written without them.
    for (const hash of dropped) known.thinking.add(hash)
    return dropped.length > 0
  }

  // With thinking "enabled", a tool turn must start with a thinking block, which
  // dropped blocks can leave out.
  if (message.includes("Expected `thinking` or `redacted_thinking`")) {
    return deleteField(request.body, ["thinking"])
  }
  return false
}

/** Removes a field, server tool or beta the endpoint doesn't support. */
function removeUnsupported(
  { body, headers }: NativeRequest,
  message: string,
): boolean {
  const field = /^([\w.]+): Extra inputs are not permitted/.exec(message)?.[1]
  if (field) return deleteField(body, field.split("."))

  const tool = /The use of the (.+?) tool is not supported/.exec(message)?.[1]
  if (tool) return dropServerTool(body, tool.replaceAll(" ", "_"))

  const betas =
    /^Unexpected value\(s\) (.+) for the `anthropic-beta` header/.exec(
      message,
    )?.[1]
  return betas ? dropBetas(headers, betas) : false
}

/** Delete the field an API error path points at. Paths can name union tags that
 *  aren't keys, as in "content.0.text.new_field". */
function deleteField(root: object, path: Array<string>): boolean {
  let node = root as Record<string, unknown>
  for (const [index, key] of path.entries()) {
    const next = path.at(index + 1)
    const isTag =
      next !== undefined
      && Object.hasOwn(node, next)
      && (node.type === key || !Object.hasOwn(node, key))
    if (isTag) continue
    if (!Object.hasOwn(node, key)) return false
    if (next === undefined) return Reflect.deleteProperty(node, key)
    const child = node[key]
    if (typeof child !== "object" || child === null) return false
    node = child as Record<string, unknown>
  }
  return false
}

function dropServerTool(body: NativeBody, name: string): boolean {
  if (!Array.isArray(body.tools)) return false
  const tools = body.tools as Array<{ type?: string }>
  const kept = tools.filter((tool) => !tool.type?.startsWith(name))
  // A request made only of that tool is asking for it: let the error through.
  if (kept.length === 0 || kept.length === tools.length) return false
  body.tools = kept
  return true
}

function dropBetas(headers: Record<string, string>, listed: string): boolean {
  const rejected = new Set(listed.match(/[^\s,`]+/g))
  const betas = (headers["anthropic-beta"] ?? "")
    .split(",")
    .map((beta) => beta.trim())
    .filter(Boolean)
  const kept = betas.filter((beta) => !rejected.has(beta))
  if (kept.length === betas.length) return false
  if (kept.length > 0) headers["anthropic-beta"] = kept.join(",")
  else delete headers["anthropic-beta"]
  return true
}

/** Removes the thinking blocks `unwanted` picks and returns their hashes. */
function dropThinking(
  body: NativeBody,
  unwanted: (hash: string) => boolean = () => true,
): Array<string> {
  const dropped: Array<string> = []
  const messages = body.messages.map((message) => {
    if (!Array.isArray(message.content)) return message
    const content = message.content.filter((block) => {
      if (block.type !== "thinking" && block.type !== "redacted_thinking") {
        return true
      }
      const hash = createHash("sha256")
        .update(String(block.signature ?? block.data))
        .digest("base64")
      if (!unwanted(hash)) return true
      dropped.push(hash)
      return false
    })
    if (content.length === message.content.length) return message
    return { ...message, content }
  })
  if (dropped.length > 0) body.messages = cleanHistory(messages)
  return dropped
}

/** Rejections of the request's shape that translation can still serve, because
 *  it forwards only what it understands. 404: the endpoint is gone. */
function needsTranslation(status: number, errorText: string): boolean {
  if (status === 404) return true
  return (
    status === 400
    && /Extra inputs are not permitted|does not match any of the expected tags|not supported on this model/.test(
      errorText,
    )
  )
}

async function relayEvents(
  stream: SSEStreamingApi,
  response: Response,
  options: NativeMessagesOptions,
): Promise<void> {
  const stopPings = startPings(stream)
  let finished = false
  try {
    for await (const event of events(response)) {
      // Copilot appends an OpenAI-style terminator Anthropic clients don't use.
      if (!event.data || event.data === "[DONE]") continue
      const data =
        event.event === "message_start" ?
          withModel(event.data, options.clientModel)
        : event.data
      await stream.writeSSE({ event: event.event, data })
      finished ||= event.event === "message_stop" || event.event === "error"
    }
    if (!finished) {
      throw new Error("Copilot closed the stream before finishing the reply")
    }
  } catch (error) {
    consola.error(`[${options.requestId}] Streaming error:`, error)
    const message = error instanceof Error ? error.message : "Stream failed"
    await stream.writeSSE({
      event: "error",
      data: JSON.stringify({
        type: "error",
        error: { type: "api_error", message },
      }),
    })
  } finally {
    stopPings()
  }
}

/** Echo the model the client asked for, not Copilot's id for it. */
function withModel(data: string, model: string): string {
  const event = JSON.parse(data) as { message?: Record<string, unknown> }
  return JSON.stringify({ ...event, message: { ...event.message, model } })
}
