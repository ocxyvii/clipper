import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { escapeFilterValue, run } from "./tools.ts";

export type TitlePosition = "top" | "bottom";

export type PreparedTitle = {
  textFile: string;
  fontFile: string | null;
  fontSize: number;
  lineSpacing: number;
  borderWidth: number;
  position: TitlePosition;
  /** Cached transparent gradient strip that keeps type legible over bright footage. */
  scrim: string | null;
  scrimHeight: number;
  scrimAtBottom: boolean;
  marginTop: number;
  marginBottom: number;
};

/**
 * Bold faces, in preference order. drawtext takes a file, so a face that ships
 * with the OS is more predictable than asking fontconfig for a family name.
 */
const FONT_CANDIDATES = [
  "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
  "/System/Library/Fonts/Supplemental/Arial Black.ttf",
  "/System/Library/Fonts/Supplemental/Arial Narrow Bold.ttf",
  "/Library/Fonts/Arial Bold.ttf",
  "/System/Library/Fonts/Avenir Next.ttc",
  "/System/Library/Fonts/HelveticaNeue.ttc",
  "/usr/share/fonts/truetype/inter/Inter-Bold.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
  "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
  "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
  "/usr/local/share/fonts/Inter-Bold.ttf",
  "C:\\Windows\\Fonts\\arialbd.ttf",
];

function pickFont(): string | null {
  return FONT_CANDIDATES.find((path) => existsSync(path)) ?? null;
}

/** Greedy word wrap; words longer than a line are hard-split. */
export function wrapText(text: string, maxChars: number): string[] {
  const limit = Math.max(6, maxChars);
  const lines: string[] = [];

  for (const paragraph of text.split(/\n+/)) {
    const words = paragraph.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
    if (words.length === 0) continue;

    let line = "";
    for (const word of words) {
      if (word.length > limit) {
        if (line) {
          lines.push(line);
          line = "";
        }
        let rest = word;
        while (rest.length > limit) {
          lines.push(rest.slice(0, limit));
          rest = rest.slice(limit);
        }
        line = rest;
        continue;
      }
      if (!line) {
        line = word;
      } else if (`${line} ${word}`.length <= limit) {
        line = `${line} ${word}`;
      } else {
        lines.push(line);
        line = word;
      }
    }
    if (line) lines.push(line);
  }

  return lines;
}

/**
 * A greedy wrap often leaves one lonely word on the last line. Re-wrap at a
 * target width that spreads the same number of lines evenly.
 */
function balanceLines(text: string, lines: string[], maxChars: number): string[] {
  if (lines.length < 2) return lines;
  const total = text.replace(/\s+/g, " ").trim().length;
  const target = Math.ceil(total / lines.length) + Math.ceil(maxChars * 0.06);
  if (target >= maxChars) return lines;
  const balanced = wrapText(text, target);
  return balanced.length <= lines.length ? balanced : lines;
}

function fitText(text: string, width: number, height: number): { fontSize: number; lines: string[] } {
  // Start from a poster-sized headline and step down until it fits three lines.
  const base = Math.round(Math.min(width * 0.082, height * 0.062));
  let fallback = { fontSize: Math.round(width * 0.032), lines: wrapText(text, 12) };

  for (let size = base; size >= 30; size -= 2) {
    const maxChars = Math.max(10, Math.floor((width * 0.86) / (size * 0.545)));
    const lines = balanceLines(text, wrapText(text, maxChars), maxChars);
    fallback = { fontSize: size, lines };
    if (lines.length <= 3) return fallback;
  }

  const limited = fallback.lines.slice(0, 3);
  if (fallback.lines.length > 3) {
    const last = limited[2] ?? "";
    limited[2] = `${last.replace(/[\s,.;:-]+$/, "")}…`;
  }
  return { fontSize: fallback.fontSize, lines: limited };
}

async function ensureScrim(
  ffmpeg: string,
  dir: string,
  width: number,
  height: number,
  position: TitlePosition,
): Promise<string> {
  const path = join(dir, `scrim-${position}-${width}x${height}.png`);
  if (existsSync(path)) return path;

  // A tiny vertical alpha ramp, scaled up at render time: smooth, and effectively free.
  const ramp = position === "top" ? "pow(1-Y/H,1.7)" : "pow(Y/H,1.7)";
  // Build beside the target and rename, so parallel clips never read half a PNG.
  const temp = `${path}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.png`;
  await run(ffmpeg, [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=12x256,format=rgba",
    "-vf",
    `geq=r=0:g=0:b=0:a='172*${ramp}'`,
    "-frames:v",
    "1",
    temp,
  ]);
  await rename(temp, path);
  return path;
}

/**
 * Work out the typography for one title: wrapped text, size, font and the scrim
 * strip. Everything that depends on the frame size happens here, once per clip.
 */
export async function prepareTitle(
  ffmpeg: string,
  cacheDir: string,
  text: string,
  position: TitlePosition,
  width: number,
  height: number,
  /** Extra pixels to raise a bottom title, e.g. to clear burned-in captions. */
  lift = 0,
): Promise<PreparedTitle> {
  const clean = text.replace(/\r/g, "").trim();
  const assets = join(cacheDir, "assets");
  await mkdir(assets, { recursive: true });

  const { fontSize, lines } = fitText(clean, width, height);
  const hash = createHash("sha1")
    .update(`${clean}\n${position}\n${width}x${height}\n${fontSize}`)
    .digest("hex")
    .slice(0, 12);

  const textFile = join(assets, `title-${hash}.txt`);
  if (!existsSync(textFile)) {
    await writeFile(textFile, lines.join("\n"));
  }

  const scrimHeight = Math.round(height * (position === "top" ? 0.44 : 0.32));
  const scrim = await ensureScrim(ffmpeg, assets, width, scrimHeight, position);

  return {
    textFile,
    fontFile: pickFont(),
    fontSize,
    lineSpacing: Math.round(fontSize * 0.13),
    borderWidth: Math.max(2, Math.round(fontSize * 0.055)),
    position,
    scrim,
    scrimHeight,
    scrimAtBottom: position === "bottom",
    marginTop: Math.round(height * 0.072),
    marginBottom: Math.round(height * 0.13) + Math.max(0, Math.round(lift)),
  };
}

/** The drawtext filter, positioned inside the platform's safe area. */
export function titleFilter(title: PreparedTitle): string {
  const y =
    title.position === "top"
      ? String(title.marginTop)
      : `h-text_h-${title.marginBottom}`;

  return [
    `drawtext=textfile=${escapeFilterValue(title.textFile)}:expansion=none`,
    title.fontFile ? `fontfile=${escapeFilterValue(title.fontFile)}` : null,
    `fontsize=${title.fontSize}`,
    `line_spacing=${title.lineSpacing}`,
    "fontcolor=white",
    `borderw=${title.borderWidth}`,
    "bordercolor=black@0.55",
    "shadowcolor=black@0.45",
    "shadowx=0",
    `shadowy=${Math.max(1, Math.round(title.borderWidth * 0.6))}`,
    "x=(w-text_w)/2",
    `y=${y}`,
  ]
    .filter(Boolean)
    .join(":");
}
