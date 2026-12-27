// Gemini adapter: translates the neutral conversation to Gemini's format and back.
import { FunctionCallingConfigMode, GoogleGenAI, type Content, type Part } from "@google/genai";
import { classifyError, type FriendlyError } from "../errors.js";
import type { Message, Provider, ProviderEvent, StreamRequest } from "../types.js";

/** IDs we make up when Gemini doesn't send one. Never sent back to Gemini. */
const LOCAL_ID = "diy_";
const newId = () => LOCAL_ID + Math.random().toString(36).slice(2, 10);

function toGeminiContents(messages: Message[]): Content[] {
  return messages.map((m): Content => {
    if (m.role === "user") {
      return {
        role: "user",
        parts: m.content.map(
          (p): Part =>
            p.type === "text"
              ? { text: p.text }
              : {
                  functionResponse: {
                    id: p.callId.startsWith(LOCAL_ID) ? undefined : p.callId,
                    name: p.name,
                    response: { output: p.output },
                  },
                },
        ),
      };
    }
    // Replies that came from Gemini are sent back exactly as received (keeps thought signatures).
    if (m.providerData?.provider === "gemini" && Array.isArray(m.providerData.raw) && m.providerData.raw.length) {
      return { role: "model", parts: m.providerData.raw as Part[] };
    }
    // Replies from another provider are rebuilt from the neutral format.
    return {
      role: "model",
      parts: m.content.map(
        (p): Part =>
          p.type === "text"
            ? { text: p.text }
            : { functionCall: { id: p.id.startsWith(LOCAL_ID) ? undefined : p.id, name: p.name, args: p.args } },
      ),
    };
  });
}

export function createGeminiProvider(getApiKey: () => string | undefined): Provider {
  return {
    name: "gemini",
    label: "Gemini",
    models: ["gemini-3.5-flash", "gemini-3.5-flash-lite"],
    classifyError: (err) => classifyError(err, "Gemini"),

    async *stream(req: StreamRequest): AsyncIterable<ProviderEvent> {
      const apiKey = getApiKey();
      if (!apiKey) {
        const friendly: FriendlyError = {
          kind: "invalid_key",
          title: "No Gemini API key is set.",
          hint: "Run /key to add one. Get a key at https://aistudio.google.com/apikey",
          retryable: false,
          detail: "missing key",
        };
        throw Object.assign(new Error(friendly.title), { friendly });
      }
      const ai = new GoogleGenAI({ apiKey });
      const stream = await ai.models.generateContentStream({
        model: req.model,
        contents: toGeminiContents(req.messages),
        config: {
          systemInstruction: req.system,
          tools: req.tools.length
            ? [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }]
            : undefined,
          toolConfig: req.toolChoice === "none" && req.tools.length ? { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } } : undefined,
          abortSignal: req.signal,
        },
      });

      const raw: Part[] = [];
      let finishReason: string | undefined;
      for await (const chunk of stream) {
        const candidate = chunk.candidates?.[0];
        for (const part of candidate?.content?.parts ?? []) {
          raw.push(part); // keep every part exactly as sent
          if (part.text && !part.thought) yield { type: "text", text: part.text };
          if (part.functionCall) {
            yield {
              type: "tool_call",
              id: part.functionCall.id ?? newId(),
              name: part.functionCall.name ?? "unknown",
              args: (part.functionCall.args ?? {}) as Record<string, unknown>,
            };
          }
        }
        if (candidate?.finishReason) finishReason = String(candidate.finishReason);
        if (chunk.usageMetadata?.promptTokenCount) yield { type: "usage", inputTokens: chunk.usageMetadata.promptTokenCount };
      }
      yield { type: "done", raw, finishReason };
    },
  };
}

/** Check that a Gemini key works (and the model exists) before saving it. */
export async function checkGeminiKey(apiKey: string, model: string): Promise<FriendlyError | null> {
  try {
    await new GoogleGenAI({ apiKey }).models.get({ model });
    return null;
  } catch (err) {
    return classifyError(err, "Gemini");
  }
}
