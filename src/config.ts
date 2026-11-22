import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { PROJECT_ROOT } from "./tools.ts";

/**
 * Where downloads and renders live.
 *
 * A laptop fills up fast: one three-hour source and its merge can be 11 GB.
 * The order is explicit flag, then environment variable, then a machine-local
 * `clipper.config.json`, then the project folders. If the chosen drive is not
 * connected, the job falls back to the project instead of failing, and says so.
 */

export type ClipperConfig = { cache?: string; out?: string };

export type Directories = {
  cache: string;
  out: string;
  warnings: string[];
};

function absolute(value: string): string {
  return isAbsolute(value) ? value : resolve(PROJECT_ROOT, value);
}

export function loadConfig(): ClipperConfig {
  const path = resolve(PROJECT_ROOT, "clipper.config.json");
  if (!existsSync(path)) return {};
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return {
      cache: typeof data.cache === "string" && data.cache.trim() ? data.cache.trim() : undefined,
      out: typeof data.out === "string" && data.out.trim() ? data.out.trim() : undefined,
    };
  } catch {
    return {};
  }
}

/** A bare system folder is not a real destination: a missing volume resolves up to one. */
const SYSTEM_ROOTS = new Set(["/", "/Volumes", "/mnt", "/media", "/Users", "/home"]);

function usable(path: string): boolean {
  // On macOS an ejected drive leaves /Volumes/<name> gone; never treat /Volumes
  // itself as the destination.
  const volume = /^\/Volumes\/([^/]+)/.exec(path);
  if (volume && !existsSync(`/Volumes/${volume[1]}`)) return false;

  let dir = path;
  for (let depth = 0; depth < 16; depth += 1) {
    if (existsSync(dir)) {
      if (SYSTEM_ROOTS.has(dir)) return false;
      try {
        accessSync(dir, constants.W_OK);
        return true;
      } catch {
        return false;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  return false;
}

export function resolveDirs(
  defaults: { cache: string; out: string },
  overrides: { cache?: string; out?: string } = {},
): Directories {
  const config = loadConfig();
  const warnings: string[] = [];

  const choose = (name: "cache" | "out", fallback: string): string => {
    const env = name === "cache" ? process.env.CLIPPER_CACHE : process.env.CLIPPER_OUT;
    const candidate = overrides[name] ?? env ?? config[name];
    if (!candidate) return absolute(fallback);

    const path = absolute(candidate);
    if (usable(path)) return path;

    warnings.push(
      `${name} folder ${path} is not writable (is the drive connected?); using ${absolute(fallback)} instead`,
    );
    return absolute(fallback);
  };

  return { cache: choose("cache", defaults.cache), out: choose("out", defaults.out), warnings };
}
