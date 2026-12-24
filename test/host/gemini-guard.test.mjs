import assert from "node:assert/strict"
import test from "node:test"
import { guardGeminiContextMessages, guardGeminiHttpRequest, isGeminiModel } from "../../src/host/gemini-guard.js"

test("isGeminiModel matches google providers and gemini model IDs only", () => {
  assert.equal(isGeminiModel({ providerID: "google-ai-plan", id: "gemini-helium" }), true)
  assert.equal(isGeminiModel({ providerID: "google-vertex", id: "custom" }), true)
  assert.equal(isGeminiModel({ providerID: "openai", id: "gpt-6.3-astra" }), false)
  assert.equal(isGeminiModel(null), false)
})

test("guardGeminiContextMessages appends a user turn only when Gemini messages end on assistant", () => {
  const gemEvent = {
    model: { providerID: "google-ai-plan", id: "gemini-helium" },
    messages: [
      { role: "user", content: [{ type: "text", text: "Review diff" }] },
      { role: "assistant", content: [{ type: "text", text: "Done checking." }] },
    ],
  }
  assert.equal(guardGeminiContextMessages(gemEvent), true)
  assert.equal(gemEvent.messages.length, 3)
  assert.equal(gemEvent.messages[2].role, "user")

  // Idempotent if already ending in user
  assert.equal(guardGeminiContextMessages(gemEvent), false)
  assert.equal(gemEvent.messages.length, 3)

  // Non-Gemini untouched
  const openaiEvent = {
    model: { providerID: "openai", id: "gpt-6.3-astra" },
    messages: [{ role: "assistant", content: [{ type: "text", text: "hi" }] }],
  }
  assert.equal(guardGeminiContextMessages(openaiEvent), false)
  assert.equal(openaiEvent.messages.length, 1)
})

test("guardGeminiHttpRequest fixes trailing model turns on GenerateContent and Interactions payloads", async () => {
  const origGcReq = new Request("https://example.invalid/v1beta/models/gemini:streamGenerateContent", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "999" },
    body: JSON.stringify({
      contents: [
        { role: "user", parts: [{ text: "Hi" }] },
        { role: "model", parts: [{ text: "Checking..." }] },
      ],
    }),
  })
  const gcEvent = { model: { providerID: "google-ai-plan", id: "gemini-helium" }, request: origGcReq }
  assert.equal(await guardGeminiHttpRequest(gcEvent), true)
  assert.notEqual(gcEvent.request, origGcReq)
  assert.equal(gcEvent.request.headers.has("content-length"), false)
  const gcBody = await gcEvent.request.json()
  assert.equal(gcBody.contents.at(-1).role, "user")

  // Interactions API ending in model_output / function_call / thought / model
  for (const lastStep of [
    { type: "model_output", content: [{ type: "text", text: "step" }] },
    { type: "function_call", id: "c1", name: "read", arguments: {} },
    { type: "thought", summary: [{ type: "text", text: "thinking" }] },
    { role: "model", content: [{ type: "text", text: "step" }] },
  ]) {
    const req = new Request("https://example.invalid/v1beta/interactions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: [{ type: "user_input", content: [{ type: "text", text: "go" }] }, lastStep] }),
    })
    const ev = { model: { providerID: "google-ai-plan", id: "gemini-helium" }, request: req }
    assert.equal(await guardGeminiHttpRequest(ev), true)
    const parsed = await ev.request.json()
    const appended = parsed.input.at(-1)
    assert.ok(appended.type === "user_input" || appended.role === "user")
  }

  // Valid function_result ending or non-Gemini request is left untouched
  const validReq = new Request("https://example.invalid/v1beta/interactions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: [{ type: "function_result", call_id: "c1", name: "read", result: "ok" }] }),
  })
  const validEv = { model: { providerID: "google-ai-plan", id: "gemini-helium" }, request: validReq }
  assert.equal(await guardGeminiHttpRequest(validEv), false)
  assert.equal(validEv.request, validReq)

  const badJsonReq = new Request("https://example.invalid/v1beta/interactions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{not-json",
  })
  const badEv = { model: { providerID: "google-ai-plan", id: "gemini-helium" }, request: badJsonReq }
  assert.equal(await guardGeminiHttpRequest(badEv), false)
  assert.equal(badEv.request, badJsonReq)
})
