import os from "node:os";
import { classifyError, type FriendlyError } from "./errors.js";
import type { Registry } from "./extensions.js";
import { truncate } from "./tools.js";
import type { AssistantPart, Message, Provider, ToolResult, UserPart } from "./types.js";

export type AgentEvent =
  | { type: "thinking" }
  | { type: "text"; delta: string }
  | { type: "tool_start"; name: string; args: Record<string, unknown> }
  | { type: "tool_end"; name: string; args: Record<string, unknown>; ok: boolean; output: string }
  | { type: "retry"; attempt: number; maxAttempts: number; waitSec: number; reason: string }
  | { type: "model_switch"; from: string; to: string; reason: string }
  | { type: "usage"; promptTokens: number }
  | { type: "warn"; text: string }
  | { type: "compacting" }
  | { type: "compacted" };

export type Approval = "yes" | "no" | "always";

export interface RunHooks {
  onEvent(event: AgentEvent): void;
  approve(call: { name: string; args: Record<string, unknown> }): Promise<Approval>;
}

export type RunResult =
  | { status: "done" }
  | { status: "aborted" }
  | { status: "max_turns" }
  | { status: "error"; error: FriendlyError };

export interface AgentOptions {
  registry: Registry;
  /** "gemini-3.5-flash", or "<provider>/<model>" for a provider added by an extension. */
  model: string;
  fallbackModel?: string;
  cwd: string;
  autoApprove: boolean;
}

const MAX_TURNS = 100; // safety stop for one task
const MAX_ATTEMPTS = 5; // tries per model call when the provider is busy or unreachable
const COMPACT_AT_TOKENS = 400_000; // summarise the conversation after a task once it gets this big

const COMPACT_PROMPT = `Summarise our conversation so far so that you can continue the work without the full history.
Include: the user's goals and preferences, what has been done (files created or changed, commands run, results),
important facts about the project (structure, tech stack, how to build/test), and anything still unfinished.
Be specific and keep file paths exact. Write it as notes to yourself.`;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

export class Agent {
  readonly registry: Registry;
  context: Message[] = [];
  model: string;
  fallbackModel?: string;
  cwd: string;
  autoApprove: boolean;
  promptTokens = 0;

  constructor(opts: AgentOptions) {
    this.registry = opts.registry;
    this.model = opts.model;
    this.fallbackModel = opts.fallbackModel;
    this.cwd = opts.cwd;
    this.autoApprove = opts.autoApprove;
  }

  /** Forget the conversation. */
  reset(): void {
    this.context = [];
    this.promptTokens = 0;
  }

  /** "openai/gpt-5" -> the openai provider + "gpt-5". No prefix -> Gemini. */
  resolveModel(model = this.model): { provider: Provider; modelName: string } {
    const slash = model.indexOf("/");
    if (slash > 0) {
      const name = model.slice(0, slash);
      const provider = this.registry.providers.get(name);
      if (!provider) {
        const friendly: FriendlyError = {
          kind: "model_not_found",
          title: `There's no provider called "${name}".`,
          hint: `Install an extension that adds it (see /extensions), or switch with /model gemini-3.5-flash.`,
          retryable: false,
          detail: model,
        };
        throw Object.assign(new Error(friendly.title), { friendly });
      }
      return { provider, modelName: model.slice(slash + 1) };
    }
    return { provider: this.registry.providers.get("gemini")!, modelName: model };
  }

  private classify(err: unknown, provider?: Provider): FriendlyError {
    return provider?.classifyError?.(err) ?? classifyError(err, provider?.label ?? provider?.name ?? "Gemini");
  }

  private systemPrompt(): string {
    const shell = process.env.SHELL || (process.platform === "win32" ? "cmd.exe" : "/bin/sh");
    const extraTools = [...this.registry.tools.values()].filter((t) => t.source !== "built-in");
    return `You are diy.agent, a coding agent running in the user's terminal.
Working directory: ${this.cwd}
OS: ${os.platform()} ${os.release()} | Shell: ${shell} | Today: ${new Date().toDateString()}

How to work:
- Explore before changing anything: use bash (ls, find, grep, git status) and read_file to understand the project.
- Always read a file before editing it. Make focused edits with edit_file; use write_file for new files or full rewrites.
- After making changes, verify them when it makes sense: run the build, the tests, or the program.
- Commands are non-interactive with a 2-minute timeout. Never start servers or watchers that don't exit; pass flags like -y to avoid prompts.
- Stay inside the working directory unless the user asks otherwise. Never run destructive commands (rm -rf, git reset --hard, git push --force) unless the user explicitly asked for them.
- If a tool fails, read the error and adapt. If the user declines or a tool call is blocked, don't retry it; ask what they'd like instead.
- If a request is ambiguous, ask one short clarifying question instead of guessing.${
      extraTools.length ? `\n- Extra tools are available from extensions: ${extraTools.map((t) => t.name).join(", ")}. Use them when they fit.` : ""
    }

How to reply:
- Be concise and plain. Use light Markdown: short bullets, \`inline code\`, fenced code blocks for code.
- When you finish a task, say in a few lines what you changed (file names) and how you checked it.`;
  }

  /** Add user content, merging into the previous message if it is also from the user. */
  private pushUser(parts: UserPart[]): void {
    const last = this.context.at(-1);
    if (last?.role === "user") last.content = [...last.content, ...parts];
    else this.context.push({ role: "user", content: parts });
  }

  /** The agent loop: ask the model, run the tools it asks for, repeat until it stops asking. */
  async run(task: string, hooks: RunHooks, signal: AbortSignal): Promise<RunResult> {
    this.pushUser([{ type: "text", text: task }]);
    try {
      for (let turn = 0; turn < MAX_TURNS; turn++) {
        const reply = await this.callModel(hooks, signal);
        this.context.push(reply);

        const calls = reply.content.filter((p): p is Extract<AssistantPart, { type: "tool_call" }> => p.type === "tool_call");
        if (calls.length === 0) {
          if (this.promptTokens > COMPACT_AT_TOKENS) await this.compact(hooks, signal);
          return { status: "done" };
        }

        const results: UserPart[] = [];
        for (const call of calls) results.push(await this.executeCall(call, hooks, signal));
        this.pushUser(results);
        if (signal.aborted) return { status: "aborted" };
      }
      return { status: "max_turns" };
    } catch (err) {
      if (signal.aborted) return { status: "aborted" };
      return { status: "error", error: this.classify(err, this.safeProvider()) };
    }
  }

  private safeProvider(): Provider | undefined {
    try {
      return this.resolveModel().provider;
    } catch {
      return undefined;
    }
  }

  private async executeCall(
    call: Extract<AssistantPart, { type: "tool_call" }>,
    hooks: RunHooks,
    signal: AbortSignal,
  ): Promise<UserPart> {
    const { name, args } = call;
    const result = (output: string, ok: boolean): UserPart => ({ type: "tool_result", callId: call.id, name, output, isError: !ok });

    // Every call the model made must get an answer, even if we stop early.
    if (signal.aborted) return result("Skipped: the user interrupted.", false);

    hooks.onEvent({ type: "tool_start", name, args });
    const finish = (ok: boolean, output: string, shown = output) => {
      hooks.onEvent({ type: "tool_end", name, args, ok, output: shown });
      return result(output, ok);
    };

    const tool = this.registry.tools.get(name);
    if (!tool) return finish(false, `Error: there is no tool called "${name}".`);

    // Extensions can block a call before it runs (e.g. a safety guard).
    for (const hook of this.registry.beforeToolCall) {
      try {
        const verdict = await hook.fn({ name, args, cwd: this.cwd });
        if (verdict && typeof verdict === "object" && "block" in verdict) {
          const reason = String(verdict.block || "blocked");
          return finish(false, `Blocked by the ${hook.source} extension: ${reason}. Don't retry this; ask the user what to do.`, `Blocked by ${hook.source}: ${reason}`);
        }
      } catch (err) {
        hooks.onEvent({ type: "warn", text: `The ${hook.source} extension failed in beforeToolCall: ${(err as Error).message}` });
      }
    }

    const needs = typeof tool.needsApproval === "function" ? tool.needsApproval(args, this.cwd) : Boolean(tool.needsApproval);
    if (!this.autoApprove && needs) {
      const answer = await hooks.approve({ name, args });
      if (answer === "always") this.autoApprove = true;
      if (answer === "no") return finish(false, "The user declined this action. Don't retry it; ask them what they'd like to do instead.", "Declined by you");
    }
    if (signal.aborted) return finish(false, "Skipped: the user interrupted.", "Interrupted");

    let outcome: ToolResult;
    try {
      const value = await tool.execute(args, { cwd: this.cwd, signal });
      outcome = typeof value === "string" ? { ok: true, output: value } : { ok: Boolean(value?.ok), output: String(value?.output ?? "") };
    } catch (err) {
      outcome = { ok: false, output: `Error: ${(err as Error).message}` };
    }
    outcome.output = truncate(outcome.output || "(no output)");

    for (const hook of this.registry.afterToolCall) {
      try {
        await hook.fn({ name, args, ok: outcome.ok, output: outcome.output, cwd: this.cwd });
      } catch (err) {
        hooks.onEvent({ type: "warn", text: `The ${hook.source} extension failed in afterToolCall: ${(err as Error).message}` });
      }
    }
    return finish(outcome.ok, outcome.output);
  }

  /** Stream one reply from the current provider, collecting it into the neutral format. */
  private async streamOnce(
    hooks: Pick<RunHooks, "onEvent">,
    signal: AbortSignal,
    opts: { toolChoice?: "auto" | "none"; extraUser?: string; silent?: boolean } = {},
  ): Promise<Extract<Message, { role: "assistant" }>> {
    const { provider, modelName } = this.resolveModel();
    const silent = opts.silent ?? Boolean(opts.extraUser);
    const messages: Message[] = opts.extraUser
      ? [...this.context, { role: "user", content: [{ type: "text", text: opts.extraUser }] }]
      : this.context;
    const content: AssistantPart[] = [];
    let raw: unknown;
    let finishReason: string | undefined;

    for await (const ev of provider.stream({
      model: modelName,
      system: this.systemPrompt(),
      messages,
      tools: [...this.registry.tools.values()],
      signal,
      toolChoice: opts.toolChoice ?? "auto",
    })) {
      if (ev.type === "text") {
        const last = content.at(-1);
        if (last?.type === "text") last.text += ev.text;
        else content.push({ type: "text", text: ev.text });
        if (!silent) hooks.onEvent({ type: "text", delta: ev.text });
      } else if (ev.type === "tool_call") {
        content.push({ type: "tool_call", id: ev.id, name: ev.name, args: ev.args ?? {} });
      } else if (ev.type === "usage") {
        this.promptTokens = ev.inputTokens;
      } else if (ev.type === "done") {
        raw = ev.raw;
        finishReason = ev.finishReason;
      }
    }
    hooks.onEvent({ type: "usage", promptTokens: this.promptTokens });

    if (content.length === 0) {
      const note = `(The model sent back an empty reply${finishReason ? `, reason: ${finishReason}` : ""}. Try rephrasing.)`;
      if (!silent) hooks.onEvent({ type: "text", delta: note });
      return { role: "assistant", content: [{ type: "text", text: note }] };
    }
    return {
      role: "assistant",
      content,
      providerData: raw !== undefined ? { provider: provider.name, model: modelName, raw } : undefined,
    };
  }

  /** One model call, with retries, backoff and a fallback model. */
  private async callModel(hooks: RunHooks, signal: AbortSignal): Promise<Extract<Message, { role: "assistant" }>> {
    let attempt = 0;
    let switched = false;
    while (true) {
      attempt++;
      try {
        hooks.onEvent({ type: "thinking" });
        return await this.streamOnce(hooks, signal);
      } catch (err) {
        if (signal.aborted) throw err;
        const provider = this.safeProvider();
        const friendly = this.classify(err, provider);

        // Out of daily quota, or the model doesn't exist: retrying won't help,
        // but the fallback model has its own quota, so switch to it once.
        if ((friendly.kind === "quota_exhausted" || friendly.kind === "model_not_found") && this.canFallBack(switched)) {
          hooks.onEvent({ type: "model_switch", from: this.model, to: this.fallbackModel!, reason: friendly.title });
          this.model = this.fallbackModel!;
          switched = true;
          attempt = 0;
          continue;
        }
        if (!friendly.retryable) throw Object.assign(new Error(friendly.title), { friendly });

        // Wait as long as the server asked (if under a minute), else back off: 2s, 4s, 8s, 16s.
        const asked = friendly.retryAfterSec && friendly.retryAfterSec <= 60 ? friendly.retryAfterSec : undefined;
        if (attempt < MAX_ATTEMPTS) {
          const waitSec = asked ?? Math.min(30, 2 ** attempt) + Math.random();
          hooks.onEvent({ type: "retry", attempt, maxAttempts: MAX_ATTEMPTS, waitSec: Math.round(waitSec), reason: friendly.title });
          await sleep(waitSec * 1000, signal);
          continue;
        }

        if ((friendly.kind === "server_busy" || friendly.kind === "server_error") && this.canFallBack(switched)) {
          hooks.onEvent({ type: "model_switch", from: this.model, to: this.fallbackModel!, reason: friendly.title });
          this.model = this.fallbackModel!;
          switched = true;
          attempt = 0;
          continue;
        }
        throw Object.assign(new Error(friendly.title), { friendly });
      }
    }
  }

  /** The fallback is a Gemini model, so only use it while on Gemini. */
  private canFallBack(alreadySwitched: boolean): boolean {
    return (
      !alreadySwitched &&
      Boolean(this.fallbackModel) &&
      this.fallbackModel !== this.model &&
      !this.model.includes("/")
    );
  }

  /** Replace the history with a summary, to free up the context window. */
  async compact(hooks: Pick<RunHooks, "onEvent">, signal: AbortSignal): Promise<RunResult> {
    if (this.context.length === 0) return { status: "done" };
    hooks.onEvent({ type: "compacting" });
    try {
      // If the last message is from the user (e.g. tool results), the summary request merges into it.
      const last = this.context.at(-1);
      let reply: Extract<Message, { role: "assistant" }>;
      if (last?.role === "user") {
        const saved = last.content;
        last.content = [...saved, { type: "text", text: COMPACT_PROMPT }];
        try {
          reply = await this.streamOnce(hooks, signal, { toolChoice: "none", silent: true });
        } finally {
          last.content = saved;
        }
      } else {
        reply = await this.streamOnce(hooks, signal, { toolChoice: "none", extraUser: COMPACT_PROMPT });
      }
      const summary = reply.content
        .filter((p): p is Extract<AssistantPart, { type: "text" }> => p.type === "text")
        .map((p) => p.text)
        .join("")
        .trim();
      if (!summary) throw new Error("The model returned an empty summary.");
      this.context = [
        { role: "user", content: [{ type: "text", text: `Summary of our earlier conversation (compacted to save space):\n\n${summary}` }] },
        { role: "assistant", content: [{ type: "text", text: "Got it. I have the context and will continue from here." }] },
      ];
      this.promptTokens = 0;
      hooks.onEvent({ type: "compacted" });
      return { status: "done" };
    } catch (err) {
      if (signal.aborted) return { status: "aborted" };
      return { status: "error", error: this.classify(err, this.safeProvider()) };
    }
  }
}
