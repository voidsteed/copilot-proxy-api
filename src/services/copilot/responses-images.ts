import type {
  ResponsesApiRequest,
  ResponsesContentPart,
  ResponsesInputItem,
} from "~/routes/responses/types"

export const IMAGE_STRIPPED_PLACEHOLDER =
  "[image removed to stay under upstream payload limit]"
const INVALID_OUTPUT_IMAGE_PLACEHOLDER =
  "[image output removed because its URL is not valid for Copilot Responses]"
// Copilot reads these inline; other schemes such as file: are rejected.
const INLINE_IMAGE_URL = /^data:image\/(?:png|jpe?g|webp|gif);base64,./i
const IMAGE_FIELDS = ["content", "output"] as const

export interface ImageLocation {
  field: (typeof IMAGE_FIELDS)[number]
  inputIndex: number
  partIndex: number
}

/** Every `input_image`, oldest first, including images returned by tools. */
export function collectImageLocations(
  payload: ResponsesApiRequest,
): Array<ImageLocation> {
  if (typeof payload.input === "string") return []

  const locations: Array<ImageLocation> = []
  for (const [inputIndex, item] of payload.input.entries()) {
    for (const field of IMAGE_FIELDS) {
      const parts = item[field]
      if (!Array.isArray(parts)) continue
      for (const [partIndex, part] of parts.entries()) {
        if (part.type === "input_image") {
          locations.push({ field, inputIndex, partIndex })
        }
      }
    }
  }
  return locations
}

export function replaceImage(
  payload: ResponsesApiRequest,
  location: ImageLocation,
  text = IMAGE_STRIPPED_PLACEHOLDER,
): ResponsesApiRequest {
  return updateImagePart(payload, location, () => ({
    type: "input_text",
    text,
  }))
}

/** `detail: "original"` is rejected by some models; `"high"` is the closest. */
export function downgradeOriginalDetail(
  payload: ResponsesApiRequest,
): ResponsesApiRequest {
  let result = payload
  for (const location of collectImageLocations(payload)) {
    result = updateImagePart(result, location, (part) =>
      (part.detail as string | undefined) === "original" ?
        { ...part, detail: "high" }
      : part,
    )
  }
  return result
}

function updateImagePart(
  payload: ResponsesApiRequest,
  location: ImageLocation,
  update: (part: ResponsesContentPart) => ResponsesContentPart,
): ResponsesApiRequest {
  if (typeof payload.input === "string") return payload

  const item = payload.input[location.inputIndex]
  const parts = item[location.field]
  if (!Array.isArray(parts)) return payload
  const next = update(parts[location.partIndex])
  if (next === parts[location.partIndex]) return payload

  const input = [...payload.input]
  input[location.inputIndex] = {
    ...item,
    [location.field]: parts.with(location.partIndex, next),
  }
  return { ...payload, input }
}

export function sanitizeInvalidOutputImages(
  payload: ResponsesApiRequest,
): ResponsesApiRequest {
  if (typeof payload.input === "string") return payload

  let input: Array<ResponsesInputItem> | undefined
  for (const [index, item] of payload.input.entries()) {
    if (!Array.isArray(item.output)) continue

    const sanitizedOutput = sanitizeOutputParts(item.output)
    if (sanitizedOutput === item.output) continue

    input ??= [...payload.input]
    input[index] = { ...item, output: sanitizedOutput }
  }

  return input ? { ...payload, input } : payload
}

function sanitizeOutputParts(
  output: Array<ResponsesContentPart>,
): Array<ResponsesContentPart> {
  const sanitizedOutput = output.map((part) => sanitizeOutputPart(part))
  const changed = sanitizedOutput.some((part, index) => part !== output[index])

  return changed ? sanitizedOutput : output
}

function sanitizeOutputPart(part: ResponsesContentPart): ResponsesContentPart {
  if (hasInvalidImageUrl(part)) {
    return {
      type: "input_text",
      text: INVALID_OUTPUT_IMAGE_PLACEHOLDER,
    }
  }

  if (typeof part.image_url === "string" && part.type !== "input_image") {
    return {
      type: "input_image",
      image_url: part.image_url,
      detail: part.detail,
    }
  }

  if (part.type === "output_text") {
    return {
      type: "input_text",
      text: part.text ?? "",
    }
  }

  return part
}

function hasInvalidImageUrl(part: { image_url?: unknown }): boolean {
  if (
    !("image_url" in part)
    || part.image_url === null
    || part.image_url === undefined
  ) {
    return false
  }
  return typeof part.image_url !== "string" || !isSupportedUrl(part.image_url)
}

function isSupportedUrl(value: string): boolean {
  if (INLINE_IMAGE_URL.test(value)) return true
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}
