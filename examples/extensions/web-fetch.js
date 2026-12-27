// Adds a `web_fetch` tool so the agent can read web pages (docs, issues, blog posts).
// Install: copy this file to ~/.diy-agent/extensions/

export default function (api) {
  api.registerTool({
    name: "web_fetch",
    description:
      "Fetch a web page or text file from a URL and return its readable text. Use it to read documentation, GitHub issues or API references.",
    parameters: {
      type: "object",
      properties: { url: { type: "string", description: "The full URL, starting with http:// or https://" } },
      required: ["url"],
    },
    needsApproval: false,
    async execute({ url }, { signal }) {
      if (!/^https?:\/\//i.test(String(url))) return { ok: false, output: "Error: the URL must start with http:// or https://" };
      const res = await fetch(String(url), { signal, headers: { "user-agent": "diy.agent web_fetch" } });
      if (!res.ok) return { ok: false, output: `Error: the server answered ${res.status} ${res.statusText}` };
      const type = res.headers.get("content-type") ?? "";
      const body = await res.text();
      if (!type.includes("html")) return body;
      // Very small HTML-to-text: drop scripts/styles/tags, keep line breaks.
      return body
        .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, "")
        .replace(/<\/(p|div|h[1-6]|li|tr|br|section|article)>/gi, "\n")
        .replace(/<[^>]+>/g, "")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/[ \t]+/g, " ")
        .replace(/\n\s*\n\s*\n+/g, "\n\n")
        .trim();
    },
  });
}
