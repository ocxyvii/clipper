#!/usr/bin/env node
/**
 * clipper studio — a local web app around the clipper pipeline.
 *
 * Dependency-free: node:http serves the UI, streams job events over SSE and
 * sends rendered clips with range support so the browser can scrub them.
 */
import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname, join, resolve, sep } from "node:path";
import { resolveDirs } from "./config.ts";
import { runJob } from "./pipeline.ts";
import type { JobEvent, JobSettings, Manifest } from "./pipeline.ts";
import { ClipError, PROJECT_ROOT, findTool, parseLengthSpec } from "./tools.ts";

type JobStatus = "queued" | "running" | "done" | "error";

type Job = {
  id: string;
  createdAt: string;
  status: JobStatus;
  settings: JobSettings;
  events: JobEvent[];
  manifest?: Manifest;
  outputDir?: string;
  error?: string;
  streams: Set<ServerResponse>;
};

const WEB_ROOT = resolve(PROJECT_ROOT, "web");

/** Read `--flag value` from the arguments, ignoring a missing or flag-like value. */
function flagValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  return value && !value.startsWith("-") ? value : undefined;
}

const directories = resolveDirs(
  { cache: join(PROJECT_ROOT, ".cache"), out: join(PROJECT_ROOT, "outputs") },
  {
    cache: flagValue(process.argv.slice(2), "--cache"),
    out: flagValue(process.argv.slice(2), "--out"),
  },
);
const OUTPUT_ROOT = directories.out;
const CACHE_ROOT = directories.cache;
for (const warning of directories.warnings) process.stderr.write(`clipper: ${warning}\n`);
const MAX_BODY = 256 * 1024;
const MAX_JOBS = 60;

const jobs = new Map<string, Job>();
const queue: Job[] = [];
let running = false;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function fail(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message });
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new ClipError("request body too large");
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ClipError("the request body was not valid JSON");
  }
}

function clamp(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function jobSummary(job: Job) {
  return {
    id: job.id,
    createdAt: job.createdAt,
    status: job.status,
    title: job.manifest?.source.title ?? job.settings.input,
    clips: job.manifest?.clips.length ?? 0,
    error: job.error ?? null,
  };
}

function broadcast(job: Job, payload: unknown): void {
  const chunk = `data: ${JSON.stringify(payload)}\n\n`;
  for (const stream of job.streams) {
    try {
      stream.write(chunk);
    } catch {
      job.streams.delete(stream);
    }
  }
}

function push(job: Job, event: JobEvent): void {
  job.events.push(event);
  if (job.events.length > 400) job.events.splice(0, job.events.length - 400);
  broadcast(job, event);
}

function normalizeSettings(body: any): JobSettings {
  const input = typeof body.input === "string" ? body.input.trim() : "";
  if (!input) throw new ClipError("paste a video link or a local file path first");

  let range: { min: number; max: number };
  if (body.minSeconds !== undefined || body.maxSeconds !== undefined) {
    const min = Number(body.minSeconds);
    const max = Number(body.maxSeconds ?? body.minSeconds);
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      throw new ClipError("clip length must be numbers of seconds");
    }
    range = {
      min: clamp(Math.min(min, max), 3, 600, 30),
      max: clamp(Math.max(min, max), 3, 600, 30),
    };
  } else {
    range = parseLengthSpec(String(body.duration ?? "30"));
  }

  const aspect = ["9:16", "16:9", "1:1", "4:5"].includes(body.aspect) ? body.aspect : "9:16";
  const frame = body.frame === "crop" ? "crop" : "blur";
  const titles = (Array.isArray(body.titles) ? body.titles : String(body.title ?? "").split("|"))
    .map((title: unknown) => (typeof title === "string" ? title.trim() : ""))
    .filter((title: string) => title.length > 0)
    .slice(0, 20);

  const cookies = typeof body.cookies === "string" && body.cookies.trim() ? body.cookies.trim() : undefined;

  const PRESETS = ["veryfast", "fast", "medium", "slow"];

  return {
    input,
    count: Math.round(clamp(Number(body.count ?? 3), 1, 50, 3)),
    range,
    aspect,
    frame,
    titles,
    titlePosition: body.titlePosition === "bottom" ? "bottom" : "top",
    topic: typeof body.topic === "string" && body.topic.trim() ? body.topic.trim() : undefined,
    captions: body.captions !== false,
    subtitles: body.subtitles !== false,
    crf: Math.round(clamp(Number(body.crf ?? 19), 10, 32, 19)),
    preset: PRESETS.includes(body.preset) ? body.preset : "medium",
    // One render at a time keeps the machine responsive and the encodes honest.
    jobs: 1,
    maxHeight: Math.round(clamp(Number(body.maxHeight ?? 1080), 480, 2160, 1080)),
    cookies,
    cache: CACHE_ROOT,
    out: OUTPUT_ROOT,
  };
}

function enqueue(job: Job): void {
  queue.push(job);
  broadcast(job, { type: "queued", position: queue.length });
  void pump();
}

async function pump(): Promise<void> {
  if (running) return;
  const job = queue.shift();
  if (!job) return;

  running = true;
  job.status = "running";
  broadcast(job, { type: "status", status: "running" });

  try {
    const result = await runJob(job.settings, (event) => push(job, event));
    job.status = "done";
    job.manifest = result.manifest;
    job.outputDir = result.outputDir;
    broadcast(job, { type: "done", manifest: result.manifest, outputDir: result.outputDir });
  } catch (error) {
    job.status = "error";
    job.error =
      error instanceof ClipError ? error.message : ((error as Error)?.message ?? String(error));
    broadcast(job, { type: "failed", message: job.error });
  } finally {
    running = false;
    setImmediate(() => void pump());
  }
}

function streamEvents(req: IncomingMessage, res: ServerResponse, job: Job): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(
    `data: ${JSON.stringify({
      type: "snapshot",
      status: job.status,
      error: job.error ?? null,
      events: job.events,
      manifest: job.manifest ?? null,
      outputDir: job.outputDir ?? null,
    })}\n\n`,
  );

  job.streams.add(res);
  const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 15_000);

  const cleanup = () => {
    clearInterval(heartbeat);
    job.streams.delete(res);
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
}

function serveFile(req: IncomingMessage, res: ServerResponse, file: string, download: boolean): void {
  let stat;
  try {
    stat = statSync(file);
    if (!stat.isFile()) throw new Error("not a file");
  } catch {
    fail(res, 404, "file not found");
    return;
  }

  const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
  const headers: Record<string, string> = {
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Cache-Control": download ? "no-store" : "public, max-age=60",
  };
  if (download) {
    headers["Content-Disposition"] = `attachment; filename="${basename(file)}"`;
  }

  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
      if (Number.isNaN(start) || start >= stat.size || end < start) {
        res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        ...headers,
        "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        "Content-Length": String(end - start + 1),
      });
      createReadStream(file, { start, end }).pipe(res);
      return;
    }
  }

  res.writeHead(200, { ...headers, "Content-Length": String(stat.size) });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(file).pipe(res);
}

function clipPath(job: Job, name: string): string | null {
  if (!job.outputDir || !job.manifest) return null;
  const safe = basename(name);
  const clip = job.manifest.clips.find((entry) => basename(entry.file) === safe);
  if (!clip) return null;
  const file = resolve(job.outputDir, safe);
  if (!file.startsWith(job.outputDir + sep)) return null;
  if (!existsSync(file)) return null;
  return file;
}

function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): void {
  const relative = pathname === "/" ? "index.html" : decodeURIComponent(pathname.replace(/^\/+/, ""));
  const file = resolve(WEB_ROOT, relative);
  if (!file.startsWith(WEB_ROOT + sep) && file !== WEB_ROOT) {
    fail(res, 403, "forbidden");
    return;
  }
  serveFile(req, res, file, false);
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const pathname = url.pathname;

  if (pathname === "/api/health") {
    const tools: Record<string, string | null> = {};
    for (const [name, env] of [
      ["ffmpeg", "FFMPEG"],
      ["ffprobe", "FFPROBE"],
      ["yt-dlp", "YTDLP"],
    ] as const) {
      try {
        tools[name] = findTool(name, env);
      } catch {
        tools[name] = null;
      }
    }
    sendJson(res, 200, {
      ok: Boolean(tools.ffmpeg && tools.ffprobe),
      tools,
      cache: CACHE_ROOT,
      out: OUTPUT_ROOT,
    });
    return;
  }

  if (pathname === "/api/jobs" && req.method === "GET") {
    sendJson(
      res,
      200,
      [...jobs.values()]
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .slice(0, 12)
        .map(jobSummary),
    );
    return;
  }

  if (pathname === "/api/jobs" && req.method === "POST") {
    const body = await readJson(req);
    const settings = normalizeSettings(body);
    const job: Job = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      status: "queued",
      settings,
      events: [],
      streams: new Set(),
    };

    jobs.set(job.id, job);
    while (jobs.size > MAX_JOBS) {
      const oldest = jobs.keys().next().value as string | undefined;
      if (!oldest) break;
      const stale = jobs.get(oldest);
      if (stale && (stale.status === "running" || stale.status === "queued")) break;
      jobs.delete(oldest);
    }

    enqueue(job);
    sendJson(res, 202, { ...jobSummary(job), position: queue.length });
    return;
  }

  const match = /^\/api\/jobs\/([0-9a-f-]{36})(?:\/(events|clips|download)(?:\/([^/]+))?)?$/.exec(pathname);
  if (match) {
    const job = jobs.get(match[1]);
    if (!job) {
      fail(res, 404, "job not found");
      return;
    }
    const [, , action, name] = match;

    if (!action) {
      sendJson(res, 200, {
        ...jobSummary(job),
        settings: job.settings,
        events: job.events,
        manifest: job.manifest ?? null,
        outputDir: job.outputDir ?? null,
      });
      return;
    }

    if (action === "events") {
      streamEvents(req, res, job);
      return;
    }

    if (action === "clips" || action === "download") {
      const file = clipPath(job, name);
      if (!file) {
        fail(res, 404, "clip not found");
        return;
      }
      serveFile(req, res, file, action === "download");
      return;
    }
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    fail(res, 405, "method not allowed");
    return;
  }

  serveStatic(req, res, pathname);
}

function parsePort(argv: string[]): number {
  const raw = flagValue(argv, "--port") ?? process.env.PORT;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 4321;
}

function listen(server: ReturnType<typeof createServer>, port: number, attempts = 0): void {
  server.once("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE" && attempts < 10) {
      listen(server, port + 1, attempts + 1);
      return;
    }
    process.stderr.write(`clipper studio could not start: ${error.message}\n`);
    process.exitCode = 1;
  });

  server.listen(port, "127.0.0.1", () => {
    const tools = ["ffmpeg", "ffprobe", "yt-dlp"].map((name) => {
      try {
        findTool(name, name === "yt-dlp" ? "YTDLP" : name.toUpperCase());
        return `${name} ✓`;
      } catch {
        return `${name} ✗`;
      }
    });
    process.stdout.write(
      `\n  clipper studio\n  http://localhost:${port}\n  ${tools.join("   ")}\n\n` +
        `  Local only.\n  Downloads: ${CACHE_ROOT}\n  Clips:     ${OUTPUT_ROOT}\n\n`,
    );
  });
}

const server = createServer((req, res) => {
  handle(req, res).catch((error) => {
    const message = error instanceof ClipError ? error.message : String((error as Error)?.message ?? error);
    if (!res.headersSent) fail(res, 400, message);
    else res.end();
  });
});

const port = parsePort(process.argv.slice(2));
server.keepAliveTimeout = 65_000;
listen(server, port);
