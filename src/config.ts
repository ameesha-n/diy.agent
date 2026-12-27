import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CONFIG_DIR = path.join(os.homedir(), ".diy-agent");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");

export const DEFAULT_MODEL = "gemini-3.5-flash";
export const DEFAULT_FALLBACK_MODEL = "gemini-3.5-flash-lite";

export interface Config {
  apiKey?: string;
  /** Where the key came from, so we can tell the user how to change it. */
  keySource?: "env" | "file";
  model: string;
  fallbackModel: string;
}

interface StoredConfig {
  apiKey?: string;
  model?: string;
  fallbackModel?: string;
}

function readStored(): StoredConfig {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) as StoredConfig;
  } catch {
    return {};
  }
}

export function loadConfig(): Config {
  const stored = readStored();
  const envKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  return {
    apiKey: envKey || stored.apiKey,
    keySource: envKey ? "env" : stored.apiKey ? "file" : undefined,
    model: process.env.DIY_AGENT_MODEL || process.env.GEMINI_MODEL || stored.model || DEFAULT_MODEL,
    fallbackModel: stored.fallbackModel || DEFAULT_FALLBACK_MODEL,
  };
}

/** Merge a change into ~/.diy-agent/config.json (readable only by this user). */
export function saveConfig(patch: StoredConfig): void {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const next = { ...readStored(), ...patch };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(CONFIG_FILE, 0o600);
}

export const CONFIG_PATH = CONFIG_FILE;
