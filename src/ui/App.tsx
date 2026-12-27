import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput, usePaste, useWindowSize } from "ink";
import stringWidth from "string-width";
import { stripVTControlCharacters } from "node:util";
import os from "node:os";
import { Agent, type AgentEvent, type Approval } from "../agent.js";
import { CONFIG_PATH, DEFAULT_MODEL, saveConfig, type Config } from "../config.js";
import { EXTENSIONS_DIR, type Registry } from "../extensions.js";
import { checkGeminiKey } from "../providers/gemini.js";
import { brand, renderBanner, renderMarkdown } from "../format.js";
import type { FriendlyError } from "../errors.js";
import { VERSION } from "../version.js";

// ---------- Types ----------

type Item =
  | { id: number; kind: "banner" }
  | { id: number; kind: "user"; text: string }
  | { id: number; kind: "assistant"; text: string }
  | { id: number; kind: "tool"; name: string; args: Record<string, unknown>; ok: boolean; output: string }
  | { id: number; kind: "info" | "warn" | "success"; text: string }
  | { id: number; kind: "error"; title: string; hint: string };

type NewItem = Item extends infer T ? (T extends Item ? Omit<T, "id"> : never) : never;

interface PendingApproval {
  name: string;
  args: Record<string, unknown>;
  resolve: (a: Approval) => void;
}

interface Status {
  text: string;
  warn?: boolean;
}

const COMMANDS = [
  { name: "/help", desc: "Show commands and tips" },
  { name: "/clear", desc: "Start a fresh conversation" },
  { name: "/compact", desc: "Summarise the conversation to free up space" },
  { name: "/model", desc: "Show or switch model: /model <name>" },
  { name: "/auto", desc: "Toggle running commands without asking" },
  { name: "/key", desc: "Set a new Gemini API key" },
  { name: "/extensions", desc: "List extensions, their tools, commands and providers" },
  { name: "/exit", desc: "Quit diy.agent" },
];

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ACCENT = "#a78bfa";

// ---------- Small helpers ----------

const shortPath = (p: string) => (p.startsWith(os.homedir()) ? "~" + p.slice(os.homedir().length) : p);

const toolLabel: Record<string, string> = { read_file: "Read", write_file: "Write", edit_file: "Edit", bash: "Bash" };

function toolArgSummary(name: string, args: Record<string, unknown>): string {
  if (name === "bash") return String(args.command ?? "");
  if (typeof args.path === "string") return args.path;
  // Extension tools: show their arguments briefly, e.g. url=https://example.com
  const text = Object.entries(args)
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" ");
  return text.length > 100 ? text.slice(0, 100) + "…" : text;
}

function toolPreview(name: string, ok: boolean, output: string): string {
  if (name === "read_file" && ok) return `Read ${output.split("\n").length} lines`;
  const lines = output.trim().split("\n");
  const shown = lines.slice(0, 4).map((l) => (l.length > 160 ? l.slice(0, 160) + "…" : l));
  const more = lines.length > 4 ? `\n… +${lines.length - 4} more lines` : "";
  return shown.join("\n") + more;
}

function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);
}

function Spinner({ color = ACCENT }: { color?: string }) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setFrame((f) => (f + 1) % SPINNER.length), 80);
    return () => clearInterval(t);
  }, []);
  return <Text color={color}>{SPINNER[frame]}</Text>;
}

// ---------- Measuring history height (to pin the input box to the bottom) ----------

/** How many terminal rows some text takes when wrapped to `width` columns. */
function wrappedRows(text: string, width: number): number {
  const w = Math.max(10, width);
  return text
    .split("\n")
    .reduce((n, line) => n + Math.max(1, Math.ceil(stringWidth(stripVTControlCharacters(line)) / w)), 0);
}

/** Rows an item takes on screen. Mirrors the layout in ItemView (margins, padding, prefixes). */
function estimateLines(item: Item, columns: number, cwd: string, model: string): number {
  const inner = columns - 2; // paddingX={1}
  switch (item.kind) {
    case "banner":
      // paddingTop + 9 logo rows + tagline + 4 getting-started rows + tip + ready line, with margins
      return 1 + 9 + 2 + 5 + 2 + 1 + wrappedRows(`✓ Ready in ${shortPath(cwd)}  ·  ${model}`, inner);
    case "user":
      return 1 + wrappedRows(`› ${item.text}`, inner);
    case "assistant":
      return 1 + wrappedRows(renderMarkdown(item.text), inner - 2);
    case "tool":
      return (
        1 +
        wrappedRows(`● ${toolLabel[item.name] ?? item.name} ${toolArgSummary(item.name, item.args)}`, inner) +
        wrappedRows(toolPreview(item.name, item.ok, item.output), inner - 5)
      );
    case "info":
      return 1 + wrappedRows(item.text, inner);
    case "success":
    case "warn":
      return 1 + wrappedRows(`✓ ${item.text}`, inner);
    case "error":
      return 1 + wrappedRows(`✗ ${item.title}`, inner) + (item.hint ? wrappedRows(`  ${item.hint}`, inner) : 0);
  }
}

// ---------- Static history items ----------

function Banner({ cwd, model }: { cwd: string; model: string }) {
  return (
    <Box flexDirection="column" paddingX={1} paddingTop={1}>
      <Text>{renderBanner()}</Text>
      <Box marginTop={1}>
        <Text>
          {brand.accent(" your DIY terminal coding agent")}
          <Text color="gray">{`   v${VERSION}`}</Text>
        </Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        <Text bold>Getting started with diy.agent</Text>
        <Text color="gray">1. Ask questions, edit files, or run commands in plain English</Text>
        <Text color="gray">2. It works in the folder you started it from</Text>
        <Text color="gray">3. It asks before running commands (turn that off with /auto)</Text>
      </Box>
      <Box marginTop={1}>
        <Text color="gray">{`💡 For automation, use 'diy.agent --print "your task"'`}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color="green">{`✓ Ready in ${shortPath(cwd)}`}</Text>
        <Text color="gray">{`  ·  ${model}`}</Text>
      </Box>
    </Box>
  );
}

function ItemView({ item, cwd, model }: { item: Item; cwd: string; model: string }) {
  switch (item.kind) {
    case "banner":
      return <Banner cwd={cwd} model={model} />;
    case "user":
      return (
        <Box marginTop={1} paddingX={1}>
          <Text color={ACCENT} bold>
            {"› "}
          </Text>
          <Text bold>{item.text}</Text>
        </Box>
      );
    case "assistant":
      return (
        <Box marginTop={1} paddingX={1}>
          <Text color="#5eead4">{"◆ "}</Text>
          <Box flexShrink={1}>
            <Text>{renderMarkdown(item.text)}</Text>
          </Box>
        </Box>
      );
    case "tool":
      return (
        <Box marginTop={1} paddingX={1} flexDirection="column">
          <Text>
            <Text color={item.ok ? "green" : "red"}>● </Text>
            <Text bold>{toolLabel[item.name] ?? item.name}</Text>
            <Text color="gray">{` ${toolArgSummary(item.name, item.args)}`}</Text>
          </Text>
          <Box paddingLeft={2}>
            <Text color="gray">{"⎿  "}</Text>
            <Text color={item.ok ? "gray" : "red"}>{toolPreview(item.name, item.ok, item.output)}</Text>
          </Box>
        </Box>
      );
    case "info":
      return (
        <Box marginTop={1} paddingX={1}>
          <Text color="gray">{item.text}</Text>
        </Box>
      );
    case "success":
      return (
        <Box marginTop={1} paddingX={1}>
          <Text color="green">{`✓ ${item.text}`}</Text>
        </Box>
      );
    case "warn":
      return (
        <Box marginTop={1} paddingX={1}>
          <Text color="yellow">{`⚠ ${item.text}`}</Text>
        </Box>
      );
    case "error":
      return (
        <Box marginTop={1} paddingX={1} flexDirection="column">
          <Text color="red" bold>{`✗ ${item.title}`}</Text>
          {item.hint ? <Text color="gray">{`  ${item.hint}`}</Text> : null}
        </Box>
      );
  }
}

// ---------- The app ----------

export interface AppProps {
  config: Config;
  registry: Registry;
  cwd: string;
  autoApprove: boolean;
  initialPrompt?: string;
}

export function App({ config, registry, cwd, autoApprove, initialPrompt }: AppProps) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();

  const agentRef = useRef<Agent>(
    new Agent({ registry, model: config.model, fallbackModel: config.fallbackModel, cwd, autoApprove }),
  );
  const agent = agentRef.current;

  const nextId = useRef(1);
  const [items, setItems] = useState<Item[]>(() => {
    const start: Item[] = [{ id: 0, kind: "banner" }];
    if (registry.loaded.length) {
      start.push({ id: nextId.current++, kind: "info", text: `Extensions loaded: ${registry.loaded.map((e) => e.name).join(", ")}  (see /extensions)` });
    }
    for (const problem of registry.problems) start.push({ id: nextId.current++, kind: "warn", text: `Extension problem: ${problem}` });
    return start;
  });
  const allCommands = [
    ...COMMANDS,
    ...[...registry.commands.values()].map((c) => ({ name: `/${c.name}`, desc: c.description })),
  ];
  const push = useCallback((item: NewItem) => {
    setItems((prev) => [...prev, { ...item, id: nextId.current++ } as Item]);
  }, []);

  const [mode, setMode] = useState<"chat" | "key">(config.apiKey || config.model.includes("/") ? "chat" : "key");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  const [streamText, setStreamText] = useState("");
  const streamRef = useRef("");
  const [activeTool, setActiveTool] = useState<{ name: string; args: Record<string, unknown> } | null>(null);
  const [approval, setApproval] = useState<PendingApproval | null>(null);
  const [model, setModel] = useState(config.model);
  const [auto, setAuto] = useState(autoApprove);
  const [tokens, setTokens] = useState(0);
  const [hint, setHint] = useState<string | null>(null);

  const [input, setInput] = useState("");
  const [cursor, setCursor] = useState(0);
  const historyRef = useRef<string[]>([]);
  const historyIdx = useRef(-1);
  const abortRef = useRef<AbortController | null>(null);
  const lastCtrlC = useRef(0);

  // ----- streaming text -----

  const flushStream = useCallback(() => {
    const text = streamRef.current.trim();
    streamRef.current = "";
    setStreamText("");
    if (text) push({ kind: "assistant", text });
  }, [push]);

  const showError = useCallback(
    (err: FriendlyError) => {
      push({ kind: "error", title: err.title, hint: err.hint });
      if (err.kind === "invalid_key" && config.keySource === "env") {
        push({ kind: "info", text: "Your key comes from the GEMINI_API_KEY environment variable (for example in ~/.zshrc). Update it there, or use /key to save a different one." });
      }
    },
    [push, config.keySource],
  );

  const onEvent = useCallback(
    (e: AgentEvent) => {
      switch (e.type) {
        case "thinking":
          setStatus({ text: "Thinking" });
          break;
        case "text":
          streamRef.current += e.delta;
          setStreamText(streamRef.current);
          setStatus({ text: "Writing" });
          break;
        case "retry":
          // A failed attempt may have streamed part of a reply; drop it, the retry starts over.
          streamRef.current = "";
          setStreamText("");
          setStatus({ text: `${e.reason} Retrying in ${e.waitSec}s (attempt ${e.attempt + 1} of ${e.maxAttempts})`, warn: true });
          break;
        case "model_switch":
          push({ kind: "warn", text: `${e.reason} Switched from ${e.from} to ${e.to} for this session. Change it any time with /model.` });
          setModel(e.to);
          break;
        case "tool_start":
          flushStream();
          setActiveTool({ name: e.name, args: e.args });
          setStatus({ text: `Running ${toolLabel[e.name] ?? e.name}` });
          break;
        case "tool_end":
          setActiveTool(null);
          push({ kind: "tool", name: e.name, args: e.args, ok: e.ok, output: e.output });
          break;
        case "usage":
          setTokens(e.promptTokens);
          break;
        case "compacting":
          setStatus({ text: "Compacting the conversation" });
          break;
        case "warn":
          push({ kind: "warn", text: e.text });
          break;
        case "compacted":
          setTokens(0);
          push({ kind: "info", text: "Conversation compacted into a summary to free up space." });
          break;
      }
    },
    [flushStream, push],
  );

  const approve = useCallback(
    (call: { name: string; args: Record<string, unknown> }) =>
      new Promise<Approval>((resolve) => {
        setApproval({
          ...call,
          resolve: (a) => {
            setApproval(null);
            if (a === "always") {
              setAuto(true);
              push({ kind: "info", text: "Auto-run is on for this session. Type /auto to turn it off." });
            }
            resolve(a);
          },
        });
      }),
    [push],
  );

  // ----- running a task -----

  const runTask = useCallback(
    async (task: string) => {
      setBusy(true);
      const controller = new AbortController();
      abortRef.current = controller;
      const result = await agent.run(task, { onEvent, approve }, controller.signal);
      flushStream();
      setActiveTool(null);
      setApproval(null);
      setStatus(null);
      setBusy(false);
      abortRef.current = null;
      if (result.status === "aborted") push({ kind: "warn", text: "Interrupted. Tell me what to do instead, or ask me to continue." });
      if (result.status === "max_turns") push({ kind: "warn", text: "Stopped after 100 steps to be safe. Say 'continue' to keep going." });
      if (result.status === "error") showError(result.error);
    },
    [agent, onEvent, approve, flushStream, push, showError],
  );

  const interrupt = useCallback(() => {
    if (approval) approval.resolve("no");
    abortRef.current?.abort();
    setStatus({ text: "Stopping", warn: true });
  }, [approval]);

  // ----- API key setup -----

  const submitKey = useCallback(
    async (key: string) => {
      setBusy(true);
      setStatus({ text: "Checking your key" });
      const problem = await checkGeminiKey(key, agent.model.includes("/") ? DEFAULT_MODEL : agent.model);
      setBusy(false);
      setStatus(null);
      if (problem && (problem.kind === "invalid_key" || problem.kind === "permission")) {
        push({ kind: "error", title: problem.title, hint: "Paste a different key, or create one at https://aistudio.google.com/apikey" });
        return;
      }
      saveConfig({ apiKey: key });
      config.apiKey = key;
      config.keySource = "file";
      setMode("chat");
      push({ kind: "success", text: `Key saved to ${shortPath(CONFIG_PATH)}. You're all set!` });
      if (problem) push({ kind: "warn", text: `${problem.title} ${problem.hint}` });
    },
    [agent, config, push],
  );

  // ----- slash commands -----

  const runCommand = useCallback(
    async (line: string) => {
      const [cmd, ...rest] = line.trim().split(/\s+/);
      const arg = rest.join(" ");
      switch (cmd) {
        case "/help":
          push({
            kind: "info",
            text: [
              "Commands:",
              ...allCommands.map((c) => `  ${c.name.padEnd(12)} ${c.desc}`),
              "",
              "Keys: Enter send · ↑↓ history · Esc or Ctrl+C interrupt · Ctrl+C twice to quit · Tab complete a command",
              `Working folder: ${shortPath(cwd)}`,
            ].join("\n"),
          });
          break;
        case "/clear":
          agent.reset();
          setTokens(0);
          push({ kind: "success", text: "Started a fresh conversation." });
          break;
        case "/compact": {
          if (agent.context.length === 0) {
            push({ kind: "info", text: "Nothing to compact yet." });
            break;
          }
          setBusy(true);
          const controller = new AbortController();
          abortRef.current = controller;
          const result = await agent.compact({ onEvent }, controller.signal);
          setBusy(false);
          setStatus(null);
          abortRef.current = null;
          if (result.status === "error") showError(result.error);
          break;
        }
        case "/model":
          if (!arg) {
            const others = [...registry.providers.values()].filter((p) => p.name !== "gemini");
            push({
              kind: "info",
              text: [
                `Current model: ${agent.model}`,
                "Switch with /model <name>, for example /model gemini-3.5-flash-lite",
                ...(others.length
                  ? ["", "Models from extensions use provider/model:", ...others.map((p) => `  ${p.name}/${p.models?.[0] ?? "<model>"}   (${p.label ?? p.name}, from ${p.source})`)]
                  : []),
              ].join("\n"),
            });
          } else {
            agent.model = arg;
            setModel(arg);
            saveConfig({ model: arg });
            push({ kind: "success", text: `Switched to ${arg} (saved as your default).` });
          }
          break;
        case "/auto":
          agent.autoApprove = !agent.autoApprove;
          setAuto(agent.autoApprove);
          push({
            kind: agent.autoApprove ? "warn" : "success",
            text: agent.autoApprove ? "Auto-run ON: commands will run without asking." : "Auto-run OFF: I'll ask before running commands.",
          });
          break;
        case "/key":
          setMode("key");
          push({ kind: "info", text: "Paste your new Gemini API key and press Enter (Esc to cancel)." });
          break;
        case "/extensions": {
          const ext = (source?: string) => source !== "built-in";
          const tools = [...registry.tools.values()].filter((t) => ext(t.source));
          const commands = [...registry.commands.values()];
          const providers = [...registry.providers.values()].filter((p) => ext(p.source));
          push({
            kind: "info",
            text: [
              registry.loaded.length
                ? `Extensions: ${registry.loaded.map((e) => e.name).join(", ")}`
                : `No extensions loaded. Put .js files in ${shortPath(EXTENSIONS_DIR)} to add some.`,
              ...(tools.length ? ["", "Tools:", ...tools.map((t) => `  ${t.name.padEnd(16)} ${t.source}`)] : []),
              ...(commands.length ? ["", "Commands:", ...commands.map((c) => `  /${c.name.padEnd(15)} ${c.source}`)] : []),
              ...(providers.length ? ["", "Providers:", ...providers.map((p) => `  ${p.name.padEnd(16)} ${p.source}`)] : []),
              ...(registry.beforeToolCall.length + registry.afterToolCall.length
                ? ["", "Hooks:", ...registry.beforeToolCall.map((h) => `  beforeToolCall   ${h.source}`), ...registry.afterToolCall.map((h) => `  afterToolCall    ${h.source}`)]
                : []),
              ...(registry.problems.length ? ["", "Problems:", ...registry.problems.map((p) => `  ${p}`)] : []),
            ].join("\n"),
          });
          break;
        }
        case "/exit":
        case "/quit":
          exit();
          break;
        default: {
          const custom = registry.commands.get((cmd ?? "").slice(1));
          if (!custom) {
            push({ kind: "warn", text: `Unknown command ${cmd}. Type /help to see commands.` });
            break;
          }
          try {
            await custom.run(arg, {
              cwd,
              model: agent.model,
              print: (text) => push({ kind: "info", text: String(text) }),
              send: (prompt) => {
                push({ kind: "user", text: String(prompt) });
                void runTask(String(prompt));
              },
            });
          } catch (err) {
            push({ kind: "error", title: `/${custom.name} failed (${custom.source} extension).`, hint: (err as Error).message });
          }
        }
      }
    },
    [agent, allCommands, cwd, exit, onEvent, push, registry, runTask, showError],
  );

  // ----- submitting the input line -----

  const submit = useCallback((value: string = input) => {
    const text = value.trim();
    setInput("");
    setCursor(0);
    historyIdx.current = -1;
    if (!text) return;

    if (mode === "key") {
      void submitKey(text);
      return;
    }
    historyRef.current = [text, ...historyRef.current.filter((h) => h !== text)].slice(0, 100);
    if (text.startsWith("/")) {
      void runCommand(text);
      return;
    }
    push({ kind: "user", text });
    void runTask(text);
  }, [input, mode, push, runCommand, runTask, submitKey]);

  // Run a task passed on the command line: diy.agent "fix the bug"
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !initialPrompt || mode !== "chat") return;
    started.current = true;
    push({ kind: "user", text: initialPrompt });
    void runTask(initialPrompt);
  }, [initialPrompt, mode, push, runTask]);

  // ----- keyboard -----

  const insert = useCallback(
    (text: string) => {
      setInput((prev) => prev.slice(0, cursor) + text + prev.slice(cursor));
      setCursor((c) => c + text.length);
    },
    [cursor],
  );

  useInput((ch, key) => {
    if (key.ctrl && ch === "c") {
      if (busy || approval) return interrupt();
      if (input) {
        setInput("");
        setCursor(0);
        return;
      }
      const now = Date.now();
      if (now - lastCtrlC.current < 2000) return exit();
      lastCtrlC.current = now;
      setHint("Press Ctrl+C again to exit");
      setTimeout(() => setHint(null), 2000);
      return;
    }

    if (approval) {
      const c = ch.toLowerCase();
      if (c === "y" || key.return) approval.resolve("yes");
      else if (c === "a") approval.resolve("always");
      else if (c === "n" || key.escape) approval.resolve("no");
      return;
    }

    if (busy) {
      if (key.escape) interrupt();
      return;
    }

    if (key.return) return submit();
    if (key.escape) {
      if (mode === "key" && config.apiKey) {
        setMode("chat");
        push({ kind: "info", text: "Kept your current key." });
      }
      setInput("");
      setCursor(0);
      return;
    }
    if (key.tab) {
      const matches = allCommands.filter((c) => c.name.startsWith(input));
      if (input.startsWith("/") && matches.length === 1) {
        setInput(matches[0]!.name + " ");
        setCursor(matches[0]!.name.length + 1);
      }
      return;
    }
    if (key.upArrow || key.downArrow) {
      if (mode === "key") return;
      const hist = historyRef.current;
      const next = key.upArrow ? Math.min(historyIdx.current + 1, hist.length - 1) : historyIdx.current - 1;
      historyIdx.current = Math.max(-1, next);
      const value = historyIdx.current >= 0 ? hist[historyIdx.current]! : "";
      setInput(value);
      setCursor(value.length);
      return;
    }
    if (key.leftArrow) return setCursor((c) => Math.max(0, c - 1));
    if (key.rightArrow) return setCursor((c) => Math.min(input.length, c + 1));
    if (key.home || (key.ctrl && ch === "a")) return setCursor(0);
    if (key.end || (key.ctrl && ch === "e")) return setCursor(input.length);
    if (key.ctrl && ch === "u") {
      setInput(input.slice(cursor));
      setCursor(0);
      return;
    }
    if (key.ctrl && ch === "w") {
      const before = input.slice(0, cursor).replace(/\S+\s*$/, "");
      setInput(before + input.slice(cursor));
      setCursor(before.length);
      return;
    }
    if (key.backspace || key.delete) {
      if (cursor === 0) return;
      setInput(input.slice(0, cursor - 1) + input.slice(cursor));
      setCursor(cursor - 1);
      return;
    }
    if (ch && !key.ctrl && !key.meta) {
      // Text and Enter can arrive in one chunk (fast typing, some pastes): type the text, then send.
      const endsWithEnter = ch.length > 1 && /[\r\n]$/.test(ch);
      const text = (endsWithEnter ? ch.replace(/[\r\n]+$/, "") : ch).replace(/\r\n?/g, "\n");
      if (endsWithEnter) return submit(input.slice(0, cursor) + text + input.slice(cursor));
      insert(text);
    }
  });

  usePaste((text) => {
    if (busy || approval) return;
    insert(text.replace(/\r\n?/g, "\n"));
  });

  // ----- keep the input box pinned to the bottom of the window -----
  // Measure how many lines the history above takes; fill the rest of the screen with space.
  const historyLines = useMemo(() => {
    let total = 0;
    for (const item of items) {
      total += estimateLines(item, columns, cwd, config.model);
      if (total >= rows) break; // already a full screen: no filler needed
    }
    return total;
  }, [items, columns, rows, cwd, config.model]);
  const fillerHeight = Math.max(0, rows - 1 - historyLines);

  // ----- render -----

  const placeholder =
    mode === "key"
      ? "Paste your Gemini API key (from https://aistudio.google.com/apikey)"
      : busy
        ? "Working… press Esc to interrupt"
        : "Try 'what does this project do?' or type / for commands";

  const shown = mode === "key" ? "•".repeat(input.length) : input;
  const suggestions =
    mode === "chat" && !busy && input.startsWith("/") && !input.includes(" ")
      ? allCommands.filter((c) => c.name.startsWith(input))
      : [];
  const boxWidth = Math.max(40, Math.min(columns, 120));

  return (
    <>
      <Static items={items}>{(item) => <ItemView key={item.id} item={item} cwd={cwd} model={config.model} />}</Static>

      <Box flexDirection="column" minHeight={fillerHeight} justifyContent="flex-end">

      {mode === "key" && !busy ? (
        <Box marginTop={1} paddingX={1} flexDirection="column">
          <Text bold>Let's connect diy.agent to Gemini.</Text>
          <Text color="gray">1. Open https://aistudio.google.com/apikey and click "Create API key"</Text>
          <Text color="gray">2. Copy the key, paste it below, and press Enter</Text>
          <Text color="gray">{`It's saved only on this computer, in ${shortPath(CONFIG_PATH)}`}</Text>
        </Box>
      ) : null}

      {streamText ? (
        <Box marginTop={1} paddingX={1}>
          <Text color="#5eead4">{"◆ "}</Text>
          <Box flexShrink={1}>
            <Text>{renderMarkdown(streamText)}</Text>
          </Box>
        </Box>
      ) : null}

      {activeTool && !approval ? (
        <Box marginTop={1} paddingX={1}>
          <Spinner color="yellow" />
          <Text bold>{` ${toolLabel[activeTool.name] ?? activeTool.name}`}</Text>
          <Text color="gray">{` ${toolArgSummary(activeTool.name, activeTool.args)}`}</Text>
        </Box>
      ) : null}

      {approval ? (
        <Box marginTop={1} borderStyle="round" borderColor="yellow" flexDirection="column" paddingX={1} width={boxWidth}>
          <Text bold color="yellow">
            {approval.name === "bash" ? "Allow this command?" : "Allow changing a file outside this folder?"}
          </Text>
          <Text color="cyan">{toolArgSummary(approval.name, approval.args)}</Text>
          <Text color="gray">y = yes · a = yes, and don't ask again this session · n = no</Text>
        </Box>
      ) : null}

      {busy && status && !approval ? (
        <Box marginTop={1} paddingX={1}>
          <Spinner color={status.warn ? "yellow" : ACCENT} />
          <Text color={status.warn ? "yellow" : ACCENT}>{` ${status.text}…`}</Text>
          <Text color="gray"> (esc to interrupt)</Text>
        </Box>
      ) : null}

      <Box marginTop={1} borderStyle="round" borderColor={busy ? "gray" : mode === "key" ? "yellow" : "#6366f1"} paddingX={1} width={boxWidth}>
        <Text color={ACCENT} bold>
          {"› "}
        </Text>
        {input ? (
          <Text>
            {shown.slice(0, cursor)}
            <Text inverse>{shown[cursor] ?? " "}</Text>
            {shown.slice(cursor + 1)}
          </Text>
        ) : (
          <Text color="gray">
            {busy ? placeholder : <Text inverse>{placeholder[0]}</Text>}
            {busy ? "" : placeholder.slice(1)}
          </Text>
        )}
      </Box>

      {suggestions.length > 0 ? (
        <Box flexDirection="column" paddingX={2}>
          {suggestions.map((c) => (
            <Text key={c.name}>
              <Text color="cyan">{c.name.padEnd(10)}</Text>
              <Text color="gray">{c.desc}</Text>
            </Text>
          ))}
        </Box>
      ) : null}

      <Box paddingX={1} width={boxWidth}>
        <Text wrap="truncate-end">
          <Text color={hint ? "yellow" : "#9d6bd8"}>{hint ?? "Type / for commands • ↑↓ for history • Esc/Ctrl+C to interrupt"}</Text>
          <Text color="gray">{`  ·  ${model}${tokens ? ` · ${formatTokens(tokens)} tokens` : ""}`}</Text>
          {auto ? <Text color="yellow">{"  ·  auto-run ON"}</Text> : null}
        </Text>
      </Box>
      </Box>
    </>
  );
}
