import { mkdir, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { audioEnergy, sceneCuts, selectCandidates, topicKeywords } from "./analyze.ts";
import { buildAss, captionWords, chunkWords } from "./captions.ts";
import type { Candidate, Cue, DurationRange } from "./analyze.ts";
import { ingest, isLink } from "./download.ts";
import type { Source } from "./download.ts";
import { detectFraming } from "./framing.ts";
import type { Crop } from "./framing.ts";
import { probe } from "./probe.ts";
import type { MediaInfo } from "./probe.ts";
import { FRAMES, measureLoudness, outputFps, renderClip, sharpenPlate } from "./render.ts";
import type { Aspect, FrameMode } from "./render.ts";
import { prepareTitle } from "./titles.ts";
import type { TitlePosition } from "./titles.ts";
import { fetchCaptions, readSidecarCaptions } from "./transcript.ts";
import { ClipError, findTool, formatSeconds, run, slugify } from "./tools.ts";

export type JobSettings = {
  input: string;
  count: number;
  range: DurationRange;
  aspect: Aspect;
  frame?: FrameMode;
  titles: string[];
  titlePosition: TitlePosition;
  topic?: string;
  /** Read the transcript so clips follow whole sentences. Default on. */
  captions?: boolean;
  /** Burn word-timed captions into the picture. Default on when cues exist. */
  subtitles?: boolean;
  crf: number;
  preset: string;
  jobs: number;
  maxHeight: number;
  cookies?: string;
  cache: string;
  out: string;
  name?: string;
  analyzeOnly?: boolean;
};

export type JobEvent =
  | { type: "stage"; index: number; total: number; label: string }
  | { type: "log"; message: string }
  | { type: "source"; title: string; durationSec: number; width: number; height: number }
  | { type: "candidates"; candidates: Candidate[]; topicMatched: boolean }
  | { type: "progress"; scope: "clip"; index: number; fraction: number }
  | {
      type: "clip";
      index: number;
      file: string;
      startSec: number;
      endSec: number;
      score: number;
      title: string | null;
    };

export type ManifestClip = {
  index: number;
  file: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  score: number;
  parts: Candidate["parts"];
  cuts: number;
  title: string | null;
  reason: string;
  sentences: number;
  width: number;
  height: number;
  fps: number;
  bytes: number;
};

export type Manifest = {
  generator: string;
  createdAt: string;
  source: {
    input: string;
    title: string;
    durationSec: number;
    width: number;
    height: number;
    fps: number;
    crop: Crop | null;
  };
  settings: {
    count: number;
    minSeconds: number;
    maxSeconds: number;
    aspect: Aspect;
    frame: FrameMode;
    crf: number;
    preset: string;
    titles: string[];
    titlePosition: TitlePosition;
    topic: string | null;
    subtitles: boolean;
  };
  analysis: {
    loudnessWindows: number;
    shotChanges: number;
    captionCues: number;
    topicKeywords: string[];
    topicMatched: boolean;
  };
  clips: ManifestClip[];
};

export type JobRun = {
  manifest: Manifest;
  candidates: Candidate[];
  source: Source;
  info: MediaInfo;
  outputDir: string;
  manifestPath: string;
};

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  const runners = Array.from({ length: Math.min(Math.max(1, limit), Math.max(1, items.length)) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });

  await Promise.all(runners);
  return results;
}

export function defaultJobs(): number {
  return Math.max(1, Math.min(4, Math.floor(availableParallelism() / 4)));
}

/**
 * The whole job: resolve the link, read the video, choose the moments, render
 * them with titles. Emits progress events as it goes so a UI can follow along.
 */
export async function runJob(
  settings: JobSettings,
  emit: (event: JobEvent) => void,
): Promise<JobRun> {
  const log = (message: string) => emit({ type: "log", message });

  const ffmpeg = findTool("ffmpeg", "FFMPEG");
  const ffprobe = findTool("ffprobe", "FFPROBE");
  const link = isLink(settings.input);
  // Local files never touch yt-dlp, so do not require it for them.
  const ytdlp = link ? findTool("yt-dlp", "YTDLP") : "";
  const keywords = settings.topic ? topicKeywords(settings.topic) : [];
  const wantCaptions = settings.captions !== false;
  const stages = [
    ...(link ? ["resolve the link"] : ["read the video"]),
    ...(wantCaptions && link ? ["read the captions"] : []),
    "read the audio",
    "find the shots",
    "choose the moments",
    ...(settings.analyzeOnly ? [] : ["render the clips"]),
  ];
  let stageIndex = 0;
  const stage = (label: string) => {
    stageIndex += 1;
    emit({ type: "stage", index: stageIndex, total: stages.length, label });
  };

  stage(link ? "resolve the link" : "read the video");
  const source = await ingest(settings.input, {
    ytdlp,
    ffmpeg,
    cacheDir: resolve(settings.cache),
    maxHeight: settings.maxHeight,
    cookies: settings.cookies,
    log,
  });

  const info = await probe(ffprobe, source.file);
  emit({
    type: "source",
    title: source.title,
    durationSec: info.duration,
    width: info.width,
    height: info.height,
  });

  const limit = Math.max(1, Math.floor(info.duration - 0.5));
  if (limit < 4) {
    throw new ClipError(`the source is only ${formatSeconds(info.duration)} long`);
  }
  const range: DurationRange = {
    min: Math.min(settings.range.min, limit),
    max: Math.min(settings.range.max, limit),
  };
  if (range.max < range.min) range.max = range.min;
  if (range.max !== settings.range.max) {
    log(`the source is ${formatSeconds(info.duration)}; capping clips at ${range.max}s`);
  }

  log(
    `source: ${source.title}\n` +
      `        ${formatSeconds(info.duration)} · ${info.width}x${info.height} · ` +
      `${info.fps.toFixed(2)} fps · ${info.hasAudio ? "with audio" : "no audio"}`,
  );

  const crop = await detectFraming(ffmpeg, info, log);
  if (crop) {
    log(`trimming baked-in bars: keeping ${crop.width}x${crop.height} at ${crop.x},${crop.y}`);
  }

  // Keep the source's motion and repair what scaling takes away.
  const fps = outputFps(info.fps);
  const sharpen = sharpenPlate(settings.aspect, settings.frame ?? "blur", crop, info.width, info.height);
  const finishing: string[] = [];
  if (info.interlaced) finishing.push("deinterlaced");
  if (sharpen) finishing.push("detail recovered after scaling");
  if (fps !== 30) finishing.push(`${fps} fps`);
  if (finishing.length > 0) log(`finishing: ${finishing.join(" · ")}`);

  // Captions are read even without a topic: they are what lets a cut open and
  // close on a complete thought instead of on a waveform peak.
  let cues: Cue[] = [];
  if (wantCaptions) {
    if (link) {
      stage("read the captions");
      cues = (await fetchCaptions(ytdlp, source.url ?? settings.input, resolve(settings.cache), log)) ?? [];
    } else {
      cues = (await readSidecarCaptions(source.file)) ?? [];
      if (cues.length > 0) log(`${cues.length} caption lines from a sidecar transcript`);
    }
    if (cues.length > 0 && keywords.length > 0) {
      log(`${cues.length} caption lines · hunting for: ${keywords.slice(0, 8).join(", ")}`);
    }
  }

  stage("read the audio");
  const energy = await audioEnergy(ffmpeg, info, log);

  stage("find the shots");
  const cuts = await sceneCuts(ffmpeg, info, log);
  log(`${energy.values.length} loudness windows · ${cuts.length} shot changes`);

  stage("choose the moments");
  const candidates = selectCandidates({
    duration: info.duration,
    range,
    count: settings.count,
    energy,
    cuts,
    cues,
    keywords,
  });

  if (candidates.length === 0) {
    throw new ClipError(
      keywords.length > 0
        ? `nothing in this video's captions covers “${settings.topic}”; try broader words`
        : "no usable moment was found in this video",
    );
  }

  const topicMatched = cues.length > 0 && candidates.some((candidate) => candidate.parts.relevance > 0);
  emit({ type: "candidates", candidates, topicMatched });

  if (keywords.length > 0 && cues.length > 0 && !topicMatched) {
    log(
      `the captions never mention “${settings.topic}”, so these clips follow the strongest complete thoughts instead`,
    );
  }

  if (candidates.length < settings.count) {
    log(
      `only ${candidates.length} distinct moment${candidates.length === 1 ? "" : "s"} fit in ` +
        `${formatSeconds(info.duration)}`,
    );
  }

  const baseName = settings.name ?? settings.titles[0] ?? source.title;
  const slug = slugify(baseName);
  const outputDir = resolve(settings.out, slug);
  let manifestClips: ManifestClip[] = [];

  if (settings.analyzeOnly) {
    return {
      manifest: buildManifest(),
      candidates,
      source,
      info,
      outputDir,
      manifestPath: join(outputDir, "clips.json"),
    };
  }

  await mkdir(outputDir, { recursive: true });
  stage("render the clips");
  const [width, height] = FRAMES[settings.aspect];
  const wantSubtitles = settings.subtitles !== false && cues.length > 0;
  const portrait = height > width;
  // A bottom title sits above the caption band, not on top of it.
  const titleLift = settings.titlePosition === "bottom" && wantSubtitles ? Math.round(height * 0.14) : 0;

  manifestClips = await mapLimit(candidates, settings.jobs, async (candidate, index) => {
    const label = String(index + 1).padStart(2, "0");
    const file = join(outputDir, `${slug}-${label}.mp4`);
    const started = Date.now();
    const titleText = settings.titles.length > 0 ? settings.titles[index % settings.titles.length] : null;
    const title = titleText
      ? await prepareTitle(
          ffmpeg,
          resolve(settings.cache),
          titleText,
          settings.titlePosition,
          width,
          height,
          titleLift,
        )
      : null;

    // Captions are laid out for this clip's own window, so their timings are
    // already relative to the first frame of the render.
    let captionsFile: string | null = null;
    if (wantSubtitles) {
      const words = captionWords(cues, candidate.start, candidate.end);
      const chunks = chunkWords(words, portrait ? 3 : 4, portrait ? 18 : 30);
      if (chunks.length > 0) {
        const assets = join(resolve(settings.cache), "assets");
        await mkdir(assets, { recursive: true });
        captionsFile = join(assets, `subs-${slug}-${label}.ass`);
        await writeFile(
          captionsFile,
          buildAss(chunks, {
            width,
            height,
            marginV: Math.round(height * (portrait ? 0.16 : 0.085)),
          }),
        );
      }
    }

    log(
      `clip ${label}: ${Math.round(candidate.start)}s → ${Math.round(candidate.end)}s · ` +
        `${candidate.reason}${titleText ? " · titled" : ""}${captionsFile ? " · captions" : ""}`,
    );

    // Pass one measures the exact window; pass two applies the linear gain.
    const loudness = info.hasAudio
      ? await measureLoudness(ffmpeg, source.file, candidate.start, candidate.end - candidate.start)
      : null;

    await renderClip(
      {
        ffmpeg,
        input: source.file,
        output: file,
        start: candidate.start,
        duration: candidate.end - candidate.start,
        aspect: settings.aspect,
        crf: settings.crf,
        preset: settings.preset,
        hasAudio: info.hasAudio,
        crop,
        frame: settings.frame ?? "blur",
        title,
        captions: captionsFile,
        loudness,
        fps,
        interlaced: info.interlaced,
        sharpen,
        onProgress: (fraction) => emit({ type: "progress", scope: "clip", index: index + 1, fraction }),
      },
      info,
    );

    const { stdout } = await run(ffprobe, [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      file,
    ]);
    const bytes = Number(JSON.parse(stdout.toString("utf8")).format?.size ?? 0);

    log(`clip ${label}: rendered in ${((Date.now() - started) / 1000).toFixed(1)}s → ${formatBytes(bytes)}`);

    emit({
      type: "clip",
      index: index + 1,
      file,
      startSec: candidate.start,
      endSec: candidate.end,
      score: candidate.score,
      title: titleText,
    });

    return {
      index: index + 1,
      file,
      startSec: Number(candidate.start.toFixed(3)),
      endSec: Number(candidate.end.toFixed(3)),
      durationSec: Number((candidate.end - candidate.start).toFixed(3)),
      score: Number(candidate.score.toFixed(4)),
      parts: candidate.parts,
      cuts: candidate.cuts,
      title: titleText,
      reason: candidate.reason,
      sentences: candidate.sentences,
      width,
      height,
      fps,
      bytes,
    };
  });

  const manifest = buildManifest();
  const manifestPath = join(outputDir, "clips.json");
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  log(`done: ${manifestClips.length} clip${manifestClips.length === 1 ? "" : "s"} in ${outputDir}`);

  return { manifest, candidates, source, info, outputDir, manifestPath };

  function buildManifest(): Manifest {
    return {
      generator: "clipper 1.3.0",
      createdAt: new Date().toISOString(),
      source: {
        input: source.url ?? settings.input,
        title: source.title,
        durationSec: Number(info.duration.toFixed(3)),
        width: info.width,
        height: info.height,
        fps: Number(info.fps.toFixed(3)),
        crop: crop ? { ...crop } : null,
      },
      settings: {
        count: candidates.length,
        minSeconds: range.min,
        maxSeconds: range.max,
        aspect: settings.aspect,
        frame: settings.frame ?? "blur",
        crf: settings.crf,
        preset: settings.preset,
        titles: settings.titles,
        titlePosition: settings.titlePosition,
        topic: settings.topic ?? null,
        subtitles: wantSubtitles,
      },
      analysis: {
        loudnessWindows: energy.values.length,
        shotChanges: cuts.length,
        captionCues: cues.length,
        topicKeywords: keywords,
        topicMatched,
      },
      clips: manifestClips,
    };
  }
}
