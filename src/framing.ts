import type { MediaInfo } from "./probe.ts";
import { run } from "./tools.ts";

export type Crop = { x: number; y: number; width: number; height: number };

type Sample = { key: string; crop: Crop; count: number };

/**
 * Find baked-in letterbox/pillarbox bars with ffmpeg's cropdetect and return the
 * box the picture actually occupies. Sampled across the video, and only accepted
 * when most frames agree, so dark scenes cannot shrink the frame by accident.
 */
export async function detectFraming(
  ffmpeg: string,
  info: MediaInfo,
  log: (message: string) => void,
): Promise<Crop | null> {
  if (info.width < 64 || info.height < 64) return null;

  const fractions = [0.15, 0.5, 0.85];
  const samples = new Map<string, Sample>();

  for (const fraction of fractions) {
    const start = Math.max(0, info.duration * fraction - 1.5);
    const length = Math.min(3, info.duration - start);
    if (length <= 0.5) continue;

    let stderr: string;
    try {
      const result = await run(ffmpeg, [
        "-hide_banner",
        "-nostats",
        "-ss",
        start.toFixed(2),
        "-t",
        length.toFixed(2),
        "-i",
        info.path,
        "-an",
        "-vf",
        "cropdetect=24:2:0",
        "-f",
        "null",
        "-",
      ]);
      stderr = result.stderr;
    } catch {
      continue;
    }

    for (const match of stderr.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)) {
      const width = Number(match[1]);
      const height = Number(match[2]);
      const x = Number(match[3]);
      const y = Number(match[4]);
      if (width < 64 || height < 64) continue;
      if (width > info.width || height > info.height) continue;
      const key = `${width}x${height}+${x}+${y}`;
      const existing = samples.get(key);
      if (existing) existing.count += 1;
      else samples.set(key, { key, crop: { x, y, width, height }, count: 1 });
    }
  }

  const ranked = [...samples.values()].sort((a, b) => b.count - a.count);
  const winner = ranked[0];
  if (!winner) return null;

  const total = [...samples.values()].reduce((sum, sample) => sum + sample.count, 0);
  const agreed = winner.count / total;
  if (agreed < 0.55) {
    log("the framing changes too much to auto-crop; keeping the full frame");
    return null;
  }

  const croppedArea = (winner.crop.width * winner.crop.height) / (info.width * info.height);
  if (croppedArea > 0.97) return null;

  const crop = winner.crop;
  const trimmedSides = crop.x > 2 || crop.y > 2;
  const trimmedBottom = crop.x + crop.width < info.width - 2 || crop.y + crop.height < info.height - 2;
  if (!trimmedSides && !trimmedBottom) return null;

  return crop;
}
