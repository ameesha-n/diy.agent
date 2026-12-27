// Adds AI providers that speak the OpenAI "chat completions" API:
//   openai/<model>   OpenAI           needs OPENAI_API_KEY
//   ollama/<model>   Ollama (local)   needs Ollama running: https://ollama.com
// Point OPENAI_BASE_URL at LM Studio, Groq, OpenRouter etc. to use them as "openai".
//
// Install: copy this file to ~/.diy-agent/extensions/
// Use:     /model openai/gpt-5-mini     or    /model ollama/qwen3

export default function (api) {
  api.registerProvider(
    openAICompatible({
      name: "openai",
      label: "OpenAI",
      baseURL: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
      apiKey: () => process.env.OPENAI_API_KEY,
      models: ["gpt-5-mini"],
    }),
  );
  api.registerProvider(
    openAICompatible({
      name: "ollama",
      label: "Ollama",
      baseURL: process.env.OLLAMA_BASE_URL || "http://localhost:11434/v1",
      apiKey: () => "ollama",
      models: ["qwen3"],
    }),
  );
}

/** A provider for any server that implements POST /chat/completions with streaming. */
export function openAICompatible({ name, label, baseURL, apiKey, models }) {
  return {
    name,
    label,
    models,
    async *stream({ model, system, messages, tools, signal, toolChoice }) {
      const key = apiKey();
      if (!key) {
        throw Object.assign(new Error(`No API key for ${label}`), {
          friendly: {
            kind: "invalid_key",
            title: `No ${label} API key is set.`,
            hint: `Set the ${name.toUpperCase()}_API_KEY environment variable, then restart diy.agent.`,
            retryable: false,
            detail: "missing key",
          },
        });
      }

      const body = {
        model,
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: "system", content: system }, ...toOpenAIMessages(messages)],
        ...(tools.length
          ? {
              tools: tools.map((t) => ({
                type: "function",
                function: { name: t.name, description: t.description, parameters: t.parameters },
              })),
              tool_choice: toolChoice === "none" ? "none" : "auto",
            }
          : {}),
      };

      const res = await fetch(`${baseURL.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => "");
        let message = text;
        try {
          message = JSON.parse(text).error?.message ?? text;
        } catch {}
        throw Object.assign(new Error(JSON.stringify({ error: { message: message || res.statusText } })), { status: res.status });
      }

      // Tool calls arrive in pieces: collect them by index, emit when the stream ends.
      const calls = new Map();
      let finishReason;
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const data = line.trim();
          if (!data.startsWith("data:")) continue;
          const payload = data.slice(5).trim();
          if (payload === "[DONE]") continue;
          let event;
          try {
            event = JSON.parse(payload);
          } catch {
            continue;
          }
          if (event.usage?.prompt_tokens) yield { type: "usage", inputTokens: event.usage.prompt_tokens };
          const choice = event.choices?.[0];
          if (!choice) continue;
          if (choice.delta?.content) yield { type: "text", text: choice.delta.content };
          for (const tc of choice.delta?.tool_calls ?? []) {
            const entry = calls.get(tc.index) ?? { id: "", name: "", args: "" };
            if (tc.id) entry.id = tc.id;
            if (tc.function?.name) entry.name += tc.function.name;
            if (tc.function?.arguments) entry.args += tc.function.arguments;
            calls.set(tc.index, entry);
          }
          if (choice.finish_reason) finishReason = choice.finish_reason;
        }
      }

      for (const [index, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
        let args = {};
        try {
          args = c.args ? JSON.parse(c.args) : {};
        } catch {
          args = { _raw: c.args };
        }
        yield { type: "tool_call", id: c.id || `call_${index}`, name: c.name, args };
      }
      yield { type: "done", finishReason };
    },
  };
}

/** diy.agent's neutral messages -> OpenAI chat messages. */
function toOpenAIMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === "user") {
      for (const part of m.content) {
        if (part.type === "text") out.push({ role: "user", content: part.text });
        else out.push({ role: "tool", tool_call_id: part.callId, content: part.output });
      }
    } else {
      const text = m.content.filter((p) => p.type === "text").map((p) => p.text).join("");
      const toolCalls = m.content
        .filter((p) => p.type === "tool_call")
        .map((p) => ({ id: p.id, type: "function", function: { name: p.name, arguments: JSON.stringify(p.args) } }));
      out.push({ role: "assistant", content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
    }
  }
  return out;
}
