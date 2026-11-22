import { mkdir, readdir, statfs, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { ClipError, run } from "./tools.ts";

export type Source = {
  file: string;
  title: string;
  id: string;
  url: string | null;
  cached: boolean;
};

export type IngestOptions = {
  ytdlp: string;
  ffmpeg: string;
  cacheDir: string;
  maxHeight: number;
  cookies?: string;
  log: (message: string) => void;
};

/** One way to fetch the video, with the space it is expected to need. */
type Attempt = {
  selector: string;
  merge: boolean;
  height: number;
  bytes: number;
  label: string;
};

const MB = 1024 * 1024;
const GB = 1024 * MB;
/** Leave the drive this much room after a download and its merge. */
const RESERVE_BYTES = 1 * GB;
/** Below this, nothing sensible can be downloaded. */
const MIN_FREE_BYTES = 512 * MB;

export function isLink(input: string): boolean {
  return /^https?:\/\//i.test(input.trim());
}

function ytdlpBase(cookies?: string): string[] {
  const args = ["--no-playlist", "--no-warnings"];
  if (cookies) args.push("--cookies", cookies);
  return args;
}

function gb(bytes: number): string {
  return `${(bytes / GB).toFixed(1)} GB`;
}

async function freeBytes(dir: string): Promise<number | null> {
  try {
    const stats = await statfs(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

/** yt-dlp reports exact sizes for some formats and an estimate for others. */
function sizeOf(format: any, duration: number): number | null {
  const reported = Number(format?.filesize ?? format?.filesize_approx ?? 0);
  if (reported > 0) return reported;
  const bitrate = Number(format?.tbr ?? 0);
  if (bitrate > 0 && duration > 0) return ((bitrate * 1000) / 8) * duration;
  return null;
}

function extRank(ext: unknown): number {
  return ext === "mp4" || ext === "m4a" ? 0 : 1;
}

function bestVideo(formats: any[], height: number): any {
  return formats
    .filter((format) => format.vcodec && format.vcodec !== "none" && Number(format.height) === height)
    .sort(
      (a, b) =>
        extRank(a.ext) - extRank(b.ext) || Number(b.tbr ?? 0) - Number(a.tbr ?? 0),
    )[0];
}

function bestAudio(formats: any[]): any {
  return formats
    .filter(
      (format) =>
        (!format.vcodec || format.vcodec === "none") &&
        format.acodec &&
        format.acodec !== "none",
    )
    .sort(
      (a, b) =>
        extRank(a.ext) - extRank(b.ext) || Number(b.tbr ?? 0) - Number(a.tbr ?? 0),
    )[0];
}

/**
 * Work out what to download before touching the network. A long video is
 * fetched as separate video and audio streams and then merged, which means the
 * folder holds both streams *and* the merged file at once: roughly twice the
 * final size. If that does not fit, step down the resolution, then fall back to
 * a single-file stream that needs no merge at all.
 */
export function planDownload(
  info: any,
  maxHeight: number,
  free: number | null,
  log: (message: string) => void,
): Attempt[] {
  const duration = Number(info?.duration ?? 0);
  const formats: any[] = Array.isArray(info?.formats) ? info.formats : [];
  const budget = free === null ? null : free - RESERVE_BYTES;

  const videos = formats.filter(
    (format) =>
      format.vcodec &&
      format.vcodec !== "none" &&
      Number(format.height) > 0 &&
      Number(format.height) <= maxHeight,
  );
  const audio = bestAudio(formats);
  const audioBytes = audio ? sizeOf(audio, duration) : null;

  const attempts: Attempt[] = [];
  const heights = [...new Set<number>(videos.map((format) => Number(format.height)))].sort(
    (a, b) => b - a,
  );

  let smallestNeed: number | null = null;
  let steppedDown = false;

  for (const height of heights) {
    if (attempts.length >= 2) break;
    const video = bestVideo(videos, height);
    if (!video) continue;
    const videoBytes = sizeOf(video, duration);
    if (videoBytes === null) continue;
    if (audio && audioBytes === null) continue;

    // Both streams plus the merged result exist on disk at the same time.
    const need = (videoBytes + (audioBytes ?? 0)) * 2 + 64 * MB;
    if (smallestNeed === null || need < smallestNeed) smallestNeed = need;
    if (budget !== null && need > budget) {
      steppedDown = true;
      continue;
    }

    attempts.push({
      selector: audio ? `${video.format_id}+${audio.format_id}` : video.format_id,
      merge: Boolean(audio),
      height,
      bytes: need,
      label: `${height}p${audio ? " with audio" : ""}`,
    });
  }

  const progressive = formats
    .filter(
      (format) =>
        format.vcodec &&
        format.vcodec !== "none" &&
        format.acodec &&
        format.acodec !== "none" &&
        Number(format.height) > 0 &&
        Number(format.height) <= maxHeight,
    )
    .sort(
      (a, b) => Number(b.height) - Number(a.height) || Number(b.tbr ?? 0) - Number(a.tbr ?? 0),
    )[0];

  if (progressive) {
    const bytes = sizeOf(progressive, duration);
    if (bytes !== null) {
      const need = bytes * 1.05 + 32 * MB;
      if (smallestNeed === null || need < smallestNeed) smallestNeed = need;
      if (budget === null || need <= budget) {
        attempts.push({
          selector: String(progressive.format_id),
          merge: false,
          height: Number(progressive.height),
          bytes: need,
          label: `single-file ${progressive.height}p`,
        });
      }
    }
  }

  if (attempts.length === 0 && smallestNeed !== null && free !== null) {
    throw new ClipError(
      `this video needs about ${gb(smallestNeed)}, plus ${gb(RESERVE_BYTES)} kept free for ` +
        `the render, and only ${gb(free)} is available on the cache drive.\n\n` +
        `Free up some space, point the cache at another drive (--cache /path/to/drive), ` +
        `or lower the download cap (--max-height 720).`,
    );
  }

  if (steppedDown && attempts.length > 0 && free !== null) {
    log(
      `only ${gb(free)} free, so downloading ${attempts[0].label} instead of the full ` +
        `${maxHeight}p to leave room to finish the job`,
    );
  }

  return attempts;
}

async function removePartials(cacheDir: string, id: string): Promise<void> {
  const entries = await readdir(cacheDir).catch(() => [] as string[]);
  const stale = entries.filter(
    (name) =>
      name.startsWith(`${id}.`) &&
      (/\.part$/.test(name) ||
        /\.temp\./.test(name) ||
        /\.ytdl$/.test(name) ||
        /\.f\d+\./.test(name)),
  );
  await Promise.all(stale.map((name) => unlink(join(cacheDir, name)).catch(() => {})));
}

async function findDownloaded(cacheDir: string, id: string): Promise<string | null> {
  const entries = await readdir(cacheDir).catch(() => [] as string[]);
  const merged = entries.filter(
    (name) =>
      name.startsWith(`${id}.`) &&
      !name.endsWith(".part") &&
      !/\\.f\\d+\\./.test(name) &&
      !/\\.temp\\./.test(name) &&
      !name.endsWith(".ytdl"),
  );
  if (merged.length === 0) return null;
  const preferred = merged.find((name) => name === `${id}.mp4`) ?? merged.sort()[0];
  return join(cacheDir, preferred);
}

function downloadFailure(
  error: unknown,
  cacheDir: string,
  free: number | null,
  attempt: Attempt | null,
): ClipError {
  const detail = error instanceof Error ? error.message : String(error);
  const outOfSpace = /space|Conversion failed|ENOSPC/i.test(detail);
  if (outOfSpace) {
    return new ClipError(
      `the download ran out of disk space${attempt ? ` while merging ${attempt.label}` : ""}` +
        ` (${cacheDir}).\n\n` +
        (free !== null ? `Free space before the download: ${gb(free)}. ` : "") +
        `Free up space, point the cache at another drive (--cache /path/to/drive), ` +
        `or lower the download cap (--max-height 720).`,
    );
  }
  return new ClipError(
    `${detail}\n\nThe download stopped before it finished. Check the connection and try again; ` +
      `the partial files were removed so the next attempt starts clean.`,
  );
}

/**
 * Resolve the input to a local file: links go through yt-dlp with a reusable cache.
 */
export async function ingest(input: string, options: IngestOptions): Promise<Source> {
  const trimmed = input.trim();

  if (!isLink(trimmed)) {
    const file = resolve(trimmed);
    if (!existsSync(file)) {
      throw new ClipError(`no such file: ${file}`);
    }
    const name = basename(file, extname(file));
    return { file, title: name, id: name, url: null, cached: false };
  }

  await mkdir(options.cacheDir, { recursive: true });
  const base = ytdlpBase(options.cookies);
  // yt-dlp needs ffmpeg to merge the separate video and audio streams.
  base.push("--ffmpeg-location", dirname(resolve(options.ffmpeg)));

  const free = await freeBytes(options.cacheDir);
  if (free !== null && free < MIN_FREE_BYTES) {
    throw new ClipError(
      `there is only ${gb(free)} free in ${options.cacheDir}. A downloaded video and its ` +
        `merge need room for both copies.\n\nFree up space, or point the cache at another ` +
        `drive with --cache /path/to/drive.`,
    );
  }

  options.log("reading the link");
  let info: any;
  try {
    const result = await run(options.ytdlp, [
      ...base,
      "--skip-download",
      "--dump-single-json",
      trimmed,
    ]);
    info = JSON.parse(result.stdout.toString("utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ClipError(
      `${detail}\n\nThe link could not be read. Check that it is public and playable without signing in; ` +
        `for private or age-restricted videos pass --cookies <browser-cookies.txt>.`,
    );
  }

  const id = String(info?.id ?? "");
  if (!id) {
    throw new ClipError(`yt-dlp returned no video id for ${trimmed}`);
  }
  const title = typeof info?.title === "string" && info.title ? info.title : id;

  const cachedFile = await findDownloaded(options.cacheDir, id);
  if (cachedFile) {
    options.log(`reusing cached download (${basename(cachedFile)})`);
    return { file: cachedFile, title, id, url: trimmed, cached: true };
  }

  const pattern = join(options.cacheDir, "%(id)s.%(ext)s");
  let lastReported = -1;
  const report = (line: string) => {
    const match = /\[download\]\s+([\d.]+)%/.exec(line);
    if (!match) return;
    const value = Number(match[1]);
    if (value === lastReported) return;
    if (value < lastReported + 10 && value < 100) return;
    lastReported = value;
    options.log(`downloading ${Math.min(100, Math.round(value))}%`);
  };

  const planned = planDownload(info, options.maxHeight, free, options.log);
  const attempts: (Attempt | null)[] =
    planned.length > 0 ? planned : [null];

  options.log("downloading the video");
  let lastError: unknown = null;
  let lastAttempt: Attempt | null = null;

  for (const attempt of attempts) {
    lastAttempt = attempt;
    const selector =
      attempt?.selector ??
      `bv*[height<=${options.maxHeight}]+ba/b[height<=${options.maxHeight}]/b`;

    try {
      await run(
        options.ytdlp,
        [
          ...base,
          "-f",
          selector,
          "-S",
          "ext:mp4:m4a",
          "--merge-output-format",
          "mp4",
          "-o",
          pattern,
          "--newline",
          "--retries",
          "10",
          "--fragment-retries",
          "20",
          "--retry-sleep",
          "3",
          "--concurrent-fragments",
          "4",
          trimmed,
        ],
        { onStdoutLine: report, onStderrLine: report },
      );
    } catch (error) {
      lastError = error;
      await removePartials(options.cacheDir, id);
      const detail = error instanceof Error ? error.message : String(error);
      const outOfSpace = /space|Conversion failed|ENOSPC/i.test(detail);
      if (outOfSpace && attempt?.merge) {
        options.log(
          `merging ${attempt.label} ran out of room; trying a stream that needs no merge`,
        );
        continue;
      }
      if (attempts.length > 1) {
        options.log(`${attempt?.label ?? "the download"} failed; trying a smaller download`);
        continue;
      }
      throw downloadFailure(error, options.cacheDir, free, attempt);
    }

    const file = await findDownloaded(options.cacheDir, id);
    if (file) {
      if (attempt && !attempt.merge) {
        options.log(`downloaded a single-file stream (${attempt.label}), no merge needed`);
      }
      return { file, title, id, url: trimmed, cached: false };
    }

    // yt-dlp exited 0 but left no playable file: treat it as a failed attempt.
    lastError = new ClipError("yt-dlp finished without producing a merged file");
    await removePartials(options.cacheDir, id);
  }

  throw downloadFailure(lastError, options.cacheDir, free, lastAttempt);
}
