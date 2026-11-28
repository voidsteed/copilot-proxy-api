import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { createServer as createNetServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"

interface NodeHarnessResult {
  responsesNonStream: { status: number; body: string }
  responsesStream: { status: number; body: string }
  geminiGenerate: { status: number; body: string }
  geminiStream: { status: number; body: string }
  largePostStatus: number
  debugTraces: Array<{
    path: string
    status: number
    ok: boolean
    client?: { remoteAddress?: string }
  }>
  completedSummaries: Array<{
    path: string
    status: number
    outcome: string
  }>
  upstreamSignalsAbortedBeforeReply: Array<boolean>
  clientDisconnectAbortedUpstream: boolean
}

const REQUEST_HARNESS_SCRIPT = `
import { writeFile } from "node:fs/promises";
import { Hono } from "hono";
import { serve } from "srvx";
import { createRequestLogMiddleware } from "./lib/request-log.js";
import { state } from "./lib/state.js";
import { server } from "./server.js";

const upstreamSignalsAbortedBeforeReply = [];
const completedSummaries = [];
let disconnectAbortResolve;
const disconnectAborted = new Promise((resolve) => {
  disconnectAbortResolve = resolve;
});
let disconnectStartedResolve;
const disconnectStarted = new Promise((resolve) => {
  disconnectStartedResolve = resolve;
});

function unrefDelay(ms, value) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(value), ms);
    timer.unref();
  });
}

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
        supports: { streaming: true, tool_calls: true, reasoning_effort: ["high"] },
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
  ],
};

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.includes("githubcopilot.com")) {
    return originalFetch(input, init);
  }
  const signal = init?.signal;
  const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : {};

  if (parsedBody.input === "wait-for-disconnect") {
    disconnectStartedResolve();
    return new Promise((_resolve, reject) => {
      const onAbort = () => {
        disconnectAbortResolve(true);
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  await unrefDelay(15, undefined);
  upstreamSignalsAbortedBeforeReply.push(Boolean(signal?.aborted));
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("This operation was aborted", "AbortError");
  }

  if (url.endsWith("/responses")) {
    if (parsedBody.stream) {
      const sse = [
        "event: response.completed",
        'data: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[]}}',
        "",
        "",
      ].join("\\n");
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ id: "resp_1", status: "completed", output: [] });
  }

  if (parsedBody.stream) {
    const chunk = {
      id: "chat_1",
      choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }],
    };
    return new Response(\`data: \${JSON.stringify(chunk)}\\n\\ndata: [DONE]\\n\\n\`, {
      headers: { "content-type": "text/event-stream" },
    });
  }

  return Response.json({
    id: "chat_1",
    choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
  });
};

const app = new Hono();
app.use(
  createRequestLogMiddleware(
    () => {},
    (summary) => {
      completedSummaries.push({
        path: summary.path,
        status: summary.status,
        outcome: summary.outcome,
      });
    },
  ),
);
app.route("/", server);

const srv = serve({
  fetch: app.fetch,
  port: 0,
  hostname: "127.0.0.1",
  gracefulShutdown: false,
  silent: true,
});
await srv.ready();
const baseUrl = srv.url.replace(/\\/$/, "");

try {
  const responsesNonStreamRes = await originalFetch(\`\${baseUrl}/v1/responses\`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.1-sol", input: "Say hello", stream: false }),
  });
  const responsesNonStream = {
    status: responsesNonStreamRes.status,
    body: await responsesNonStreamRes.text(),
  };

  const responsesStreamRes = await originalFetch(\`\${baseUrl}/v1/responses\`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.1-sol", input: "Say hello", stream: true }),
  });
  const responsesStream = {
    status: responsesStreamRes.status,
    body: await responsesStreamRes.text(),
  };

  const geminiGenerateRes = await originalFetch(
    \`\${baseUrl}/v1beta/models/gemini-4-neon:generateContent\`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
    },
  );
  const geminiGenerate = {
    status: geminiGenerateRes.status,
    body: await geminiGenerateRes.text(),
  };

  const geminiStreamRes = await originalFetch(
    \`\${baseUrl}/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse\`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
    },
  );
  const geminiStream = {
    status: geminiStreamRes.status,
    body: await geminiStreamRes.text(),
  };

  const largeVideoBase64 = Buffer.alloc(6_000_000, 0x20).toString("base64");
  const largePostRes = await originalFetch(
    \`\${baseUrl}/v1beta/models/gemini-4-neon:generateContent\`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contents: [
          { role: "user", parts: [{ text: "check clip" }] },
          { role: "model", parts: [{ functionCall: { id: "c1", name: "read_file" } }] },
          {
            role: "model",
            parts: [
              {
                functionResponse: {
                  id: "c1",
                  name: "read_file",
                  response: { output: "Showing binary file of type video/mp4" },
                  parts: [{ inlineData: { mimeType: "video/mp4", data: largeVideoBase64 } }],
                },
              },
            ],
          },
        ],
      }),
    },
  );
  await largePostRes.text();

  const debugRes = await originalFetch(\`\${baseUrl}/debug/requests\`);
  const debugJson = await debugRes.json();

  const disconnectController = new AbortController();
  const pendingClientReq = originalFetch(\`\${baseUrl}/v1/responses\`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.1-sol", input: "wait-for-disconnect", stream: false }),
    signal: disconnectController.signal,
  }).then(() => "completed").catch(() => "aborted");

  const started = await Promise.race([
    disconnectStarted.then(() => true),
    pendingClientReq.then(() => false),
    unrefDelay(1500, false),
  ]);
  disconnectController.abort();
  await pendingClientReq;

  const clientDisconnectAbortedUpstream = started
    ? await Promise.race([disconnectAborted, unrefDelay(1500, false)])
    : false;
  await unrefDelay(20, undefined);

  await writeFile(
    process.argv[2],
    JSON.stringify({
      responsesNonStream,
      responsesStream,
      geminiGenerate,
      geminiStream,
      largePostStatus: largePostRes.status,
      debugTraces: debugJson.data ?? [],
      completedSummaries,
      upstreamSignalsAbortedBeforeReply,
      clientDisconnectAbortedUpstream,
    }),
    "utf8",
  );
} finally {
  await srv.close(true);
}
`

const LIFECYCLE_HARNESS_SCRIPT = `
import { serve } from "srvx";

const mode = process.argv[2];
const port = Number(process.argv[3]);
const timer = setInterval(() => {}, 60_000);
timer.unref();

const srv = serve({
  fetch: () => new Response("ok"),
  port,
  hostname: "127.0.0.1",
  gracefulShutdown: false,
  silent: true,
});
await srv.ready();
if (mode === "signal") {
  process.stdout.write("READY\\n");
}
`

async function prepareNodeWorkDir(): Promise<string> {
  const repoRoot = path.resolve(import.meta.dir, "..")
  const workDir = await mkdtemp(path.join(tmpdir(), "copilot-proxy-node-srvx-"))
  const build = await Bun.build({
    entrypoints: [
      path.join(repoRoot, "src/server.ts"),
      path.join(repoRoot, "src/lib/state.ts"),
      path.join(repoRoot, "src/lib/request-log.ts"),
    ],
    root: path.join(repoRoot, "src"),
    outdir: workDir,
    target: "node",
    format: "esm",
    packages: "external",
    splitting: true,
  })
  if (!build.success) {
    await rm(workDir, { recursive: true, force: true })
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
  return workDir
}

function runNodeScript(
  args: Array<string>,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<{
  stdout: string
  stderr: string
  exitCode: number | null
  signal: NodeJS.Signals | null
}> {
  const repoRoot = path.resolve(import.meta.dir, "..")
  const timeoutMs = options.timeoutMs ?? 10_000
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.NODE_BIN ?? "node", args, {
      cwd: repoRoot,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let out = ""
    let err = ""
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, timeoutMs)
    timer.unref()

    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8")
    })
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8")
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on("close", (code, signal) => {
      clearTimeout(timer)
      if (timedOut) {
        reject(new Error(`Node child timed out after ${timeoutMs}ms:\n${err}`))
        return
      }
      resolve({ stdout: out, stderr: err, exitCode: code, signal })
    })
  })
}

test("Node.js srvx server keeps req.signal active after POST body reads, tracks request-log outcomes, and aborts on disconnect", async () => {
  const workDir = await prepareNodeWorkDir()
  try {
    const harnessPath = path.join(workDir, "request-harness.mjs")
    const resultPath = path.join(workDir, "result.json")
    await writeFile(harnessPath, REQUEST_HARNESS_SCRIPT, "utf8")

    const run = await runNodeScript([harnessPath, resultPath])
    if (run.exitCode !== 0) {
      throw new Error(
        `Node harness exited with ${run.exitCode}:\n${run.stderr}\n${run.stdout}`,
      )
    }

    const result = JSON.parse(
      await readFile(resultPath, "utf8"),
    ) as NodeHarnessResult

    expect(result.responsesNonStream.status).toBe(200)
    expect(JSON.parse(result.responsesNonStream.body)).toMatchObject({
      id: "resp_1",
      status: "completed",
    })

    expect(result.responsesStream.status).toBe(200)
    expect(result.responsesStream.body).toContain("event: response.completed")

    expect(result.geminiGenerate.status).toBe(200)
    expect(result.geminiGenerate.body).toContain('"text":"hi"')

    expect(result.geminiStream.status).toBe(200)
    expect(result.geminiStream.body).toContain('"text":"hi"')

    expect(result.largePostStatus).toBe(200)
    expect(result.upstreamSignalsAbortedBeforeReply).toEqual([
      false,
      false,
      false,
      false,
      false,
    ])

    const responsesTraces = result.debugTraces.filter(
      (entry) => entry.path === "/v1/responses",
    )
    expect(responsesTraces.length).toBeGreaterThanOrEqual(2)
    for (const trace of responsesTraces) {
      expect(trace.status).toBe(200)
      expect(trace.ok).toBe(true)
      expect(trace.client?.remoteAddress).toBe("127.0.0.1")
    }

    const completedResponses = result.completedSummaries.filter(
      (entry) =>
        entry.path === "/v1/responses" && entry.outcome === "completed",
    )
    expect(completedResponses).toHaveLength(2)
    expect(
      result.completedSummaries.some(
        (entry) =>
          entry.path === "/v1/responses"
          && entry.outcome === "cancelled"
          && entry.status === 499,
      ),
    ).toBe(true)

    expect(result.clientDisconnectAbortedUpstream).toBe(true)
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}, 15_000)

test("Node.js srvx server exits promptly on SIGTERM with CI/TEST unset and rejects on occupied port", async () => {
  const workDir = await prepareNodeWorkDir()
  const blocker = createNetServer()
  try {
    const lifecyclePath = path.join(workDir, "lifecycle-harness.mjs")
    await writeFile(lifecyclePath, LIFECYCLE_HARNESS_SCRIPT, "utf8")

    const cleanEnv = { ...process.env }
    delete cleanEnv.CI
    delete cleanEnv.TEST

    const repoRoot = path.resolve(import.meta.dir, "..")
    const signalExit = await new Promise<{
      exitCode: number | null
      signal: NodeJS.Signals | null
    }>((resolve, reject) => {
      const child = spawn(
        process.env.NODE_BIN ?? "node",
        [lifecyclePath, "signal", "0"],
        { cwd: repoRoot, env: cleanEnv, stdio: ["ignore", "pipe", "pipe"] },
      )
      let stderr = ""
      let killed = false
      const timer = setTimeout(() => {
        killed = true
        child.kill("SIGKILL")
      }, 5000)
      timer.unref()

      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("READY")) {
          child.kill("SIGTERM")
        }
      })
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8")
      })
      child.on("error", (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.on("close", (exitCode, signal) => {
        clearTimeout(timer)
        if (killed) {
          reject(new Error(`Node process hung after SIGTERM:\n${stderr}`))
          return
        }
        resolve({ exitCode, signal })
      })
    })
    expect(
      signalExit.signal === "SIGTERM" || signalExit.exitCode !== null,
    ).toBe(true)

    const occupiedPort = await new Promise<number>((resolve, reject) => {
      blocker.once("error", reject)
      blocker.listen(0, "127.0.0.1", () => {
        const address = blocker.address()
        if (typeof address === "object" && address !== null) {
          resolve(address.port)
        } else {
          reject(new Error("Failed to resolve occupied port"))
        }
      })
    })

    const bindFailure = await runNodeScript(
      [lifecyclePath, "bind", String(occupiedPort)],
      { timeoutMs: 5000, env: cleanEnv },
    )
    expect(bindFailure.exitCode).not.toBe(0)
    expect(bindFailure.stderr).toContain("EADDRINUSE")
  } finally {
    await new Promise<void>((resolve) => {
      if (!blocker.listening) {
        resolve()
        return
      }
      blocker.close(() => resolve())
    })
    await rm(workDir, { recursive: true, force: true })
  }
}, 15_000)
