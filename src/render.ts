import type { MediaInfo } from "./probe.ts";
import { escapeFilterValue, run } from "./tools.ts";
import { titleFilter } from "./titles.ts";
import type { PreparedTitle } from "./titles.ts";

export type Aspect = "9:16" | "16:9" | "1:1" | "4:5";

/** How the source fills a frame that is a different shape. */
export type FrameMode = "blur" | "crop";

export const FRAMES: Record<Aspect, [number, number]> = {
  "9:16": [1080, 1920],
  "16:9": [1920, 1080],
  "1:1": [1080, 1080],
  "4:5": [1080, 1350],
};

import type { Crop } from "./framing.ts";

/**
 * Frame rate for the render. Keep the source's motion: a 60 fps game capture or
 * sport rendered at 30 fps loses half of what makes it feel live. Snap to a
 * platform-friendly rate, never above what the source actually has.
 */
export function outputFps(sourceFps: number): number {
  if (!Number.isFinite(sourceFps) || sourceFps <= 0) return 30;
  for (const fps of [60, 50, 30, 25, 24]) {
    if (sourceFps >= fps - 0.6) return fps;
  }
  return 24;
}

/**
 * Scaling a 4K frame down to a 1080-wide plate blurs fine detail. A gentle
 * luma-only sharpen puts the edge back, but only when the picture is really
 * being reduced — a 1080p source into a 1080-wide plate needs nothing.
 */
export function sharpenPlate(
  aspect: Aspect,
  frame: FrameMode,
  crop: Crop | null | undefined,
  sourceWidth: number,
  sourceHeight: number,
): boolean {
  const [width, height] = FRAMES[aspect];
  const sw = crop?.width ?? sourceWidth;
  const sh = crop?.height ?? sourceHeight;
  if (!sw || !sh) return false;
  const scale =
    frame === "crop" ? Math.max(width / sw, height / sh) : Math.min(width / sw, height / sh);
  return scale <= 0.7;
}

/** Measured values from a loudness pass, used to make the final gain linear. */
export type Loudness = {
  inputI: number;
  inputTp: number;
  inputLra: number;
  inputThresh: number;
  targetOffset: number;
};

export type RenderOptions = {
  ffmpeg: string;
  input: string;
  output: string;
  start: number;
  duration: number;
  aspect: Aspect;
  crf: number;
  preset: string;
  hasAudio: boolean;
  crop?: Crop | null;
  frame?: FrameMode;
  title?: PreparedTitle | null;
  /** Path to an ASS script with word-timed captions, already sized for the frame. */
  captions?: string | null;
  loudness?: Loudness | null;
  /** Final frame rate; defaults to 30 for callers that do not probe the source. */
  fps?: number;
  interlaced?: boolean;
  sharpen?: boolean;
  onProgress?: (fraction: number) => void;
};

export type GraphOptions = {
  fps?: number;
  interlaced?: boolean;
  sharpen?: boolean;
  captions?: string | null;
};

/**
 * Vertical (or square/landscape) frame: a blurred, darkened cover of the same
 * picture behind the sharp source, so nothing is cropped away from the shot.
 * The title scrim and the type are composited before the fades, so the words
 * fade in and out with the picture.
 *
 * Timestamps are reset on the video, and the audio is resampled to start at
 * zero, so a clip always begins with picture and sound on the same frame.
 */
export function buildVideoGraph(
  aspect: Aspect,
  duration: number,
  crop?: Crop | null,
  title?: PreparedTitle | null,
  frame: FrameMode = "blur",
  options: GraphOptions = {},
): string {
  const fps = options.fps && options.fps > 0 ? options.fps : 30;
  const [width, height] = FRAMES[aspect];
  const blurWidth = Math.max(2, Math.round(width / 4));
  const blurHeight = Math.max(2, Math.round(height / 4));
  const fadeOutStart = Math.max(0, duration - 0.28);
  const fadeIn = 0.12;

  // Blur at quarter resolution: cover-crop the small copy instead of upscaling
  // to the full frame first, then scale it back up. Same look, far less work.
  // Deinterlace before anything else, so the crop and scale see whole frames.
  const deinterlace = options.interlaced
    ? "yadif=mode=send_frame:parity=auto:deint=all,"
    : "";
  const sharpen = options.sharpen ? ",unsharp=5:5:0.35:5:5:0" : "";
  const prepare = `${deinterlace}${crop ? `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y},` : ""}setsar=1,setpts=PTS-STARTPTS,`;

  const parts =
    frame === "crop"
      ? [
          // Full-bleed: scale up, then take the centre of the frame.
          `[0:v]${prepare}scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos,` +
            `crop=${width}:${height},setsar=1[plate]`,
        ]
      : [
          `[0:v]${prepare}split=2[vbg][vfg]`,
          // Two blur steps at quarter resolution: smoother falloff, less banding.
          `[vbg]scale=-2:${blurHeight}:flags=bicubic,crop=${blurWidth}:${blurHeight},` +
            `gblur=sigma=6:steps=2,scale=${width}:${height}:flags=bicubic,setsar=1,` +
            `eq=brightness=-0.12:saturation=0.85,vignette=angle=PI/5[bg]`,
          `[vfg]scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos` +
            `${sharpen},setsar=1[fg]`,
          `[bg][fg]overlay=(W-w)/2:(H-h)/2:format=auto[plate]`,
        ];

  let current = "plate";

  if (title?.scrim) {
    const y = title.scrimAtBottom ? "H-h" : "0";
    parts.push(`[1:v]scale=${width}:${title.scrimHeight}:flags=bilinear,format=rgba[scrim]`);
    parts.push(`[${current}][scrim]overlay=0:${y}:shortest=1[washed]`);
    current = "washed";
  }

  if (title) {
    parts.push(`[${current}]${titleFilter(title)}[titled]`);
    current = "titled";
  }

  // Captions composite after the title so both fade with the picture.
  if (options.captions) {
    parts.push(`[${current}]ass=${escapeFilterValue(options.captions)}[captioned]`);
    current = "captioned";
  }

  parts.push(
    `[${current}]fps=${fps},fade=t=in:st=0:d=${fadeIn},` +
      `fade=t=out:st=${fadeOutStart.toFixed(3)}:d=0.28,setsar=1,format=yuv420p[v]`,
  );

  return parts.join(";");
}

/**
 * A short fade at the head keeps the clip from starting on a click, but it must
 * be shorter than a syllable: 50 ms, not the 150 ms that eats the first word.
 */
export function audioChain(duration: number, loudness?: Loudness | null): string {
  const fadeOut = Math.max(0, duration - 0.22);
  const parts = [
    // Align the first audio sample with the first frame, and fill any gap.
    "aresample=async=1:first_pts=0",
    "afade=t=in:st=0:d=0.05",
    `afade=t=out:st=${fadeOut.toFixed(3)}:d=0.22`,
  ];

  if (loudness && Number.isFinite(loudness.inputI)) {
    parts.push(
      "loudnorm=I=-14:TP=-1.5:LRA=11" +
        `:measured_I=${loudness.inputI.toFixed(2)}` +
        `:measured_TP=${loudness.inputTp.toFixed(2)}` +
        `:measured_LRA=${loudness.inputLra.toFixed(2)}` +
        `:measured_thresh=${loudness.inputThresh.toFixed(2)}` +
        `:offset=${loudness.targetOffset.toFixed(2)}` +
        ":linear=true",
    );
  } else {
    parts.push("loudnorm=I=-14:TP=-1.5:LRA=11");
  }

  // Pad the tail so picture and programme audio share the exact same length.
  parts.push(`apad=whole_dur=${duration.toFixed(3)}`);
  return parts.join(",");
}

export async function renderClip(options: RenderOptions, info: MediaInfo): Promise<void> {
  const fps = options.fps && options.fps > 0 ? options.fps : 30;
  const args = [
    "-hide_banner",
    "-nostdin",
    "-y",
    "-ss",
    options.start.toFixed(3),
    "-i",
    options.input,
  ];

  if (options.title?.scrim) {
    args.push("-loop", "1", "-i", options.title.scrim);
  }

  args.push(
    "-filter_complex",
    buildVideoGraph(options.aspect, options.duration, options.crop, options.title, options.frame, {
      fps,
      interlaced: options.interlaced,
      sharpen: options.sharpen,
      captions: options.captions,
    }),
    "-map",
    "[v]",
  );

  if (options.hasAudio) {
    args.push("-map", "0:a:0?", "-af", audioChain(options.duration, options.loudness));
  } else {
    args.push("-an");
  }

  args.push(
    // Output option: caps the encode even though the scrim input loops forever.
    "-t",
    options.duration.toFixed(3),
    "-c:v",
    "libx264",
    "-preset",
    options.preset,
    "-crf",
    String(options.crf),
    "-profile:v",
    "high",
    "-pix_fmt",
    "yuv420p",
    // aq-mode 3 spends bits on dark, flat areas where banding shows first;
    // deblock -1,-1 keeps fine texture that the default would smooth away.
    "-x264-params",
    "aq-mode=3:aq-strength=1.0:deblock=-1,-1",
    "-r",
    String(fps),
    "-fps_mode",
    "cfr",
    "-g",
    String(Math.round(fps * 2)),
    "-bf",
    "2",
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
  );

  if (options.hasAudio) {
    args.push("-c:a", "aac", "-b:a", "256k", "-ar", "48000", "-ac", "2");
  }

  args.push("-movflags", "+faststart", "-progress", "pipe:1", "-nostats", options.output);

  const total = options.duration;
  let reported = -1;

  await run(options.ffmpeg, args, {
    onStdoutLine: (line) => {
      const match = /^out_time=(\d+):(\d+):([\d.]+)$/.exec(line.trim());
      if (!match || !options.onProgress) return;
      const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
      const fraction = Math.max(0, Math.min(1, seconds / total));
      const rounded = Math.floor(fraction * 20);
      if (rounded > reported) {
        reported = rounded;
        options.onProgress(fraction);
      }
    },
  });
}

/**
 * First loudness pass: measure the exact window that will be encoded so the
 * second pass can apply one linear gain instead of riding the level.
 */
export async function measureLoudness(
  ffmpeg: string,
  input: string,
  start: number,
  duration: number,
): Promise<Loudness | null> {
  try {
    const { stderr } = await run(ffmpeg, [
      "-hide_banner",
      "-nostats",
      "-ss",
      start.toFixed(3),
      "-t",
      duration.toFixed(3),
      "-i",
      input,
      "-map",
      "0:a:0?",
      "-af",
      "loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json",
      "-f",
      "null",
      "-",
    ]);

    const end = stderr.lastIndexOf("}");
    const begin = stderr.lastIndexOf("{", end);
    if (begin === -1 || end === -1) return null;

    const data = JSON.parse(stderr.slice(begin, end + 1));
    const loudness: Loudness = {
      inputI: Number(data.input_i),
      inputTp: Number(data.input_tp),
      inputLra: Number(data.input_lra),
      inputThresh: Number(data.input_thresh),
      targetOffset: Number(data.target_offset ?? 0),
    };

    if (!Number.isFinite(loudness.inputI) || !Number.isFinite(loudness.inputTp)) return null;
    return loudness;
  } catch {
    return null;
  }
}
