import os from "node:os";
import { FunctionCallingConfigMode, GoogleGenAI, type Content, type FunctionCall, type Part } from "@google/genai";
import { classifyError, type FriendlyError } from "./errors.js";
import { needsApproval, runTool, toolDeclarations } from "./tools.js";

export type AgentEvent =
  | { type: "thinking" }
  | { type: "text"; delta: string }
  | { type: "tool_start"; name: string; args: Record<string, unknown> }
  | { type: "tool_end"; name: string; args: Record<string, unknown>; ok: boolean; output: string }
  | { type: "retry"; attempt: number; maxAttempts: number; waitSec: number; reason: string }
  | { type: "model_switch"; from: string; to: string; reason: string }
  | { type: "usage"; promptTokens: number }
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
  apiKey: string;
  model: string;
  fallbackModel?: string;
  cwd: string;
  autoApprove: boolean;
}

const MAX_TURNS = 100; // safety stop for one task
const MAX_ATTEMPTS = 5; // tries per model call when Gemini is busy or unreachable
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
  private ai: GoogleGenAI;
  context: Content[] = [];
  model: string;
  fallbackModel?: string;
  cwd: string;
  autoApprove: boolean;
  promptTokens = 0;

  constructor(opts: AgentOptions) {
    this.ai = new GoogleGenAI({ apiKey: opts.apiKey });
    this.model = opts.model;
    this.fallbackModel = opts.fallbackModel;
    this.cwd = opts.cwd;
    this.autoApprove = opts.autoApprove;
  }

  setApiKey(apiKey: string): void {
    this.ai = new GoogleGenAI({ apiKey });
  }

  /** Forget the conversation. */
  reset(): void {
    this.context = [];
    this.promptTokens = 0;
  }

  private systemPrompt(): string {
    const shell = process.env.SHELL || (process.platform === "win32" ? "cmd.exe" : "/bin/sh");
    return `You are diy.agent, a coding agent running in the user's terminal.
Working directory: ${this.cwd}
OS: ${os.platform()} ${os.release()} | Shell: ${shell} | Today: ${new Date().toDateString()}

How to work:
- Explore before changing anything: use bash (ls, find, grep, git status) and read_file to understand the project.
- Always read a file before editing it. Make focused edits with edit_file; use write_file for new files or full rewrites.
- After making changes, verify them when it makes sense: run the build, the tests, or the program.
- Commands are non-interactive with a 2-minute timeout. Never start servers or watchers that don't exit; pass flags like -y to avoid prompts.
- Stay inside the working directory unless the user asks otherwise. Never run destructive commands (rm -rf, git reset --hard, git push --force) unless the user explicitly asked for them.
- If a tool fails, read the error and adapt. If the user declines an action, don't retry it; ask what they'd like instead.
- If a request is ambiguous, ask one short clarifying question instead of guessing.

How to reply:
- Be concise and plain. Use light Markdown: short bullets, \`inline code\`, fenced code blocks for code.
- When you finish a task, say in a few lines what you changed (file names) and how you checked it.`;
  }

  /** Add user content, merging into the previous message if it is also from the user. */
  private pushUser(parts: Part[]): void {
    const last = this.context.at(-1);
    if (last?.role === "user") last.parts = [...(last.parts ?? []), ...parts];
    else this.context.push({ role: "user", parts });
  }

  /** The agent loop: ask the model, run the tools it asks for, repeat until it stops asking. */
  async run(task: string, hooks: RunHooks, signal: AbortSignal): Promise<RunResult> {
    this.pushUser([{ text: task }]);
    try {
      for (let turn = 0; turn < MAX_TURNS; turn++) {
        const parts = await this.callModel(hooks, signal);
        this.context.push({ role: "model", parts });

        const calls = parts.filter((p) => p.functionCall).map((p) => p.functionCall as FunctionCall);
        if (calls.length === 0) {
          if (this.promptTokens > COMPACT_AT_TOKENS) await this.compact(hooks, signal);
          return { status: "done" };
        }

        const results: Part[] = [];
        for (const call of calls) results.push(await this.executeCall(call, hooks, signal));
        this.pushUser(results);
        if (signal.aborted) return { status: "aborted" };
      }
      return { status: "max_turns" };
    } catch (err) {
      if (signal.aborted) return { status: "aborted" };
      return { status: "error", error: classifyError(err) };
    }
  }

  private async executeCall(call: FunctionCall, hooks: RunHooks, signal: AbortSignal): Promise<Part> {
    const name = call.name ?? "unknown";
    const args = (call.args ?? {}) as Record<string, unknown>;
    const respond = (output: string): Part => ({ functionResponse: { id: call.id, name, response: { output } } });

    // Every call the model made must get an answer, even if we stop early.
    if (signal.aborted) return respond("Skipped: the user interrupted.");

    hooks.onEvent({ type: "tool_start", name, args });
    if (!this.autoApprove && needsApproval(name, args, this.cwd)) {
      const answer = await hooks.approve({ name, args });
      if (answer === "always") this.autoApprove = true;
      if (answer === "no") {
        hooks.onEvent({ type: "tool_end", name, args, ok: false, output: "Declined by you" });
        return respond("The user declined this action. Don't retry it; ask them what they'd like to do instead.");
      }
    }
    if (signal.aborted) {
      hooks.onEvent({ type: "tool_end", name, args, ok: false, output: "Interrupted" });
      return respond("Skipped: the user interrupted.");
    }

    const result = await runTool(name, args, { cwd: this.cwd, signal });
    hooks.onEvent({ type: "tool_end", name, args, ok: result.ok, output: result.output });
    return respond(result.output);
  }

  /** One streamed model call, with retries, backoff and a fallback model. */
  private async callModel(hooks: RunHooks, signal: AbortSignal): Promise<Part[]> {
    let attempt = 0;
    let switched = false;
    while (true) {
      attempt++;
      try {
        hooks.onEvent({ type: "thinking" });
        const stream = await this.ai.models.generateContentStream({
          model: this.model,
          contents: this.context,
          config: {
            systemInstruction: this.systemPrompt(),
            tools: [{ functionDeclarations: toolDeclarations }],
            abortSignal: signal,
          },
        });

        const parts: Part[] = [];
        let finishReason: string | undefined;
        for await (const chunk of stream) {
          const candidate = chunk.candidates?.[0];
          for (const part of candidate?.content?.parts ?? []) {
            // Keep every part exactly as sent: Gemini needs its thought signatures back.
            parts.push(part);
            if (part.text && !part.thought) hooks.onEvent({ type: "text", delta: part.text });
          }
          if (candidate?.finishReason) finishReason = String(candidate.finishReason);
          if (chunk.usageMetadata?.promptTokenCount) this.promptTokens = chunk.usageMetadata.promptTokenCount;
        }
        hooks.onEvent({ type: "usage", promptTokens: this.promptTokens });

        if (parts.length === 0) {
          const note = `(Gemini sent back an empty reply${finishReason ? `, reason: ${finishReason}` : ""}. Try rephrasing.)`;
          hooks.onEvent({ type: "text", delta: note });
          return [{ text: note }];
        }
        return parts;
      } catch (err) {
        if (signal.aborted) throw err;
        const friendly = classifyError(err);

        // Out of daily quota, or the model doesn't exist for this key: retrying won't help,
        // but the fallback model has its own quota, so switch to it once.
        if ((friendly.kind === "quota_exhausted" || friendly.kind === "model_not_found") && this.canFallBack(switched)) {
          hooks.onEvent({ type: "model_switch", from: this.model, to: this.fallbackModel!, reason: friendly.title });
          this.model = this.fallbackModel!;
          switched = true;
          attempt = 0;
          continue;
        }
        if (!friendly.retryable) throw err;

        // Wait as long as the server asked (if it said, and it's under a minute), else back off: 2s, 4s, 8s, 16s.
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
        throw err;
      }
    }
  }

  private canFallBack(alreadySwitched: boolean): boolean {
    return !alreadySwitched && Boolean(this.fallbackModel) && this.fallbackModel !== this.model;
  }

  /** Replace the history with a summary, to free up the context window. */
  async compact(hooks: Pick<RunHooks, "onEvent">, signal: AbortSignal): Promise<RunResult> {
    if (this.context.length === 0) return { status: "done" };
    hooks.onEvent({ type: "compacting" });
    try {
      const contents: Content[] = this.context.map((c) => ({ ...c, parts: [...(c.parts ?? [])] }));
      const last = contents.at(-1);
      if (last?.role === "user") last.parts = [...(last.parts ?? []), { text: COMPACT_PROMPT }];
      else contents.push({ role: "user", parts: [{ text: COMPACT_PROMPT }] });

      const res = await this.ai.models.generateContent({
        model: this.model,
        contents,
        config: {
          systemInstruction: this.systemPrompt(),
          tools: [{ functionDeclarations: toolDeclarations }],
          toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } },
          abortSignal: signal,
        },
      });
      const summary = res.text?.trim();
      if (!summary) throw new Error("Gemini returned an empty summary.");
      this.context = [
        { role: "user", parts: [{ text: `Summary of our earlier conversation (compacted to save space):\n\n${summary}` }] },
        { role: "model", parts: [{ text: "Got it. I have the context and will continue from here." }] },
      ];
      this.promptTokens = 0;
      hooks.onEvent({ type: "compacted" });
      return { status: "done" };
    } catch (err) {
      if (signal.aborted) return { status: "aborted" };
      return { status: "error", error: classifyError(err) };
    }
  }

  /** Check that a key works (and the model exists) before saving it. */
  static async checkKey(apiKey: string, model: string): Promise<FriendlyError | null> {
    try {
      await new GoogleGenAI({ apiKey }).models.get({ model });
      return null;
    } catch (err) {
      return classifyError(err);
    }
  }
}
