import type { ResponsesApiRequest } from "~/routes/responses/types"

import {
  collectImageLocations,
  downgradeOriginalDetail,
  replaceImage,
} from "./responses-images"

// Copilot enforces some limits only for some models, and the model list does not
// describe them. Learn each one from its rejection, repair the request, and
// apply it up front for that model from then on.
interface ModelConstraints {
  maxImages?: number
  noOriginalDetail?: boolean
  unsupported: Set<string>
}

const constraints = new Map<string, ModelConstraints>()
// Only parameters whose removal cannot change what the request asks for.
const SAMPLING_PARAMETERS = new Set([
  "frequency_penalty",
  "logprobs",
  "presence_penalty",
  "temperature",
  "top_logprobs",
  "top_p",
])

export function applyModelConstraints(
  payload: ResponsesApiRequest,
): ResponsesApiRequest {
  const known = constraints.get(payload.model)
  if (!known) return payload

  let result = omitParameters(payload, known.unsupported)
  if (known.noOriginalDetail) result = downgradeOriginalDetail(result)
  if (known.maxImages !== undefined) {
    result = keepNewestImages(result, known.maxImages)
  }
  return result
}

/** The repaired payload for a rejection we understand, otherwise undefined. */
export function repairRejectedPayload(
  payload: ResponsesApiRequest,
  errorBody: string,
): ResponsesApiRequest | undefined {
  const known = constraints.get(payload.model) ?? { unsupported: new Set() }
  const parameter =
    /Unsupported parameter: '(\w+)' is not supported with this model/.exec(
      errorBody,
    )?.[1]
  const maxImages = /Exceeded maximum number of images \((\d+)\)/.exec(
    errorBody,
  )?.[1]

  if (parameter && SAMPLING_PARAMETERS.has(parameter)) {
    known.unsupported.add(parameter)
  } else if (maxImages) {
    known.maxImages = Number(maxImages)
  } else if (errorBody.includes("image detail is invalid or unsupported")) {
    known.noOriginalDetail = true
  } else {
    return undefined
  }
  constraints.set(payload.model, known)

  const repaired = applyModelConstraints(payload)
  return repaired === payload ? undefined : repaired
}

function omitParameters(
  payload: ResponsesApiRequest,
  names: Set<string>,
): ResponsesApiRequest {
  if (![...names].some((name) => name in payload)) return payload
  return Object.fromEntries(
    Object.entries(payload).filter(([name]) => !names.has(name)),
  ) as ResponsesApiRequest
}

function keepNewestImages(
  payload: ResponsesApiRequest,
  maxImages: number,
): ResponsesApiRequest {
  const locations = collectImageLocations(payload)
  const excess = Math.max(0, locations.length - maxImages)
  let result = payload
  for (const location of locations.slice(0, excess)) {
    result = replaceImage(
      result,
      location,
      `[older image removed: this model accepts at most ${maxImages} images]`,
    )
  }
  return result
}
