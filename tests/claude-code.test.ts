import { afterEach, describe, expect, mock, test } from "bun:test"
import { readFile } from "node:fs/promises"

import type { HeaderReader } from "~/lib/claude-code"
import type { ChatInitiatorPolicy } from "~/services/copilot/create-chat-completions"
import type { ModelsResponse } from "~/services/copilot/get-models"

import {
  CLAUDE_CODE_PROXY_ENV_DEFAULTS,
  resolveClaudeCodeInitiatorPolicy,
} from "~/lib/claude-code"
import { state } from "~/lib/state"
import { server } from "~/server"

const originalFetch = globalThis.fetch
const originalToken = state.copilotToken
const originalModels = state.models
const originalVsCodeVersion = state.vsCodeVersion
const originalAccountType = state.accountType
const originalLocalApiKeys = state.localApiKeys

afterEach(() => {
  globalThis.fetch = originalFetch
  state.copilotToken = originalToken
  state.models = originalModels
  state.vsCodeVersion = originalVsCodeVersion
  state.accountType = originalAccountType
  state.localApiKeys = originalLocalApiKeys
  mock.restore()
})

function seedChatModel(id = "claude-sonnet-4.6") {
  state.copilotToken = "test-token"
  state.vsCodeVersion = "1.0.0"
  state.accountType = "individual"
  state.localApiKeys = []
  state.models = {
    object: "list",
    data: [
      {
        id,
        object: "model",
        name: id,
        model_picker_enabled: true,
        preview: false,
        vendor: "Anthropic",
        version: "1",
        supported_endpoints: ["/chat/completions"],
        capabilities: {
          family: id,
          limits: {
            max_context_window_tokens: 200_000,
            max_output_tokens: 16_000,
            max_prompt_tokens: 180_000,
          },
          object: "model_capabilities",
          supports: { streaming: true, tool_calls: true },
          tokenizer: "o200k_base",
          type: "chat",
        },
      },
    ],
  } satisfies ModelsResponse
}

function captureUpstreamHeaders(stream: boolean) {
  const captured: Array<Headers> = []
  const fetchMock = mock((_url: string, init?: RequestInit) => {
    captured.push(new Headers(init?.headers))
    if (stream) {
      const body = [
        `data: ${JSON.stringify({
          id: "chatcmpl_stream",
          object: "chat.completion.chunk",
          created: 0,
          model: "claude-sonnet-4.6",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "ok" },
              finish_reason: null,
              logprobs: null,
            },
          ],
        })}`,
        `data: ${JSON.stringify({
          id: "chatcmpl_stream",
          object: "chat.completion.chunk",
          created: 0,
          model: "claude-sonnet-4.6",
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: "stop",
              logprobs: null,
            },
          ],
          usage: {
            prompt_tokens: 4,
            completion_tokens: 1,
            total_tokens: 5,
          },
        })}`,
        "data: [DONE]",
        "",
      ].join("\n\n")
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    }

    return new Response(
      JSON.stringify({
        id: "chatcmpl_nonstream",
        object: "chat.completion",
        created: 0,
        model: "claude-sonnet-4.6",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "ok" },
            logprobs: null,
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  })
  globalThis.fetch = fetchMock as unknown as typeof fetch
  return { captured, fetchMock }
}

describe("resolveClaudeCodeInitiatorPolicy", () => {
  const cases: Array<{
    expected: ChatInitiatorPolicy
    headers: Record<string, string>
    label: string
  }> = [
    {
      label: "auxiliary class maps to agent",
      headers: { "x-claude-code-request-class": "auxiliary" },
      expected: "agent",
    },
    {
      label: "compaction class maps to agent",
      headers: { "x-claude-code-request-class": "compaction" },
      expected: "agent",
    },
    {
      label: "subagent class maps to agent",
      headers: { "x-claude-code-request-class": "subagent" },
      expected: "agent",
    },
    {
      label: "workflow class maps to agent",
      headers: { "x-claude-code-request-class": "workflow" },
      expected: "agent",
    },
    {
      label: "main class falls back to from-messages",
      headers: { "x-claude-code-request-class": "main" },
      expected: "from-messages",
    },
    {
      label: "absent headers fall back to from-messages",
      headers: {},
      expected: "from-messages",
    },
    {
      label: "empty request class falls back to from-messages",
      headers: { "x-claude-code-request-class": "" },
      expected: "from-messages",
    },
    {
      label: "whitespace request class falls back to from-messages",
      headers: { "x-claude-code-request-class": "   \t " },
      expected: "from-messages",
    },
    {
      label: "mixed case agent class maps to agent",
      headers: { "x-claude-code-request-class": "AuXiLiArY" },
      expected: "agent",
    },
    {
      label: "uppercase agent class with whitespace padding maps to agent",
      headers: { "x-claude-code-request-class": "  COMPACTION \t" },
      expected: "agent",
    },
    {
      label: "unknown request class falls back to from-messages",
      headers: { "x-claude-code-request-class": "unknown-class" },
      expected: "from-messages",
    },
    {
      label: "agent id takes precedence over main request class",
      headers: {
        "x-claude-code-request-class": "main",
        "x-claude-code-agent-id": "subagent-123",
      },
      expected: "agent",
    },
    {
      label: "agent id alone maps to agent",
      headers: { "x-claude-code-agent-id": "  agent-42  " },
      expected: "agent",
    },
    {
      label: "blank agent id is ignored when class is main",
      headers: {
        "x-claude-code-request-class": "main",
        "x-claude-code-agent-id": "   ",
      },
      expected: "from-messages",
    },
    {
      label: "empty agent id is ignored when class is absent",
      headers: { "x-claude-code-agent-id": "" },
      expected: "from-messages",
    },
    {
      label: "blank agent id still honors auxiliary request class",
      headers: {
        "x-claude-code-request-class": "auxiliary",
        "x-claude-code-agent-id": "   ",
      },
      expected: "agent",
    },
  ]

  test.each(cases)("$label", ({ headers, expected }) => {
    expect(resolveClaudeCodeInitiatorPolicy(new Headers(headers))).toBe(
      expected,
    )
  })

  test("accepts any HeaderReader implementation", () => {
    const reader: HeaderReader = {
      get: (name) =>
        name === "x-claude-code-request-class" ? "workflow" : null,
    }
    expect(resolveClaudeCodeInitiatorPolicy(reader)).toBe("agent")
  })
})

describe("POST /v1/messages gateway header forwarding", () => {
  const cases: Array<{
    expectedInitiator: "agent" | "user"
    headers: Record<string, string>
    label: string
    messages: Array<{ content: string; role: "assistant" | "user" }>
    stream: boolean
  }> = [
    {
      expectedInitiator: "agent",
      headers: {
        "x-claude-code-request-class": "auxiliary",
        "x-claude-code-extra": "classifier",
      },
      label: "non-streaming auxiliary request sends X-Initiator: agent",
      messages: [{ role: "user", content: "check tool call safety" }],
      stream: false,
    },
    {
      expectedInitiator: "agent",
      headers: {
        "x-claude-code-request-class": "main",
        "x-claude-code-agent-id": "subagent-9",
      },
      label: "non-streaming agent id overrides main class to agent",
      messages: [{ role: "user", content: "inspect file" }],
      stream: false,
    },
    {
      expectedInitiator: "user",
      headers: { "x-claude-code-request-class": "main" },
      label: "non-streaming main user-only request sends X-Initiator: user",
      messages: [{ role: "user", content: "hello" }],
      stream: false,
    },
    {
      expectedInitiator: "agent",
      headers: { "x-claude-code-request-class": "main" },
      label: "non-streaming main multi-turn request sends X-Initiator: agent",
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
        { role: "user", content: "follow up" },
      ],
      stream: false,
    },
    {
      expectedInitiator: "user",
      headers: {},
      label:
        "non-streaming request without hint headers sends X-Initiator: user",
      messages: [{ role: "user", content: "hello" }],
      stream: false,
    },
    {
      expectedInitiator: "agent",
      headers: {
        "x-claude-code-request-class": "compaction",
        "x-claude-code-extra": "compact",
      },
      label: "streaming compaction request sends X-Initiator: agent",
      messages: [{ role: "user", content: "summarize conversation" }],
      stream: true,
    },
    {
      expectedInitiator: "agent",
      headers: {
        "x-claude-code-request-class": "main",
        "x-claude-code-agent-id": "workflow-agent",
      },
      label: "streaming agent id overrides main class to agent",
      messages: [{ role: "user", content: "run check" }],
      stream: true,
    },
    {
      expectedInitiator: "user",
      headers: { "x-claude-code-request-class": "main" },
      label: "streaming main user-only request sends X-Initiator: user",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    },
    {
      expectedInitiator: "user",
      headers: {},
      label: "streaming request without hint headers sends X-Initiator: user",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    },
  ]

  test.each(cases)(
    "$label",
    async ({ expectedInitiator, headers, messages, stream }) => {
      seedChatModel()
      const { captured, fetchMock } = captureUpstreamHeaders(stream)

      const response = await server.request("/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify({
          model: "claude-sonnet-4.6",
          max_tokens: 64,
          stream,
          messages,
        }),
      })

      expect(response.status).toBe(200)
      await response.text()
      expect(fetchMock).toHaveBeenCalledTimes(1)

      expect(captured).toHaveLength(1)
      const upstreamHeaders = captured[0]
      expect(upstreamHeaders.get("x-initiator")).toBe(expectedInitiator)
      for (const [name] of upstreamHeaders) {
        expect(name.toLowerCase().startsWith("x-claude-code-")).toBe(false)
      }
    },
  )
})

describe("CLAUDE_CODE_PROXY_ENV_DEFAULTS cross-surface parity", () => {
  test("desktop-rust contracts.rs matches CLAUDE_CODE_PROXY_ENV_DEFAULTS and uses it in create_config_file_preview", async () => {
    const source = await readFile(
      new URL("../desktop-rust/src/contracts.rs", import.meta.url),
      "utf8",
    )
    const constMatch =
      /pub const CLAUDE_CODE_PROXY_ENV_DEFAULTS: &\[\(&str, &str\)\] = &\[([\s\S]*?)\];/.exec(
        source,
      )
    expect(constMatch).not.toBeNull()

    const rustEntries = Array.from(
      (constMatch?.[1] ?? "").matchAll(/\("([^"]+)",\s*"([^"]+)"\)/g),
      ([, key, value]) => [key, value] as const,
    )
    expect(rustEntries).toEqual(Object.entries(CLAUDE_CODE_PROXY_ENV_DEFAULTS))

    const previewStart = source.indexOf("pub fn create_config_file_preview(")
    const previewEnd = source.indexOf("pub fn create_launch_preview(")
    expect(previewStart).toBeGreaterThan(-1)
    expect(previewEnd).toBeGreaterThan(previewStart)
    const previewBody = source.slice(previewStart, previewEnd)
    expect(previewBody).toContain("CLAUDE_CODE_PROXY_ENV_DEFAULTS")
  })

  test("README.md .claude/settings.json example stays in sync with CLAUDE_CODE_PROXY_ENV_DEFAULTS", async () => {
    const readme = await readFile(
      new URL("../README.md", import.meta.url),
      "utf8",
    )
    const sectionStart = readme.indexOf(
      "### Manual Configuration with `settings.json`",
    )
    expect(sectionStart).toBeGreaterThan(-1)
    const jsonMatch = /```json\n([\s\S]*?)\n```/.exec(
      readme.slice(sectionStart),
    )
    expect(jsonMatch).not.toBeNull()

    const parsed = JSON.parse(jsonMatch?.[1] ?? "{}") as {
      env?: Record<string, string>
    }
    const env = parsed.env ?? {}

    for (const [key, value] of Object.entries(CLAUDE_CODE_PROXY_ENV_DEFAULTS)) {
      expect(env[key]).toBe(value)
    }

    const managedKeys = Object.keys(env)
      .filter(
        (key) =>
          key.startsWith("CLAUDE_CODE_")
          || key.startsWith("DISABLE_NON_ESSENTIAL_"),
      )
      .toSorted()
    const expectedKeys = Object.keys(CLAUDE_CODE_PROXY_ENV_DEFAULTS).toSorted()
    expect(managedKeys).toEqual(expectedKeys)
  })
})
