import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import type { Model } from "~/services/copilot/get-models"

import { state } from "~/lib/state"
import { server } from "~/server"

const originalFetch = globalThis.fetch
const models: Array<Model> = [
  {
    id: "gpt-6.1-sol",
    name: "GPT 6.1 Sol",
    vendor: "OpenAI",
    object: "model",
    version: "1",
    preview: false,
    model_picker_enabled: true,
    supported_endpoints: ["/responses"],
    capabilities: {
      family: "gpt-6.1-sol",
      type: "chat",
      object: "model_capabilities",
      tokenizer: "o200k_base",
      limits: { max_output_tokens: 32768 },
      supports: {
        streaming: true,
        tool_calls: true,
        reasoning_effort: ["high"],
      },
    },
  },
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    vendor: "Google",
    object: "model",
    version: "1",
    preview: true,
    model_picker_enabled: true,
    supported_endpoints: ["/chat/completions"],
    capabilities: {
      family: "gemini-4-neon",
      type: "chat",
      object: "model_capabilities",
      tokenizer: "o200k_base",
      limits: { max_output_tokens: 65536 },
      supports: {
        vision: true,
        streaming: true,
        tool_calls: true,
        reasoning_effort: ["low", "high"],
      },
    },
  },
]

const NODE_BOM_HARNESS = `
import { writeFile } from "node:fs/promises";
import { serve } from "srvx";
import { state } from "./lib/state.js";
import { server } from "./server.js";

state.copilotToken = "fake-copilot-token";
state.models = {
  object: "list",
  data: [
    {
      id: "gpt-6.1-sol",
      name: "GPT 6.1 Sol",
      vendor: "OpenAI",
      object: "model",
      version: "1",
      preview: false,
      model_picker_enabled: true,
      supported_endpoints: ["/responses"],
      capabilities: {
        family: "gpt-6.1-sol",
        type: "chat",
        object: "model_capabilities",
        tokenizer: "o200k_base",
        limits: { max_output_tokens: 32768 },
        supports: {
        streaming: true,
        tool_calls: true,
        reasoning_effort: ["high"],
      },
      },
    },
    {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      vendor: "Google",
      object: "model",
      version: "1",
      preview: true,
      model_picker_enabled: true,
      supported_endpoints: ["/chat/completions"],
      capabilities: {
        family: "gemini-4-neon",
        type: "chat",
        object: "model_capabilities",
        tokenizer: "o200k_base",
        limits: { max_output_tokens: 65536 },
        supports: { vision: true, streaming: true, tool_calls: true, reasoning_effort: ["low", "high"] },
      },
    },
    {
      id: "claude-sonnet-5.5",
      name: "Claude Sonnet 5.5",
      vendor: "Anthropic",
      object: "model",
      version: "1",
      preview: false,
      model_picker_enabled: true,
      supported_endpoints: ["/chat/completions"],
      capabilities: {
        family: "claude-sonnet-5.5",
        type: "chat",
        object: "model_capabilities",
        tokenizer: "o200k_base",
        limits: { max_output_tokens: 16384 },
        supports: { streaming: true, tool_calls: true },
      },
    },
  ],
};

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.includes("githubcopilot.com")) {
    return originalFetch(input, init);
  }
  if (url.endsWith("/responses")) {
    return Response.json({ id: "resp_bom", status: "completed", output: [] });
  }
  if (url.endsWith("/embeddings")) {
    return Response.json({ object: "list", data: [{ object: "embedding", embedding: [0.1], index: 0 }], model: "text-embedding-3-small", usage: { prompt_tokens: 1, total_tokens: 1 } });
  }
  return Response.json({
    id: "chat_bom",
    model: "gemini-4-neon",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  });
};

const srv = serve({
  fetch: server.fetch,
  port: 0,
  hostname: "127.0.0.1",
  gracefulShutdown: false,
  silent: true,
});
await srv.ready();
const baseUrl = srv.url.replace(/\\/$/, "");

function withUtf8Bom(payload, count = 1) {
  const boms = Array.from({ length: count }, () => Buffer.from([0xef, 0xbb, 0xbf]));
  return Buffer.concat([...boms, Buffer.from(JSON.stringify(payload), "utf8")]);
}

try {
  const responsesRes = await originalFetch(\`\${baseUrl}/v1/responses\`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: withUtf8Bom({ model: "gpt-6.1-sol", input: "hello", stream: false }),
  });
  const geminiRes = await originalFetch(
    \`\${baseUrl}/v1beta/models/gemini-4-neon:generateContent\`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: withUtf8Bom({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
    },
  );
  const chatRes = await originalFetch(\`\${baseUrl}/v1/chat/completions\`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: withUtf8Bom({
      model: "gemini-4-neon",
      messages: [{ role: "user", content: "hello" }],
      stream: false,
    }),
  });
  const messagesRes = await originalFetch(\`\${baseUrl}/v1/messages\`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: withUtf8Bom({
      model: "claude-sonnet-5.5",
      max_tokens: 16,
      messages: [{ role: "user", content: "hello" }],
      stream: false,
    }),
  });
  const countTokensRes = await originalFetch(\`\${baseUrl}/v1/messages/count_tokens\`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: withUtf8Bom({
      model: "claude-sonnet-5.5",
      messages: [{ role: "user", content: "hello" }],
    }),
  });
  const embeddingsRes = await originalFetch(\`\${baseUrl}/v1/embeddings\`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: withUtf8Bom({
      model: "text-embedding-3-small",
      input: "hello",
    }),
  });
  const doubleBomRes = await originalFetch(
    \`\${baseUrl}/v1beta/models/gemini-4-neon:generateContent\`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: withUtf8Bom({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }, 2),
    },
  );

  await writeFile(
    process.argv[2],
    JSON.stringify({
      responsesStatus: responsesRes.status,
      geminiStatus: geminiRes.status,
      chatStatus: chatRes.status,
      messagesStatus: messagesRes.status,
      countTokensStatus: countTokensRes.status,
      embeddingsStatus: embeddingsRes.status,
      doubleBomStatus: doubleBomRes.status,
    }),
    "utf8",
  );
} finally {
  await srv.close(true);
}
`

beforeEach(() => {
  state.copilotToken = "fake-copilot-token"
  state.models = { object: "list", data: models }
  state.localApiKeys = []
  state.rateLimitSeconds = undefined
  state.manualApprove = false
})

afterEach(() => {
  globalThis.fetch = originalFetch
  state.models = undefined
  state.copilotToken = undefined
  state.localApiKeys = []
  state.rateLimitSeconds = undefined
  state.manualApprove = false
})

test("Node.js srvx 1.0.8 routes accept UTF-8 BOM prefixed JSON bodies", async () => {
  const repoRoot = path.resolve(import.meta.dir, "..")
  const workDir = await mkdtemp(path.join(tmpdir(), "copilot-proxy-node-bom-"))
  try {
    const build = await Bun.build({
      entrypoints: [
        path.join(repoRoot, "src/server.ts"),
        path.join(repoRoot, "src/lib/state.ts"),
      ],
      root: path.join(repoRoot, "src"),
      outdir: workDir,
      target: "node",
      format: "esm",
      packages: "external",
      splitting: true,
    })
    if (!build.success) {
      throw new Error(build.logs.map((entry) => entry.message).join("\n"))
    }
    await symlink(
      path.join(repoRoot, "node_modules"),
      path.join(workDir, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    )
    await writeFile(
      path.join(workDir, "package.json"),
      JSON.stringify({ type: "module" }),
      "utf8",
    )
    const harnessPath = path.join(workDir, "bom-harness.mjs")
    const resultPath = path.join(workDir, "result.json")
    await writeFile(harnessPath, NODE_BOM_HARNESS, "utf8")

    const { exitCode, stderr } = await new Promise<{
      exitCode: number | null
      stderr: string
    }>((resolve, reject) => {
      const child = spawn(
        process.env.NODE_BIN ?? "node",
        [harnessPath, resultPath],
        { cwd: repoRoot, env: process.env, stdio: ["ignore", "pipe", "pipe"] },
      )
      let err = ""
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        child.kill("SIGKILL")
      }, 10_000)
      timer.unref()
      child.stderr.on("data", (chunk: Buffer) => {
        err += chunk.toString("utf8")
      })
      child.on("error", (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.on("close", (code) => {
        clearTimeout(timer)
        if (timedOut) {
          reject(new Error(`Node BOM harness timed out:\n${err}`))
          return
        }
        resolve({ exitCode: code, stderr: err })
      })
    })

    if (exitCode !== 0) {
      throw new Error(`Node BOM harness exited with ${exitCode}:\n${stderr}`)
    }

    const result = JSON.parse(await readFile(resultPath, "utf8")) as {
      responsesStatus: number
      geminiStatus: number
      chatStatus: number
      messagesStatus: number
      countTokensStatus: number
      embeddingsStatus: number
      doubleBomStatus: number
    }
    expect(result).toEqual({
      responsesStatus: 200,
      geminiStatus: 200,
      chatStatus: 200,
      messagesStatus: 200,
      countTokensStatus: 200,
      embeddingsStatus: 200,
      doubleBomStatus: 400,
    })

    const bunDoubleBom = await server.request(
      new Request(
        "http://localhost/v1beta/models/gemini-4-neon:generateContent",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: Buffer.concat([
            Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]),
            Buffer.from(
              JSON.stringify({
                contents: [{ role: "user", parts: [{ text: "hello" }] }],
              }),
              "utf8",
            ),
          ]),
        },
      ),
    )
    expect(bunDoubleBom.status).toBe(400)
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}, 15_000)

test("client-aborted /v1/responses returns HTTP 499 while independent upstream AbortError remains HTTP 500", async () => {
  const clientAbort = new AbortController()
  globalThis.fetch = Object.assign(
    (_input: string | URL | Request, init?: RequestInit) => {
      clientAbort.abort()
      const reason =
        init?.signal?.reason instanceof Error ?
          init.signal.reason
        : new DOMException("Aborted", "AbortError")
      return Promise.reject(reason)
    },
    { preconnect: originalFetch.preconnect },
  )

  const cancelledRes = await server.request(
    new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.1-sol",
        input: "hello",
        stream: false,
      }),
      signal: clientAbort.signal,
    }),
  )
  expect(cancelledRes.status).toBe(499)
  expect(await cancelledRes.json()).toEqual({
    type: "error",
    error: {
      type: "cancelled_error",
      message: "Request cancelled",
    },
  })

  const nanAbort = new AbortController()
  nanAbort.abort(Number.NaN)
  const nanAbortRes = await server.request(
    new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.1-sol",
        input: "hello",
        stream: false,
      }),
      signal: nanAbort.signal,
    }),
  )
  expect(nanAbortRes.status).toBe(499)

  const disconnectedClient = new AbortController()
  globalThis.fetch = Object.assign(
    () => {
      disconnectedClient.abort()
      return Promise.reject(
        new DOMException("Independent upstream timeout", "AbortError"),
      )
    },
    { preconnect: originalFetch.preconnect },
  )
  const independentAbortRes = await server.request(
    new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        messages: [{ role: "user", content: "hello" }],
        stream: false,
      }),
      signal: disconnectedClient.signal,
    }),
  )
  expect(independentAbortRes.status).toBe(500)
})
