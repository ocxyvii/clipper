import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Cue } from "./analyze.ts";
import { run } from "./tools.ts";

// Keep cues close to their original granularity: phrase boundaries are valid
// cut points when a sentence runs longer than the requested clip.
const MAX_CUE_CHARS = 64;

function parseTimestamp(value: string): number {
  const parts = value.trim().replace(",", ".").split(":").map(Number);
  if (parts.some((part) => !Number.isFinite(part))) return Number.NaN;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return Number.NaN;
}

function decodeEntities(text: string): string {
  return text
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

/** Join two caption fragments, dropping the words they share at the seam. */
function joinText(left: string, right: string): string {
  const a = left.split(" ").filter(Boolean);
  const b = right.split(" ").filter(Boolean);
  const limit = Math.min(6, a.length, b.length);
  for (let overlap = limit; overlap > 0; overlap -= 1) {
    if (a.slice(-overlap).join(" ").toLowerCase() === b.slice(0, overlap).join(" ").toLowerCase()) {
      return [...a, ...b.slice(overlap)].join(" ");
    }
  }
  return `${left} ${right}`.trim();
}

function mergeCues(cues: Cue[]): Cue[] {
  const deduped: Cue[] = [];
  for (const cue of cues) {
    const previous = deduped[deduped.length - 1];
    // YouTube's auto captions roll the same line forward cue after cue.
    const overlaps =
      cue.text === previous?.text ||
      (previous !== undefined &&
        (previous.text.endsWith(cue.text) || cue.text.endsWith(previous.text)));
    if (previous && overlaps && cue.start - previous.end < 0.8) {
      previous.end = Math.max(previous.end, cue.end);
      continue;
    }
    deduped.push({ ...cue });
  }

  const merged: Cue[] = [];
  for (const cue of deduped) {
    const previous = merged[merged.length - 1];
    if (
      previous &&
      cue.start - previous.end < 0.35 &&
      previous.text.length + cue.text.length < MAX_CUE_CHARS
    ) {
      previous.text = joinText(previous.text, cue.text);
      previous.end = cue.end;
    } else {
      merged.push({ ...cue });
    }
  }
  return merged;
}

/** Parse a WebVTT file into cleaned, merged cues. */
export function parseVtt(content: string): Cue[] {
  const cues: Cue[] = [];
  const blocks = content.replace(/\r/g, "").replace(/^\uFEFF/, "").split(/\n{2,}/);

  for (const block of blocks) {
    const lines = block.split("\n").filter((line) => line.trim().length > 0);
    const index = lines.findIndex((line) => line.includes("-->"));
    if (index === -1) continue;

    const [from, to] = lines[index].split("-->");
    const start = parseTimestamp(from);
    const end = parseTimestamp((to ?? "").trim().split(/\s+/)[0] ?? "");
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;

    const text = decodeEntities(lines.slice(index + 1).join(" "));
    if (!text || /^\[.*\]$/.test(text)) continue;
    cues.push({ start, end, text });
  }

  return mergeCues(cues);
}

async function newestSubtitle(dir: string): Promise<string | null> {
  const entries = await readdir(dir).catch(() => [] as string[]);
  const files = entries.filter((name) => name.endsWith(".vtt"));
  if (files.length === 0) return null;

  const ranked = await Promise.all(
    files.map(async (name) => ({ name, mtime: (await stat(join(dir, name))).mtimeMs })),
  );
  ranked.sort((a, b) => b.mtime - a.mtime);
  // Prefer English, then anything yt-dlp managed to write.
  const english = ranked.find((file) => /\.en(\.|$)/.test(file.name) && !/\.en-orig\./.test(file.name));
  return join(dir, (english ?? ranked[0]).name);
}

/**
 * Ask yt-dlp for the video's captions (manual first, auto-generated as fallback)
 * and return them as a timeline. Returns null when the source has none — the
 * caller then falls back to audio and picture analysis.
 */
export async function fetchCaptions(
  ytdlp: string,
  url: string,
  cacheDir: string,
  log: (message: string) => void,
): Promise<Cue[] | null> {
  // One folder per URL, so a partial or older caption file can never be mistaken
  // for this video's transcript.
  const key = createHash("sha1").update(url).digest("hex").slice(0, 12);
  const dir = resolve(cacheDir, "captions", key);
  await mkdir(dir, { recursive: true });

  // Re-runs should not hit the network for a transcript we already have.
  const cached = await newestSubtitle(dir);
  if (cached) {
    const cues = parseVtt(await readFile(cached, "utf8"));
    if (cues.length > 0) return cues;
  }

  let failure: string | null = null;
  try {
    await run(ytdlp, [
      "--skip-download",
      "--no-playlist",
      "--no-warnings",
      "--no-progress",
      "--write-subs",
      "--write-auto-subs",
      "--sub-langs",
      "en.*,en,en-US,en-GB,en-orig",
      "--sub-format",
      "vtt/best",
      "-o",
      join(dir, "%(id)s.%(ext)s"),
      url,
    ]);
  } catch (error) {
    // yt-dlp can exit non-zero after writing a usable file (one language variant
    // may be rate-limited), so look for the transcript before giving up.
    failure = error instanceof Error ? error.message.split("\n")[0] : String(error);
  }

  const file = await newestSubtitle(dir);
  if (!file) {
    log(
      failure
        ? `captions unavailable (${failure})`
        : "this video has no English captions, so topic matching is off",
    );
    return null;
  }

  const raw = await readFile(file, "utf8");
  const cues = parseVtt(raw);
  if (cues.length === 0) {
    log("the caption file was empty, so topic matching is off");
    return null;
  }

  return cues;
}

/**
 * Local footage often ships with a transcript beside it. Accept .vtt or .srt,
 * optionally language-tagged, so file-based jobs get the same sentence-aware
 * cutting as links do.
 */
export async function readSidecarCaptions(file: string): Promise<Cue[] | null> {
  const base = file.replace(/\.[^./\\]+$/, "");
  for (const extension of [".vtt", ".srt"]) {
    for (const language of ["", ".en", ".en-US", ".eng"]) {
      const path = `${base}${language}${extension}`;
      if (!existsSync(path)) continue;
      const cues = parseVtt(await readFile(path, "utf8"));
      if (cues.length > 0) return cues;
    }
  }
  return null;
}
