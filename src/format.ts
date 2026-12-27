// Colours, the gradient banner, and light Markdown for the terminal.

const ESC = "\x1b[";

const TRUECOLOR =
  /truecolor|24bit/i.test(process.env.COLORTERM ?? "") ||
  ["iTerm.app", "vscode", "WezTerm", "ghostty", "Hyper", "WarpTerminal"].includes(process.env.TERM_PROGRAM ?? "");

const NO_COLOR = Boolean(process.env.NO_COLOR);

type RGB = [number, number, number];

function fg([r, g, b]: RGB, text: string): string {
  if (NO_COLOR) return text;
  if (TRUECOLOR) return `${ESC}38;2;${r};${g};${b}m${text}${ESC}39m`;
  // Fall back to the 256-colour palette (e.g. older macOS Terminal).
  const to6 = (v: number) => Math.round((v / 255) * 5);
  return `${ESC}38;5;${16 + 36 * to6(r) + 6 * to6(g) + to6(b)}m${text}${ESC}39m`;
}

const bold = (s: string) => (NO_COLOR ? s : `${ESC}1m${s}${ESC}22m`);
const dim = (s: string) => (NO_COLOR ? s : `${ESC}2m${s}${ESC}22m`);

// Teal -> blue -> indigo -> violet
const STOPS: RGB[] = [
  [94, 234, 212],
  [96, 165, 250],
  [129, 140, 248],
  [192, 132, 252],
];

function gradientAt(t: number): RGB {
  const x = Math.max(0, Math.min(1, t)) * (STOPS.length - 1);
  const i = Math.min(STOPS.length - 2, Math.floor(x));
  const f = x - i;
  const [a, b] = [STOPS[i]!, STOPS[i + 1]!];
  return [0, 1, 2].map((k) => Math.round(a[k]! + (b[k]! - a[k]!) * f)) as RGB;
}

const darken = ([r, g, b]: RGB, f: number): RGB => [Math.round(r * f), Math.round(g * f), Math.round(b * f)];

// 8-row pixel font. Row 0 = ascender, rows 1-5 = letter body, rows 6-7 = descender.
const GLYPHS: Record<string, string[]> = {
  d: ["..#", "###", "#.#", "#.#", "#.#", "###", "...", "..."],
  i: ["#", ".", "#", "#", "#", "#", ".", "."],
  y: ["...", "#.#", "#.#", "#.#", "#.#", "###", "..#", "###"],
  ".": [".", ".", ".", ".", ".", "#", ".", "."],
  a: ["...", "###", "..#", "###", "#.#", "###", "...", "..."],
  g: ["...", "###", "#.#", "#.#", "#.#", "###", "..#", "###"],
  e: ["...", "###", "#.#", "###", "#..", "###", "...", "..."],
  n: ["...", "###", "#.#", "#.#", "#.#", "#.#", "...", "..."],
  t: [".#.", "###", ".#.", ".#.", ".#.", ".##", "...", "..."],
};

/** "diy.agent" in gradient block letters with a dotted drop shadow. */
export function renderBanner(word = "diy.agent"): string {
  const rows = 8;
  // Build the pixel grid, one column gap between letters.
  const pixels: boolean[][] = Array.from({ length: rows }, () => []);
  [...word].forEach((ch, idx) => {
    const glyph = GLYPHS[ch];
    if (!glyph) return;
    if (idx > 0) pixels.forEach((row) => row.push(false));
    for (let r = 0; r < rows; r++) for (const c of glyph[r]!) pixels[r]!.push(c === "#");
  });

  // Each pixel is two characters wide so letters look square. One extra column on the left
  // and one extra row at the bottom make room for the shadow.
  const width = pixels[0]!.length * 2 + 1;
  const height = rows + 1;
  const fill: boolean[][] = Array.from({ length: height }, () => Array(width).fill(false));
  pixels.forEach((row, r) =>
    row.forEach((on, c) => {
      if (on) fill[r]![1 + 2 * c] = fill[r]![2 + 2 * c] = true;
    }),
  );

  const lines: string[] = [];
  for (let r = 0; r < height; r++) {
    let line = "";
    for (let x = 0; x < width; x++) {
      const t = 0.75 * (x / width) + 0.25 * (r / height);
      if (fill[r]![x]) line += fg(gradientAt(t), "█");
      else if (r > 0 && fill[r - 1]![x + 1]) line += fg(darken(gradientAt(t), 0.55), "░");
      else line += " ";
    }
    lines.push(line.replace(/\s+$/, ""));
  }
  return lines.join("\n");
}

export const brand = {
  accent: (s: string) => fg([167, 139, 250], s),
  teal: (s: string) => fg([94, 234, 212], s),
  bold,
  dim,
};

function inline(text: string): string {
  return text
    .replace(/`([^`]+)`/g, (_, code: string) => fg([94, 234, 212], code))
    .replace(/\*\*([^*]+)\*\*/g, (_, b: string) => bold(b))
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, (_, pre: string, i: string) => pre + (NO_COLOR ? i : `${ESC}3m${i}${ESC}23m`));
}

/** Very small Markdown renderer: headings, bullets, code blocks, inline code and bold. */
export function renderMarkdown(md: string): string {
  let inCode = false;
  const out: string[] = [];
  for (const raw of md.replace(/\r/g, "").split("\n")) {
    if (/^\s*```/.test(raw)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      out.push("  " + fg([148, 163, 184], raw));
      continue;
    }
    const heading = raw.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      out.push(bold(inline(heading[1]!)));
      continue;
    }
    const bullet = raw.match(/^(\s*)[-*+]\s+(.*)$/);
    if (bullet) {
      out.push(`${bullet[1]}${fg([167, 139, 250], "•")} ${inline(bullet[2]!)}`);
      continue;
    }
    out.push(inline(raw));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
