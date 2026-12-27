# Writing extensions

An extension is a single JavaScript file that adds things to diy.agent:

- **Tools** the AI can call, like `web_fetch` or `query_database`
- **Slash commands**, like `/standup` or `/deploy`
- **Hooks** that run before or after every tool call, to block or log things
- **Providers**: whole new AIs, like OpenAI or a local model in Ollama

## Install an extension

Put the `.js` file in `~/.diy-agent/extensions/`. diy.agent loads every file there when it starts. Type `/extensions` to see what loaded.

```bash
mkdir -p ~/.diy-agent/extensions
cp examples/extensions/web-fetch.js ~/.diy-agent/extensions/
```

To try a file once without installing it: `diy.agent --extension ./my-extension.js`. To start without any extensions: `diy.agent --no-extensions`.

> Extensions are normal code that runs on your computer with your permissions. Only install ones you've read or trust.

## The shape of an extension

Export a default function. diy.agent calls it once at start-up with an `api` object:

```js
export default function (api) {
  // api.registerTool({...})
  // api.registerCommand({...})
  // api.registerProvider({...})
  // api.on("beforeToolCall", fn)  /  api.on("afterToolCall", fn)
}
```

The function can be `async`. `api.cwd` is the folder diy.agent was started in, and `api.version` is diy.agent's version.

## Tools

```js
api.registerTool({
  name: "word_count",
  description: "Count the words in a text file.",   // tells the AI when to use it
  parameters: {                                     // JSON Schema for the arguments
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
  needsApproval: false,                             // true, false, or (args, cwd) => boolean
  async execute({ path }, { cwd, signal }) {
    const text = await (await import("node:fs/promises")).readFile(path, "utf8");
    return `${text.split(/\s+/).filter(Boolean).length} words`;
  },
});
```

`execute` returns text (a success) or `{ ok, output }`. If it throws, the AI is told it failed and can try something else. Long outputs are trimmed automatically. `signal` is aborted when the user presses Esc.

## Slash commands

```js
api.registerCommand({
  name: "review",                       // becomes /review
  description: "Review my uncommitted changes",
  run(args, ctx) {
    ctx.print("Reviewing…");            // show a message
    ctx.send("Run git diff and review the changes for bugs. " + args);  // ask the AI
  },
});
```

`ctx` also has `cwd` and `model`. Built-in commands (`/help`, `/clear`, `/model`…) can't be replaced.

## Hooks

```js
// Runs before every tool call. Return { block: "reason" } to stop it.
api.on("beforeToolCall", ({ name, args, cwd }) => {
  if (name === "bash" && /\bsudo\b/.test(args.command)) return { block: "no sudo, please" };
});

// Runs after every tool call, with the result.
api.on("afterToolCall", ({ name, args, ok, output, cwd }) => {
  // e.g. log it, notify, collect stats…
});
```

Blocking works even when auto-run is on, so hooks are a good place for safety rules.

## Providers

A provider connects diy.agent to another AI. Once registered, pick it with `/model <provider>/<model>`, for example `/model ollama/qwen3`.

```js
api.registerProvider({
  name: "myai",                 // used as the prefix: /model myai/some-model
  label: "My AI",               // shown in messages
  models: ["some-model"],       // examples shown by /model
  async *stream({ model, system, messages, tools, signal, toolChoice }) {
    // 1. Convert `messages` to your API's format and call it.
    // 2. Yield events as the reply streams in:
    yield { type: "text", text: "Hello" };
    yield { type: "tool_call", id: "call_1", name: "read_file", args: { path: "README.md" } };
    yield { type: "usage", inputTokens: 1234 };
    yield { type: "done" };
  },
});
```

`messages` uses diy.agent's neutral format:

```js
{ role: "user", content: [
    { type: "text", text: "..." },
    { type: "tool_result", callId: "call_1", name: "read_file", output: "...", isError: false },
] }
{ role: "assistant", content: [
    { type: "text", text: "..." },
    { type: "tool_call", id: "call_1", name: "read_file", args: { path: "README.md" } },
] }
```

For HTTP errors, throw an error with a `status` property (`401`, `429`, `503`…). diy.agent then shows a friendly message and retries when that makes sense.

[`openai-compatible.js`](../examples/extensions/openai-compatible.js) is a complete provider to copy from. It works with OpenAI, Ollama, LM Studio, Groq and OpenRouter.

## Examples

| File | What it adds |
| --- | --- |
| [`web-fetch.js`](../examples/extensions/web-fetch.js) | A `web_fetch` tool for reading web pages |
| [`safety-guard.js`](../examples/extensions/safety-guard.js) | Blocks dangerous commands (sudo, `rm -rf /`, force-push…) and logs every command |
| [`standup.js`](../examples/extensions/standup.js) | A `/standup` command that summarises your recent git work |
| [`openai-compatible.js`](../examples/extensions/openai-compatible.js) | `openai/…` and `ollama/…` providers |
