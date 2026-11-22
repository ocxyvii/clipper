import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export class ClipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClipError";
  }
}

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Find a binary: explicit env override, then the bundled ./bin folder, then PATH.
 */
export function findTool(name: string, envVar: string): string {
  const override = process.env[envVar];
  if (override) {
    const path = resolve(override);
    if (!existsSync(path)) {
      throw new ClipError(`${envVar} points at ${path}, which does not exist`);
    }
    return path;
  }

  for (const dir of [join(PROJECT_ROOT, "bin"), join(resolve(PROJECT_ROOT, ".."), "bin")]) {
    const bundled = join(dir, name);
    if (isExecutable(bundled)) return bundled;
  }

  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }

  throw new ClipError(
    `could not find ${name}. Put it on PATH, drop it in ${join(PROJECT_ROOT, "bin")}, ` +
      `or set ${envVar}.`,
  );
}

export type RunResult = {
  code: number;
  stdout: Buffer;
  stderr: string;
};

export type RunHooks = {
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
};

function tail(text: string, lines: number): string {
  return text.trimEnd().split(/\r?\n/).slice(-lines).join("\n");
}

/**
 * Run a child process, streaming lines to optional hooks and buffering stdout.
 * Rejects with the tail of stderr on a non-zero exit.
 */
export function run(cmd: string, args: string[], hooks: RunHooks = {}): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let stderr = "";
    let stdoutRest = "";
    let stderrRest = "";

    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      if (!hooks.onStdoutLine) return;
      const text = stdoutRest + chunk.toString("utf8");
      const lines = text.split(/\r?\n/);
      stdoutRest = lines.pop() ?? "";
      for (const line of lines) hooks.onStdoutLine(line);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderr += text;
      if (stderr.length > 400_000) stderr = stderr.slice(-200_000);
      if (!hooks.onStderrLine) return;
      const buffered = stderrRest + text;
      const lines = buffered.split(/\r?\n/);
      stderrRest = lines.pop() ?? "";
      for (const line of lines) hooks.onStderrLine(line);
    });

    child.on("error", (error) => {
      reject(new ClipError(`failed to start ${cmd}: ${error.message}`));
    });

    child.on("close", (code) => {
      if (code === 0) {
        resolvePromise({ code, stdout: Buffer.concat(chunks), stderr });
        return;
      }
      const command = `${cmd.split("/").pop()} ${args.slice(0, 6).join(" ")}`;
      reject(new ClipError(`${command} exited with ${code}\n${tail(stderr, 15)}`));
    });
  });
}

export function formatSeconds(seconds: number): string {
  const safe = Math.max(0, seconds);
  if (safe < 60) return `${safe.toFixed(1)}s`;
  const minutes = Math.floor(safe / 60);
  const rest = safe - minutes * 60;
  return `${minutes}:${rest.toFixed(1).padStart(4, "0")}`;
}

export function clockTime(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${minutes}:${String(secs).padStart(2, "0")}`;
}

export function slugify(text: string, maxLength = 60): string {
  const slug = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/g, "");
  return slug || "clip";
}

export function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

/**
 * Read a length like "30", "90s", "1m", "1m30s" or a range like "45-90", "1m-3m".
 * A bare number is seconds. The result is clamped to a sane 3s..10min window.
 */
export function parseLengthSpec(spec: string): { min: number; max: number } {
  const raw = spec.trim().toLowerCase().replace(/\s+/g, "");

  const single = (part: string): number => {
    if (/^\d+(?:\.\d+)?$/.test(part)) return Number(part);
    const match = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(part);
    if (!match || (!match[1] && !match[2] && !match[3])) {
      throw new ClipError(`could not read "${part}" as a length; try 30, 45s, 2m or 45-90`);
    }
    return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  };

  const [first, second] = raw.split("-");
  if (!first) throw new ClipError(`"${spec}" is not a length`);
  const min = single(first);
  const max = second === undefined || second === "" ? min : single(second);

  if (!Number.isFinite(min) || !Number.isFinite(max) || min <= 0 || max <= 0) {
    throw new ClipError(`"${spec}" is not a length`);
  }
  if (max < min) throw new ClipError(`the length range "${spec}" ends before it starts`);

  return { min: Math.max(3, Math.min(600, min)), max: Math.max(3, Math.min(600, max)) };
}

/**
 * Escape a value that becomes part of an ffmpeg filtergraph (paths, mostly).
 */
export function escapeFilterValue(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/:/g, "\\:")
    .replace(/,/g, "\\,")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}
