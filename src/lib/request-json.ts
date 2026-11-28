import type { Context } from "hono"

const utf8Decoder = new TextDecoder()

export async function readJsonBody<T = unknown>(c: Context): Promise<T> {
  const bytes = await c.req.arrayBuffer()
  const text = utf8Decoder.decode(bytes)
  return JSON.parse(text) as T
}
