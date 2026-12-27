<h1 align="center">diy.agent</h1>

<p align="center">
  <b>A terminal coding agent you can read in an afternoon.</b><br>
  Ask questions about your code, edit files and run commands in plain English, powered by Google Gemini.
</p>

<p align="center">
  <img src="docs/screenshot.png" alt="diy.agent running in a terminal: it lists files, reads package.json and server.js, then explains the project in three bullets" width="760">
</p>

---

## Why diy.agent?

Most coding agents are huge codebases that are hard to learn from. diy.agent is the opposite: the whole agent is a few hundred lines of TypeScript built around one idea, the **agent loop**. It's a real tool you can use every day, and a codebase you can actually read to understand how tools like Claude Code, Codex and Pi work under the hood.

- **Chat with your codebase.** Ask "what does this project do?", "why is the login test failing?" or "add a /health route" and watch it work.
- **Four simple tools.** `read_file`, `write_file`, `edit_file` and `bash`. That's enough for real coding work, because `bash` covers search, git, tests and package installs.
- **Safe by default.** It asks before running any command or changing files outside the current folder.
- **Doesn't fall over.** It retries when Gemini is busy, switches to a backup model when one is overloaded or out of quota, and explains every problem in plain words.
- **Nice to use.** Streaming replies, command history, slash commands, and an input box pinned to the bottom of the window.

## Install

You need [Node.js 22 or newer](https://nodejs.org).

```bash
npm install -g diy.agent
```

Then get a free Gemini API key at **[aistudio.google.com/apikey](https://aistudio.google.com/apikey)**.

## Quick start

```bash
cd your-project
diy.agent
```

The first time, diy.agent asks for your API key, checks that it works, and saves it on your computer (`~/.diy-agent/config.json`, readable only by you). After that, just type what you want:

```
› What does this project do?
› Add input validation to the POST /todos route
› Run the tests and fix whatever fails
```

### More ways to run it

```bash
diy.agent "add a README for this project"      # start a session with a task
diy.agent --print "explain src/index.ts"        # one answer, no UI (good for scripts)
diy.agent --model gemini-3.5-flash-lite         # choose a model
diy.agent --yolo                                # run commands without asking (careful!)
```

You can also provide the key with the `GEMINI_API_KEY` environment variable instead of saving it.

## Commands and keys

| Command | What it does |
| --- | --- |
| `/help` | Show commands and keys |
| `/clear` | Start a fresh conversation |
| `/compact` | Summarise the conversation to free up space |
| `/model <name>` | Switch Gemini model (saved as your default) |
| `/auto` | Toggle running commands without asking |
| `/key` | Set a new API key |
| `/exit` | Quit |

| Key | Action |
| --- | --- |
| `Enter` | Send |
| `↑` `↓` | Previous / next message |
| `Tab` | Complete a slash command |
| `Esc` or `Ctrl+C` | Interrupt the agent |
| `Ctrl+C` twice | Quit |

When diy.agent wants to run a command, answer **`y`** (yes), **`a`** (yes, and stop asking this session) or **`n`** (no).

## How it works

diy.agent is an LLM in a loop with tools:

```
           ┌──────────────────────────────────────────────┐
           ▼                                              │
  you ─▶ Gemini ──▶ asks for a tool? ── yes ──▶ diy.agent runs it on
           │                                    your machine, sends
           no                                   the result back ───┘
           ▼
     final answer
```

1. Your message, the conversation so far and the list of tools go to Gemini.
2. Gemini replies with text, or asks to call tools such as `read_file("server.js")`. The model can't run anything itself; it only asks.
3. diy.agent runs the tools on your machine and sends the results back.
4. Repeat until Gemini answers without asking for a tool.

Every round resends the whole conversation, because the model remembers nothing between calls. When a conversation gets very long, diy.agent asks Gemini to summarise it and carries on from the summary.

### Project layout

```
src/
├── cli.ts        Entry point: checks the Node version, then loads main
├── main.tsx      Parses flags; starts the UI or --print mode
├── agent.ts      The agent loop: streaming, retries, fallback model, compaction
├── tools.ts      Tool definitions (what Gemini sees) and implementations (what runs)
├── errors.ts     Turns API errors into plain-English messages
├── config.ts     Loads and saves ~/.diy-agent/config.json
├── format.ts     Gradient logo and light Markdown for the terminal
├── print.ts      Non-interactive --print mode
└── ui/App.tsx    The terminal UI, built with Ink (React for the terminal)
```

Start reading at `agent.ts` → `run()`. That one function is the whole idea.

## Good to know

- **Free-tier limits.** Free Gemini keys allow only a small number of requests per day for each model (for example, 20). One task can take several requests, so you'll hit the limit quickly. diy.agent switches to a backup model when that happens. For everyday use, turn on billing in Google AI Studio.
- **It runs real commands** with your permissions. Keep approvals on, and use it in folders that are committed to git so you can undo changes with `git checkout .`.
- **Gemini only, for now.** Other providers are on the roadmap.

## Develop

```bash
git clone https://github.com/ameesha-n/diy.agent.git
cd diy.agent
npm install
npm run build
npm link            # the diy.agent command now runs your local copy
```

`npm run dev` rebuilds on every change.

## Roadmap

- [ ] Show diffs for file edits
- [ ] More providers (OpenAI, Anthropic, local models)
- [ ] Project memory (a notes file the agent reads on start)
- [ ] Stream command output live while it runs

## License

[MIT](LICENSE)
