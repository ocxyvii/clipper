#!/usr/bin/env node
import type { Candidate } from "./analyze.ts";
import type { Aspect } from "./render.ts";
import { FRAMES } from "./render.ts";
import { resolveDirs } from "./config.ts";
import { defaultJobs, runJob } from "./pipeline.ts";
import type { JobEvent, JobSettings } from "./pipeline.ts";
import type { TitlePosition } from "./titles.ts";
import { ClipError, clockTime, formatSeconds, parseLengthSpec, percent } from "./tools.ts";

type Command = "clip" | "analyze" | "help";

type Args = {
  command: Command;
  input?: string;
  count: number;
  length: string;
  aspect: Aspect;
  frame: "blur" | "crop";
  out?: string;
  name?: string;
  titles: string[];
  titlePosition: TitlePosition;
  topic?: string;
  captions: boolean;
  subtitles: boolean;
  crf: number;
  preset: string;
  jobs: number;
  maxHeight: number;
  cookies?: string;
  cache?: string;
  json: boolean;
  quiet: boolean;
};

const DEFAULTS: Omit<Args, "command" | "input"> = {
  count: 3,
  length: "30",
  aspect: "9:16",
  frame: "blur",
  titles: [],
  titlePosition: "top",
  captions: true,
  subtitles: true,
  crf: 19,
  preset: "medium",
  jobs: defaultJobs(),
  maxHeight: 1080,
  json: false,
  quiet: false,
};

const VALUE_FLAGS: Record<string, keyof Args> = {
  "-n": "count",
  "--count": "count",
  "-d": "length",
  "--duration": "length",
  "-a": "aspect",
  "--aspect": "aspect",
  "--frame": "frame",
  "-o": "out",
  "--out": "out",
  "--name": "name",
  "--crf": "crf",
  "--preset": "preset",
  "--jobs": "jobs",
  "--max-height": "maxHeight",
  "--cookies": "cookies",
  "--cache": "cache",
  "--topic": "topic",
  "--title-pos": "titlePosition",
};

function parseArgs(argv: string[]): Args {
  const args: Args = { ...DEFAULTS, command: "clip" };
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];

    if (token === "-h" || token === "--help") {
      args.command = "help";
      continue;
    }
    if (token === "--json") {
      args.json = true;
      continue;
    }
    if (token === "--quiet" || token === "-q") {
      args.quiet = true;
      continue;
    }
    if (token === "--no-captions") {
      args.captions = false;
      continue;
    }
    if (token === "--no-subtitles") {
      args.subtitles = false;
      continue;
    }

    if (token === "--title" || token === "-t") {
      const value = argv[i + 1];
      if (value === undefined) throw new ClipError(`${token} needs a value`);
      i += 1;
      args.titles.push(...value.split("|").map((title) => title.trim()).filter(Boolean));
      continue;
    }

    const key = VALUE_FLAGS[token];
    if (key) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new ClipError(`${token} needs a value`);
      }
      i += 1;
      if (key === "count" || key === "crf" || key === "jobs" || key === "maxHeight") {
        const numeric = Number(value);
        if (!Number.isFinite(numeric) || numeric <= 0) {
          throw new ClipError(`${token} must be a positive number, got "${value}"`);
        }
        (args as any)[key] = numeric;
      } else {
        (args as any)[key] = value;
      }
      continue;
    }

    if (token.startsWith("-") && token !== "-") {
      throw new ClipError(`unknown option ${token} (see clip --help)`);
    }
    positional.push(token);
  }

  if (positional[0] === "analyze") {
    args.command = "analyze";
    positional.shift();
  } else if (positional[0] === "help") {
    args.command = "help";
    positional.shift();
  }

  args.input = positional[0];
  if (positional.length > 1) {
    throw new ClipError(`expected one link or file, got: ${positional.join(" ")}`);
  }

  if (!(args.aspect in FRAMES)) {
    throw new ClipError(`unknown --aspect "${args.aspect}", pick one of ${Object.keys(FRAMES).join(", ")}`);
  }
  if (args.count < 1 || args.count > 50) throw new ClipError("--count must be between 1 and 50");
  if (!["top", "bottom"].includes(args.titlePosition)) {
    throw new ClipError(`--title-pos must be "top" or "bottom"`);
  }
  if (!["blur", "crop"].includes(args.frame)) {
    throw new ClipError(`--frame must be "blur" (blurred cover) or "crop" (full-bleed)`);
  }
  if (args.jobs < 1 || args.jobs > 8) throw new ClipError("--jobs must be between 1 and 8");

  parseLengthSpec(args.length);

  return args;
}

const HELP = `clipper — turn any video into titled, platform-ready clips

  clip <link-or-file> [options]

It resolves the link, reads the audio and shot changes (and the captions, when
you describe a topic), picks the strongest non-overlapping moments, and renders
each one framed for the platform with an optional title burned in.

Options
  -n, --count <n>        how many clips to make, 1-50          (default 3)
  -d, --duration <len>   clip length: 30, 45s, 2m, or a range
                         such as 45-90 or 1m-3m                (default 30)

Every clip is chosen as a complete thought when the video has captions: it
opens on the start of a sentence and closes on the end of one. Audio is
measured twice (a true two-pass loudnorm) so the level is exact, not ridden.
  -t, --title <text>     title burned into the picture; repeat the
                         flag, or separate titles with | for one
                         title per clip
      --title-pos <pos>  top or bottom                          (default top)
      --topic <words>    what the clips should be about; the
                         captions are searched for these words
      --no-captions      skip the transcript and cut on audio and
                         picture alone
      --no-subtitles     do not burn captions into the picture
                         (on by default when the video has them)
  -a, --aspect <ratio>   9:16, 16:9, 1:1 or 4:5                 (default 9:16)
      --frame <mode>     blur (cover behind the picture) or
                         crop (full-bleed centre)              (default blur)
  -o, --out <dir>        where clips are written                (default ./outputs)
      --name <slug>      folder/file name                       (default from title)
      --crf <n>          x264 quality, lower is better          (default 19)
      --preset <name>    x264 preset: veryfast, fast, medium,
                         slow                                (default medium)
      --jobs <n>         clips rendered in parallel             (cores ÷ 4)
      --max-height <px>  download cap                           (default 1080)
      --cookies <file>   cookies.txt for private/age-gated links
      --cache <dir>      download cache (default: --cache, then
                         CLIPPER_CACHE, clipper.config.json, ./.cache)
      --json             print the manifest to stdout
  -q, --quiet            only errors and the final summary
  -h, --help

  clip analyze <link-or-file> [options]
      Show the moments it would pick, with their scores, and render nothing.

Examples
  clip "https://www.youtube.com/watch?v=7VY71v3oIN8" -n 5 -d 25
  clip "https://youtu.be/…" -t "How to make money day trading in 2026" \\
       --topic "day trading risk 2026" -d 45-90 -n 4
  clip analyze ./footage.mp4 -n 6
`;

function scoreBar(value: number): string {
  const filled = Math.round(Math.max(0, Math.min(1, value)) * 20);
  return `${"█".repeat(filled)}${"░".repeat(20 - filled)}`;
}

function reportCandidate(candidate: Candidate, rank: number): string {
  const detail = [
    `audio ${percent(candidate.parts.audio)}`,
    `hook ${percent(candidate.parts.hook)}`,
    `picture ${percent(candidate.parts.visual)}`,
  ];
  if (candidate.parts.relevance > 0) detail.unshift(`topic ${percent(candidate.parts.relevance)}`);

  return [
    `#${rank}`.padEnd(3),
    clockTime(candidate.start).padStart(7),
    formatSeconds(candidate.end - candidate.start).padStart(7),
    `${percent(Math.max(0, candidate.score))}`.padStart(5),
    scoreBar(Math.min(1, candidate.score)),
    detail.join(" · "),
  ].join("  ");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.command === "help" || !args.input) {
    process.stdout.write(HELP);
    if (!args.input && args.command !== "help") process.exitCode = 1;
    return;
  }

  const range = parseLengthSpec(args.length);
  const directories = resolveDirs(
    { cache: ".cache", out: "outputs" },
    { cache: args.cache, out: args.out },
  );
  if (!args.quiet) {
    for (const warning of directories.warnings) process.stderr.write(`  ${warning}\n`);
  }

  const settings: JobSettings = {
    input: args.input,
    count: args.count,
    range,
    aspect: args.aspect,
    frame: args.frame,
    titles: args.titles,
    titlePosition: args.titlePosition,
    topic: args.topic,
    captions: args.captions,
    subtitles: args.subtitles,
    crf: args.crf,
    preset: args.preset,
    jobs: args.jobs,
    maxHeight: args.maxHeight,
    cookies: args.cookies,
    cache: directories.cache,
    out: directories.out,
    name: args.name,
    analyzeOnly: args.command === "analyze",
  };

  let clearLine = false;
  const clear = () => {
    if (!clearLine) return;
    clearLine = false;
    process.stderr.write("\r\x1b[2K");
  };

  const emit = (event: JobEvent) => {
    if (args.quiet) return;

    if (event.type === "stage") {
      clear();
      process.stderr.write(`\n[${event.index}/${event.total}] ${event.label}\n`);
      return;
    }
    if (event.type === "log") {
      clear();
      process.stderr.write(`${event.message}\n`);
      return;
    }
    if (event.type === "candidates") {
      process.stderr.write("\n  rank    start   length  score  strength            detail\n");
      event.candidates.forEach((candidate, index) => {
        process.stderr.write(`  ${reportCandidate(candidate, index + 1)}\n`);
        if (candidate.reason) process.stderr.write(`        ${candidate.reason}\n`);
      });
      if (args.topic && !event.topicMatched) {
        process.stderr.write("\n  the captions did not cover the topic; falling back to audio and picture\n");
      }
      process.stderr.write("\n");
      return;
    }
    if (event.type === "progress" && args.jobs === 1) {
      const value = Math.round(event.fraction * 100);
      process.stderr.write(
        `\rclip ${String(event.index).padStart(2, "0")}: ${String(value).padStart(3)}%  ${scoreBar(event.fraction)}`,
      );
      clearLine = true;
    }
  };

  const result = await runJob(settings, emit);

  if (args.command === "analyze") {
    process.stdout.write(
      `\n${result.source.title}\n` +
        `${formatSeconds(result.info.duration)} · ${result.info.width}x${result.info.height} · ` +
        `${result.candidates.length} moment${result.candidates.length === 1 ? "" : "s"}\n`,
    );
    return;
  }

  if (args.json) {
    process.stdout.write(`${JSON.stringify(result.manifest, null, 2)}\n`);
    return;
  }

  const lines: string[] = [""];
  lines.push(`  ${result.source.title}`);
  lines.push(
    `  ${formatSeconds(result.info.duration)} source · ${args.aspect} ` +
      `(${FRAMES[args.aspect].join("x")}) · ${result.manifest.clips.length} clip` +
      `${result.manifest.clips.length === 1 ? "" : "s"}`,
  );
  lines.push("");
  for (const clip of result.manifest.clips) {
    lines.push(
      `  ${String(clip.index).padStart(2, "0")}  ${clockTime(clip.startSec).padStart(7)}  ` +
        `${clip.durationSec.toFixed(1).padStart(5)}s  ${percent(clip.score).padStart(4)}  ` +
        `${formatBytes(clip.bytes).padStart(7)}  ${clip.file.split("/").pop()}`,
    );
    if (clip.title) lines.push(`      “${clip.title}”`);
    if (clip.reason) lines.push(`      ${clip.reason}`);
  }
  lines.push("");
  lines.push(`  ${result.outputDir}`);
  lines.push(`  ${result.manifestPath}`);
  lines.push("");
  process.stdout.write(`${lines.join("\n")}\n`);
}

main().catch((error) => {
  if (error instanceof ClipError) {
    process.stderr.write(`\nerror: ${error.message}\n`);
    process.exitCode = 1;
    return;
  }
  process.stderr.write(`\nunexpected error: ${(error as Error)?.stack ?? error}\n`);
  process.exitCode = 1;
});
