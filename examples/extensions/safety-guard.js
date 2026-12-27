// Blocks dangerous shell commands before they run, even with auto-run on,
// and keeps a log of every command in ~/.diy-agent/commands.log
// Install: copy this file to ~/.diy-agent/extensions/

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DANGEROUS = [
  { pattern: /\brm\s+-[a-z]*r[a-z]*\s+(\/|~\/?|\$HOME\/?)(\s|$)/i, reason: "deletes your whole disk or home folder" },
  { pattern: /\bgit\s+push\b.*(--force|-f)\b/i, reason: "force-pushes over other people's work" },
  { pattern: /\bgit\s+reset\s+--hard\b/i, reason: "throws away uncommitted changes" },
  { pattern: /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z)?sh\b/i, reason: "runs a script straight from the internet" },
  { pattern: /\bsudo\b/i, reason: "needs administrator rights" },
  { pattern: /\bmkfs\b|\bdd\s+if=/i, reason: "can wipe a disk" },
];

const LOG = path.join(os.homedir(), ".diy-agent", "commands.log");

export default function (api) {
  api.on("beforeToolCall", ({ name, args }) => {
    if (name !== "bash") return;
    const command = String(args.command ?? "");
    const hit = DANGEROUS.find((d) => d.pattern.test(command));
    if (hit) return { block: `"${command}" ${hit.reason}` };
  });

  api.on("afterToolCall", ({ name, args, ok, cwd }) => {
    if (name !== "bash") return;
    const line = `${new Date().toISOString()}  ${ok ? "ok  " : "FAIL"}  ${cwd}  $ ${args.command}\n`;
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, line);
  });
}
