import { afterEach, beforeEach, expect, mock, test } from "bun:test"

import type { ResponsesApiRequest } from "~/routes/responses/types"

import { HTTPError } from "~/lib/error"
import { state } from "~/lib/state"
import { server } from "~/server"
import { createResponses } from "~/services/copilot/create-responses"

const PNG = "data:image/png;base64,iVBORw0KGgo="
const originalFetch = globalThis.fetch
const originalState = {
  copilotToken: state.copilotToken,
  models: state.models,
}

beforeEach(() => {
  state.copilotToken = "test-token"
  state.vsCodeVersion = "1.0.0"
  state.accountType = "individual"
  state.models = undefined
})

afterEach(() => {
  mock.restore()
  globalThis.fetch = originalFetch
  Object.assign(state, originalState)
})

interface Sent {
  body: Record<string, unknown>
  headers: Headers
}

/** Mocks upstream; `reply` may reject a request with a 400 error message. */
function upstream(
  reply: (
    body: Record<string, unknown>,
  ) => Response | string | undefined = () => undefined,
): Array<Sent> {
  const sent: Array<Sent> = []
  globalThis.fetch = mock((_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Record<string, unknown>
    sent.push({ body, headers: new Headers(init.headers) })
    const result = reply(body)
    if (result instanceof Response) return result
    if (result) {
      return Response.json(
        { error: { message: result, code: "invalid_request_body" } },
        { status: 400 },
      )
    }
    return Response.json({ id: "resp_ok", output: [] })
  }) as unknown as typeof fetch
  return sent
}

function toolOutput(
  type: "function_call_output" | "custom_tool_call_output",
  ...parts: Array<Record<string, unknown>>
) {
  return { type, call_id: "call_1", output: parts }
}

function image(url: string, detail?: string) {
  return { type: "input_image", image_url: url, ...(detail && { detail }) }
}

function inputOf(sent: Sent | undefined): Array<Record<string, unknown>> {
  return sent?.body.input as Array<Record<string, unknown>>
}

test.each(["function_call_output", "custom_tool_call_output"] as const)(
  "forwards data URL images returned by tools in %s",
  async (type) => {
    const sent = upstream()

    await createResponses({
      model: "gpt-images",
      input: [
        toolOutput(
          type,
          image(PNG),
          image("data:image/svg+xml;base64,PHN2Zz4="),
        ),
      ],
    } as ResponsesApiRequest)

    expect(inputOf(sent[0])[0].output).toEqual([
      image(PNG),
      {
        type: "input_text",
        text: "[image output removed because its URL is not valid for Copilot Responses]",
      },
    ])
    expect(sent[0]?.headers.get("copilot-vision-request")).toBe("true")
  },
)

test("strips old tool images to stay under the upstream payload limit", async () => {
  const sent = upstream()
  const large = `data:image/png;base64,${"a".repeat(3_000_000)}`

  await createResponses({
    model: "gpt-images",
    input: [
      toolOutput("function_call_output", image(large)),
      toolOutput("function_call_output", image(large)),
    ],
  } as ResponsesApiRequest)

  const [first, second] = inputOf(sent[0]).map(
    (item) => (item.output as Array<{ type: string }>)[0].type,
  )
  expect([first, second]).toEqual(["input_text", "input_image"])
})

test("drops a rejected sampling parameter and remembers it for the model", async () => {
  const sent = upstream((body) =>
    "temperature" in body ?
      "Unsupported parameter: 'temperature' is not supported with this model."
    : undefined,
  )
  const request = {
    model: "gpt-repair-sampling",
    input: "hi",
    temperature: 1,
  } as ResponsesApiRequest

  expect((await createResponses(request)).status).toBe(200)
  expect((await createResponses(request)).status).toBe(200)

  expect(sent.map((entry) => "temperature" in entry.body)).toEqual([
    true,
    false,
    false,
  ])
})

test("downgrades image detail a model does not support", async () => {
  const sent = upstream((body) =>
    JSON.stringify(body).includes('"original"') ?
      "validating responses image content: image detail is invalid or unsupported by the model"
    : undefined,
  )

  const response = await createResponses({
    model: "mai-repair-detail",
    input: [toolOutput("function_call_output", image(PNG, "original"))],
  } as ResponsesApiRequest)

  expect(response.status).toBe(200)
  expect(inputOf(sent[1])[0].output).toEqual([image(PNG, "high")])
})

test("keeps only the newest images a model accepts", async () => {
  const sent = upstream((body) =>
    JSON.stringify(body).split('"input_image"').length - 1 > 2 ?
      "Exceeded maximum number of images (2) allowed in the request."
    : undefined,
  )

  const response = await createResponses({
    model: "mai-repair-count",
    input: [
      { role: "user", content: [image(`${PNG}a`)] },
      toolOutput("function_call_output", image(`${PNG}b`), image(`${PNG}c`)),
    ],
  } as ResponsesApiRequest)

  expect(response.status).toBe(200)
  const forwarded = JSON.stringify(sent[1]?.body)
  expect(forwarded).not.toContain(`${PNG}a`)
  expect(forwarded).toContain(`${PNG}b`)
  expect(forwarded).toContain(`${PNG}c`)
  expect(forwarded).toContain("this model accepts at most 2 images")
})

test("does not retry rejections it cannot repair", async () => {
  const sent = upstream(() => "Unsupported parameter: 'reasoning' is bad")

  const error = await createResponses({
    model: "gpt-unrepairable",
    input: "hi",
  }).catch((caught: unknown) => caught)

  expect(error).toBeInstanceOf(HTTPError)
  expect(sent).toHaveLength(1)
})

test("adds no description to hosted tools in additional_tools", async () => {
  const sent = upstream()

  await createResponses({
    model: "gpt-hosted",
    input: [
      {
        type: "additional_tools",
        role: "developer",
        tools: [
          { type: "web_search" },
          { type: "function", name: "shell", description: "" },
        ],
      },
    ],
  } as ResponsesApiRequest)

  expect(inputOf(sent[0])[0].tools).toEqual([
    { type: "web_search" },
    { type: "function", name: "shell", description: "Tool shell" },
  ])
})

const grokRequest = {
  model: "grok-4.7",
  stream: true,
  input: [
    {
      type: "additional_tools",
      role: "developer",
      tools: [{ type: "custom", name: "exec" }],
    },
    { type: "reasoning", summary: [], content: null, encrypted_content: "e" },
    {
      type: "custom_tool_call",
      id: "ctc_1",
      call_id: "c1",
      name: "exec",
      input: "ls",
    },
    { type: "custom_tool_call_output", call_id: "c1", output: "ok" },
    {
      type: "function_call",
      call_id: "c2",
      name: "shot",
      namespace: "mcp__probe",
      arguments: "{}",
    },
    { type: "function_call_output", call_id: "c2", output: "ok" },
  ],
  tools: [
    { type: "web_search" },
    { type: "function", name: "shell" },
    {
      type: "namespace",
      name: "mcp__probe",
      tools: [{ type: "function", name: "shot" }],
    },
  ],
} as ResponsesApiRequest

test("adapts Codex tools for xAI and restores namespaces in the reply", async () => {
  const call = { type: "function_call", name: "mcp__probe__shot", id: "fc_1" }
  const events = [
    { type: "response.output_item.added", output_index: 0, item: call },
    { type: "response.output_item.done", output_index: 0, item: call },
    { type: "response.completed", response: { output: [call] } },
  ]
  const sent = upstream(
    () =>
      new Response(
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      ),
  )

  const response = await createResponses(grokRequest)
  const reply = await response.text()

  expect(sent[0]?.body.tools).toEqual([
    { type: "function", name: "shell" },
    { type: "function", name: "mcp__probe__shot" },
  ])
  expect(inputOf(sent[0])).toEqual([
    { type: "reasoning", summary: [], encrypted_content: "e" },
    {
      type: "function_call",
      call_id: "c1",
      name: "exec",
      arguments: '{"input":"ls"}',
    },
    { type: "function_call_output", call_id: "c1", output: "ok" },
    {
      type: "function_call",
      call_id: "c2",
      name: "mcp__probe__shot",
      arguments: "{}",
    },
    { type: "function_call_output", call_id: "c2", output: "ok" },
  ])
  expect(reply).not.toContain("mcp__probe__shot")
  expect(reply.match(/"name":"shot"/g)).toHaveLength(3)
  expect(reply.match(/"namespace":"mcp__probe"/g)).toHaveLength(3)
})

test("restores namespaces in non-streaming xAI replies", async () => {
  upstream(() =>
    Response.json({
      output: [{ type: "function_call", name: "mcp__probe__shot" }],
    }),
  )

  const response = await createResponses({ ...grokRequest, stream: false })

  expect(await response.json()).toEqual({
    output: [{ type: "function_call", name: "shot", namespace: "mcp__probe" }],
  })
})

test("answers a Responses websocket upgrade with 426", async () => {
  const response = await server.request("/v1/responses", {
    headers: { upgrade: "websocket", connection: "Upgrade" },
  })

  expect(response.status).toBe(426)
})
