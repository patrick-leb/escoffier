const CONTINUE_TEXT = "Continue and provide your final response."

/** Returns true when a model ref targets Google / Gemini where trailing model turns fail with HTTP 400. */
export function isGeminiModel(model) {
  if (!model || typeof model !== "object") return false
  if (typeof model.providerID === "string" && model.providerID.toLowerCase().startsWith("google")) return true
  if (typeof model.id === "string" && model.id.toLowerCase().includes("gemini")) return true
  return false
}

/**
 * Ensures Gemini `session.hook("context")` message history never ends with an `assistant` turn
 * (for example when an agent hits its `steps:` cap and tools are disabled for wrap-up).
 */
export function guardGeminiContextMessages(event) {
  if (!isGeminiModel(event?.model) || !Array.isArray(event?.messages) || event.messages.length === 0) {
    return false
  }
  if (event.messages.at(-1)?.role !== "assistant") return false
  event.messages.push({
    role: "user",
    content: [{ type: "text", text: CONTINUE_TEXT }],
  })
  return true
}

/**
 * Defensive outbound `http.request` guard for Google GenerateContent (`contents`) and
 * Interactions (`input`) payloads that would otherwise end on a model/tool-call turn.
 */
export async function guardGeminiHttpRequest(event) {
  if (!isGeminiModel(event?.model) || !event?.request || typeof event.request.clone !== "function") {
    return false
  }
  const contentType = event.request.headers?.get?.("content-type") ?? ""
  if (!contentType.toLowerCase().includes("application/json")) return false

  try {
    const raw = await event.request.clone().text()
    const body = JSON.parse(raw)
    if (!body || typeof body !== "object") return false

    let mutated = false
    if (Array.isArray(body.contents) && body.contents.length > 0 && body.contents.at(-1)?.role === "model") {
      body.contents.push({ role: "user", parts: [{ text: CONTINUE_TEXT }] })
      mutated = true
    } else if (Array.isArray(body.input) && body.input.length > 0) {
      const last = body.input.at(-1)
      if (last?.role === "model") {
        body.input.push({ role: "user", content: [{ type: "text", text: CONTINUE_TEXT }] })
        mutated = true
      } else if (last?.type === "model_output" || last?.type === "thought" || last?.type === "function_call") {
        body.input.push({ type: "user_input", content: [{ type: "text", text: CONTINUE_TEXT }] })
        mutated = true
      }
    }

    if (!mutated) return false

    const headers = new Headers(event.request.headers)
    headers.delete("content-length")
    event.request = new Request(event.request.url, {
      method: event.request.method,
      headers,
      body: JSON.stringify(body),
      signal: event.request.signal,
    })
    return true
  } catch {
    return false
  }
}
