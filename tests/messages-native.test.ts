import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"

import type { Model } from "~/services/copilot/get-models"

import { state } from "~/lib/state"
import { server } from "~/server"

state.copilotToken = "test-token"
state.vsCodeVersion = "1.0.0"
state.accountType = "individual"

function model(id: string, efforts?: Array<string>): Model {
  return {
    id,
    name: id,
    object: "model",
    vendor: "Anthropic",
    version: "1",
    preview: false,
    model_picker_enabled: true,
    supported_endpoints:
      id.startsWith("claude-") ?
        ["/v1/messages", "/chat/completions"]
      : ["/chat/completions"],
    capabilities: {
      family: id,
      type: "chat",
      object: "model_capabilities",
      tokenizer: "o200k_base",
      limits: { max_context_window_tokens: 1_000_000 },
      supports: { reasoning_effort: efforts, streaming: true },
    },
  }
}

beforeEach(() => {
  state.models = {
    object: "list",
    data: [
      model("claude-sonnet-5.6", ["low", "medium", "high", "max"]),
      model("claude-haiku-4.5"),
      model("gpt-test"),
    ],
  }
})

afterEach(() => {
  state.models = undefined
  delete process.env.COPILOT_PROXY_NATIVE_CLAUDE
})

interface Sent {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

/** Answer Copilot calls in order; the last reply repeats. */
function copilot(...replies: Array<() => Response>): Array<Sent> {
  const sent: Array<Sent> = []
  globalThis.fetch = mock((url: string, init: RequestInit) => {
    sent.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(init.body as string) as Record<string, unknown>,
    })
    const reply = replies.at(sent.length - 1) ?? replies.at(-1)
    if (!reply) throw new Error("No reply scripted")
    return Promise.resolve(reply())
  }) as unknown as typeof fetch
  return sent
}

const reply = () =>
  Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5.6",
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  })

const rejects = (message: string) => () =>
  Response.json(
    { type: "error", error: { type: "invalid_request_error", message } },
    { status: 400 },
  )

function sse(...events: Array<Record<string, unknown> | string>) {
  const text = events
    .map((event) =>
      typeof event === "string" ?
        `data: ${event}\n\n`
      : `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join("")
  return () =>
    new Response(text, { headers: { "content-type": "text/event-stream" } })
}

function post(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  path = "/v1/messages",
) {
  return server.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  })
}

const hello = {
  model: "claude-sonnet-5.6",
  max_tokens: 100,
  messages: [{ role: "user", content: "hi" }],
}

describe("Claude pass-through to Copilot's Anthropic endpoint", () => {
  test("forwards the request as Claude Code built it", async () => {
    const sent = copilot(reply)
    const request = {
      model: "claude-sonnet-5-6-20260101",
      max_tokens: 100,
      system: [
        {
          type: "text",
          text: "x-anthropic-billing-header: cc_version=1.0; cc_entrypoint=cli;",
        },
        { type: "text", text: "Be brief." },
      ],
      tools: [
        { name: "Bash", input_schema: { type: "object" } },
        {
          name: "WebFetch",
          input_schema: { type: "object" },
          defer_loading: true,
        },
      ],
      thinking: { type: "adaptive" },
      future_field: { enabled: true },
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "a", signature: "sig-a" },
            { type: "thinking", thinking: "", signature: "sig-b" },
            { type: "tool_use", id: "toolu_1", name: "Bash", input: {} },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: [{ type: "tool_reference", tool_name: "WebFetch" }],
            },
          ],
        },
      ],
    }

    const response = await post(request, {
      "anthropic-beta": "advanced-tool-use-2025-11-20",
    })

    expect(sent).toHaveLength(1)
    expect(sent[0].url).toEndWith("/v1/messages")
    expect(sent[0].body).toEqual({ ...request, model: "claude-sonnet-5.6" })
    expect(sent[0].headers["anthropic-beta"]).toBe(
      "advanced-tool-use-2025-11-20",
    )
    expect(sent[0].headers["X-Initiator"]).toBe("agent")
    expect(await response.json()).toMatchObject({
      model: "claude-sonnet-5-6-20260101",
    })
  })

  test("removes only history Claude is sure to reject", async () => {
    const sent = copilot(reply)
    await post({
      ...hello,
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "unsigned" },
            { type: "text", text: "" },
            { type: "tool_use", id: "toolu_1", name: "Bash", input: {} },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: "x" },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "thinking", thinking: "lost" }],
        },
        { role: "user", content: "again" },
        { role: "assistant", content: "prefill" },
      ],
    })

    expect(sent[0].body.messages).toEqual([
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: {} }],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "x" },
        ],
      },
      { role: "user", content: "again" },
    ])
  })

  test("drops an effort the model doesn't offer", async () => {
    const sent = copilot(reply)
    const format = { type: "json_schema", schema: { type: "object" } }
    await post({
      ...hello,
      model: "claude-haiku-4.5",
      output_config: { effort: "max", format },
    })
    await post({ ...hello, output_config: { effort: "max" } })

    expect(sent[0].body.output_config).toEqual({ format })
    expect(sent[1].body.output_config).toEqual({ effort: "max" })
  })

  test("relays the stream under the client's model name", async () => {
    copilot(
      sse(
        {
          type: "message_start",
          message: { id: "msg_1", model: "claude-sonnet-5.6", content: [] },
        },
        { type: "ping" },
        { type: "message_stop" },
        "[DONE]",
      ),
    )
    const response = await post({
      ...hello,
      model: "claude-sonnet-5-6-20260101",
      stream: true,
    })
    const text = await response.text()

    expect(text).toContain('"model":"claude-sonnet-5-6-20260101"')
    expect(text).toContain("event: message_stop")
    expect(text).not.toContain("[DONE]")
    expect(text).not.toContain("event: error")
  })

  test("reports a stream Copilot cut short", async () => {
    copilot(sse({ type: "message_start", message: { content: [] } }))
    const response = await post({ ...hello, stream: true })

    expect(await response.text()).toContain("event: error")
  })
})

const signedReply = (signature: string) => ({
  role: "assistant",
  content: [
    { type: "thinking", thinking: "", signature },
    { type: "text", text: "hello" },
  ],
})

describe("Claude pass-through when Copilot rejects a request", () => {
  test("retries without what Copilot doesn't accept yet", async () => {
    const sent = copilot(
      rejects(
        "messages.0.content.0.text.cache_hint: Extra inputs are not permitted",
      ),
      rejects(
        "Unexpected value(s) `new-beta-2027-01-01` for the `anthropic-beta` header. Please consult our documentation.",
      ),
      rejects("The use of the web search tool is not supported."),
      reply,
    )
    const response = await post(
      {
        ...hello,
        tools: [
          { name: "Bash", input_schema: { type: "object" } },
          { type: "web_search_20250305", name: "web_search" },
        ],
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "hi", cache_hint: true }],
          },
        ],
      },
      { "anthropic-beta": "effort-2025-11-24,new-beta-2027-01-01" },
    )

    expect(response.status).toBe(200)
    expect(sent).toHaveLength(4)
    expect(sent[3].body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ])
    expect(sent[3].body.tools).toEqual([
      { name: "Bash", input_schema: { type: "object" } },
    ])
    expect(sent[3].headers["anthropic-beta"]).toBe("effort-2025-11-24")
  })

  test("strips a signature from another provider, not an edited history", async () => {
    const messages = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "t", signature: "foreign" },
          { type: "text", text: "hello" },
        ],
      },
      { role: "user", content: "again" },
    ]
    const sent = copilot(
      rejects("messages.1.content.0: Invalid `signature` in `thinking` block"),
      reply,
    )
    expect((await post({ ...hello, messages })).status).toBe(200)
    expect(sent[1].body.messages).toEqual([
      messages[0],
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      messages[2],
    ])

    // Claude Code removes these blocks itself, for good.
    const bound = copilot(
      rejects(
        "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.",
      ),
    )
    const response = await post({ ...hello, messages })
    expect(response.status).toBe(400)
    expect(await response.text()).toContain("bound to a different conversation")
    expect(bound).toHaveLength(1)
  })

  test("pays for a refused signature once, not on every turn", async () => {
    const history = [
      { role: "user", content: "hi" },
      signedReply("translated-era"),
      { role: "user", content: "again" },
    ]
    const first = copilot(
      rejects("messages.1.content.0: Invalid `signature` in `thinking` block"),
      reply,
    )
    await post({ ...hello, messages: history })
    expect(first).toHaveLength(2)

    const next = copilot(reply)
    const later = [
      ...history,
      signedReply("written-after"),
      { role: "user", content: "and again" },
    ]
    await post({ ...hello, messages: later })

    expect(next).toHaveLength(1)
    expect(next[0].body.messages).toEqual([
      history[0],
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      history[2],
      later[3],
      later[4],
    ])
  })

  test("remembers an unsupported beta or field per endpoint", async () => {
    const request = { ...hello, temperature: 1 }
    const beta = { "anthropic-beta": "kept-beta,refused-beta" }
    copilot(
      rejects(
        "Unexpected value(s) `refused-beta` for the `anthropic-beta` header",
      ),
      reply,
    )
    await post(request, beta)

    const again = copilot(reply)
    await post(request, beta)
    expect(again).toHaveLength(1)
    expect(again[0].headers["anthropic-beta"]).toBe("kept-beta")

    // What counting refuses must not change real requests.
    copilot(rejects("temperature: Extra inputs are not permitted"), () =>
      Response.json({ input_tokens: 1 }),
    )
    await post(request, {}, "/v1/messages/count_tokens")
    const after = copilot(reply)
    await post(request)
    expect(after[0].body.temperature).toBe(1)
  })

  test("translates a request the endpoint can't read", async () => {
    const sent = copilot(
      rejects(
        "messages.0.content.0: Input tag 'brand_new' found using 'type' does not match any of the expected tags: 'text'",
      ),
      () =>
        Response.json({
          id: "chatcmpl_1",
          object: "chat.completion",
          created: 1,
          model: "claude-sonnet-5.6",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
        }),
    )
    const response = await post({
      ...hello,
      messages: [
        {
          role: "user",
          content: [{ type: "brand_new" }, { type: "text", text: "hi" }],
        },
      ],
    })

    expect(response.status).toBe(200)
    expect(sent[1].url).toEndWith("/chat/completions")
  })

  test("can be switched off", async () => {
    process.env.COPILOT_PROXY_NATIVE_CLAUDE = "0"
    const sent = copilot(rejects("stop"))
    await post(hello)

    expect(sent[0].url).toEndWith("/chat/completions")
  })

  test("counts tokens with Claude, falling back to the estimate", async () => {
    const sent = copilot(() => Response.json({ input_tokens: 42 }))
    const native = await post(hello, {}, "/v1/messages/count_tokens")
    expect(await native.json()).toEqual({ input_tokens: 42 })
    expect(sent[0].url).toEndWith("/v1/messages/count_tokens")
    expect(sent[0].body).not.toHaveProperty("max_tokens")

    copilot(rejects("nope"))
    const estimate = await post(hello, {}, "/v1/messages/count_tokens")
    const { input_tokens } = (await estimate.json()) as { input_tokens: number }
    expect(input_tokens).toBeGreaterThan(0)
  })

  test("refuses a server-tool request a translated model can't run", async () => {
    const sent = copilot(reply)
    const response = await post({
      ...hello,
      model: "gpt-test",
      tools: [{ type: "web_search_20250305", name: "web_search" }],
    })

    expect(response.status).toBe(400)
    expect(await response.text()).toContain("web_search server tool")
    expect(sent).toHaveLength(0)
  })
})
