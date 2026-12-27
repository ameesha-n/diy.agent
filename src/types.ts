// Shared types: the neutral conversation format, tools, providers and the extension API.
import type { FriendlyError } from "./errors.js";

// ---------- Conversation (provider-neutral) ----------

export type UserPart =
  | { type: "text"; text: string }
  | { type: "tool_result"; callId: string; name: string; output: string; isError?: boolean };

export type AssistantPart =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> };

export type Message =
  | { role: "user"; content: UserPart[] }
  | {
      role: "assistant";
      content: AssistantPart[];
      /** The provider's own copy of this reply (e.g. Gemini's parts with thought signatures). */
      providerData?: { provider: string; model: string; raw: unknown };
    };

// ---------- Tools ----------

export interface ToolContext {
  cwd: string;
  signal: AbortSignal;
}

export interface ToolResult {
  ok: boolean;
  output: string;
}

export interface ToolSpec {
  /** Letters, digits, _ . - ; must start with a letter or _. */
  name: string;
  /** Tells the model when to use the tool. */
  description: string;
  /** JSON Schema for the arguments, e.g. { type: "object", properties: {...}, required: [...] }. */
  parameters: Record<string, unknown>;
  /** Ask the user before running? true, false, or decide per call. Default false. */
  needsApproval?: boolean | ((args: Record<string, unknown>, cwd: string) => boolean);
  /** Run the tool. Return text (treated as success) or { ok, output }. Throwing counts as a failure. */
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult | string> | ToolResult | string;
  /** Set by diy.agent: which extension added it. */
  source?: string;
}

// ---------- Providers ----------

export type ProviderEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "usage"; inputTokens: number }
  | { type: "done"; raw?: unknown; finishReason?: string };

export interface StreamRequest {
  /** Model name without the provider prefix. */
  model: string;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  signal: AbortSignal;
  /** "none" = the model must answer in text (used for summaries). */
  toolChoice?: "auto" | "none";
}

export interface Provider {
  /** Used as the model prefix: /model <name>/<model>. */
  name: string;
  /** Shown to the user in messages, e.g. "OpenAI". */
  label?: string;
  /** Example model names, shown by /model. */
  models?: string[];
  /** Stream one model reply as events. Throw on errors (set err.status for HTTP errors). */
  stream(req: StreamRequest): AsyncIterable<ProviderEvent>;
  /** Optional: turn this provider's errors into friendly messages. */
  classifyError?(err: unknown): FriendlyError | undefined;
  source?: string;
}

// ---------- Commands and hooks ----------

export interface CommandContext {
  cwd: string;
  model: string;
  /** Show a message in the chat. */
  print(text: string): void;
  /** Send a prompt to the agent as if the user typed it. */
  send(prompt: string): void;
}

export interface CommandSpec {
  /** Without the slash: "standup" makes /standup. */
  name: string;
  description: string;
  run(args: string, ctx: CommandContext): void | Promise<void>;
  source?: string;
}

export type BeforeToolCall = (call: {
  name: string;
  args: Record<string, unknown>;
  cwd: string;
}) => void | { block: string } | Promise<void | { block: string }>;

export type AfterToolCall = (call: {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  output: string;
  cwd: string;
}) => void | Promise<void>;

// ---------- The API an extension receives ----------

export interface ExtensionAPI {
  version: string;
  cwd: string;
  registerTool(tool: ToolSpec): void;
  registerCommand(command: CommandSpec): void;
  registerProvider(provider: Provider): void;
  on(event: "beforeToolCall", handler: BeforeToolCall): void;
  on(event: "afterToolCall", handler: AfterToolCall): void;
}
