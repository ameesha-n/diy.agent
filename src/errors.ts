export type ErrorKind =
  | "aborted"
  | "invalid_key"
  | "permission"
  | "model_not_found"
  | "rate_limited"
  | "quota_exhausted"
  | "server_busy"
  | "server_error"
  | "offline"
  | "context_too_long"
  | "bad_request"
  | "unknown";

export interface FriendlyError {
  kind: ErrorKind;
  /** One line saying what went wrong, in plain words. */
  title: string;
  /** What the user can do about it. */
  hint: string;
  /** Worth retrying automatically? */
  retryable: boolean;
  /** Raw message, for debugging. */
  detail: string;
  status?: number;
  /** How long the server asked us to wait before retrying, if it said. */
  retryAfterSec?: number;
}

/** Parse "Please retry in 15h56m14.9s" or "retryDelay": "37s" into seconds. */
function parseRetryAfter(text: string): number | undefined {
  const m = text.match(/retry in ((?:\d+h)?(?:\d+m(?!s))?(?:[\d.]+s)?)/i) ?? text.match(/"retryDelay"\s*:\s*"([\d.]+s)"/);
  if (!m?.[1]) return undefined;
  const part = (unit: string) => Number(m[1]!.match(new RegExp(`([\\d.]+)${unit}`))?.[1] ?? 0);
  const total = part("h") * 3600 + part("m(?!s)") * 60 + part("s");
  return total > 0 ? Math.ceil(total) : undefined;
}

function formatWait(sec: number): string {
  if (sec >= 3600) return `${Math.floor(sec / 3600)}h ${Math.round((sec % 3600) / 60)}m`;
  if (sec >= 60) return `${Math.round(sec / 60)} min`;
  return `${sec}s`;
}

const KEY_URL = "https://aistudio.google.com/apikey";

/** Pull the human message out of the SDK's JSON-in-a-string error format. */
function innerMessage(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } };
    if (parsed?.error?.message) return parsed.error.message;
  } catch {
    // not JSON
  }
  return raw;
}

export function classifyError(err: unknown, label = "Gemini"): FriendlyError {
  // Errors that already carry a friendly message (thrown by diy.agent itself).
  const pre = (err as { friendly?: FriendlyError })?.friendly;
  if (pre) return pre;
  const isGemini = label === "Gemini";
  const e = err as { name?: string; message?: string; status?: number; code?: string; cause?: { code?: string; message?: string } };
  const raw = String(e?.message ?? err ?? "Unknown error");
  const detail = innerMessage(raw);
  const status = typeof e?.status === "number" ? e.status : undefined;
  const make = (kind: ErrorKind, title: string, hint: string, retryable: boolean): FriendlyError => ({
    kind,
    title,
    hint,
    retryable,
    detail,
    status,
  });

  if (e?.name === "AbortError" || /\babort(ed)?\b/i.test(raw)) {
    return make("aborted", "Interrupted.", "", false);
  }

  if (status !== undefined) {
    if ((status === 400 || status === 401 || status === 403) && /api[ _]?key/i.test(detail)) {
      return make("invalid_key", `Your ${label} API key was rejected.`, isGemini ? `Run /key to enter a new one. Get a key at ${KEY_URL}` : `Check the API key you set for ${label}.`, false);
    }
    if (status === 403) {
      return make(
        "permission",
        `This API key isn't allowed to use ${label}.`,
        isGemini ? `Make sure the Gemini API is enabled for the key's project, or create a new key at ${KEY_URL}` : `Check the key's permissions with ${label}.`,
        false,
      );
    }
    if (status === 404) {
      return make("model_not_found", `That ${label} model isn't available.`, "Pick another with /model, for example: /model gemini-3.5-flash-lite", false);
    }
    if (status === 429) {
      const retryAfterSec = parseRetryAfter(raw);
      if (/per ?day|PerDay|daily/i.test(raw)) {
        const limit = detail.match(/limit: (\d+)/)?.[1];
        return {
          ...make(
            "quota_exhausted",
            `You've used today's ${isGemini ? "free Gemini " : `${label} `}quota for this model${limit ? ` (${limit} requests a day)` : ""}.`,
            `It resets${retryAfterSec ? ` in about ${formatWait(retryAfterSec)}` : " tomorrow"}. Meanwhile switch model with /model gemini-3.5-flash-lite (it has its own quota), or turn on billing in Google AI Studio for much higher limits.`,
            false,
          ),
          retryAfterSec,
        };
      }
      return {
        ...make(
          "rate_limited",
          `${label}'s rate limit was hit (too many requests per minute).`,
          "Wait a minute and try again. Free-tier keys allow only a few requests per minute; turning on billing in Google AI Studio raises the limit.",
          true,
        ),
        retryAfterSec,
      };
    }
    if (status === 400 && /token|context|too long|exceed/i.test(detail)) {
      return make("context_too_long", "The conversation is too long for the model.", "Run /compact to summarise it, or /clear to start fresh.", false);
    }
    if (status === 502 || status === 503 || status === 504) {
      return make(
        "server_busy",
        `${label} is overloaded or temporarily down.`,
        `This is on ${isGemini ? "Google" : label}'s side, not yours. Try again in a minute, or switch model with /model.`,
        true,
      );
    }
    if (status >= 500) {
      return make("server_error", `${label} had an internal error.`, `This is on ${isGemini ? "Google" : label}'s side. Try again, or switch model with /model.`, true);
    }
    if (status === 400) {
      return make("bad_request", `${label} rejected the request.`, detail, false);
    }
  }

  const code = e?.code ?? e?.cause?.code ?? "";
  if (/fetch failed|network|socket|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|UND_ERR/i.test(raw + " " + code)) {
    return make("offline", `Can't reach ${label}.`, "Check your internet connection (or VPN/proxy) and try again.", true);
  }

  return make("unknown", "Something went wrong.", detail, false);
}
