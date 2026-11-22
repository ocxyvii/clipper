#!/usr/bin/env node
/**
 * A/V sync check.
 *
 * Builds a source with a one-frame white flash and a 50 ms 1 kHz beep on the
 * same instant, renders a clip that starts mid-GOP, then measures where the
 * flash and the beep landed in the encoded file. Anything inside one frame is a
 * pass; the report prints the real numbers.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { renderClip } from "../src/render.ts";
import { PROJECT_ROOT, findTool, run } from "../src/tools.ts";

const ffmpeg = findTool("ffmpeg", "FFMPEG");
const dir = join(PROJECT_ROOT, "outputs", ".sync-check");
await mkdir(dir, { recursive: true });

const source = join(dir, "source.mov");
const output = join(dir, "clip.mp4");
const MARK = 5;
const START = 3;
const LENGTH = 8;
const FPS = 30;

console.log("building a marker source (flash + beep on the same frame)…");
await run(ffmpeg, [
  "-y",
  "-v",
  "error",
  "-f",
  "lavfi",
  "-i",
  `color=c=0x101010:s=640x360:r=${FPS}:d=20`,
  "-f",
  "lavfi",
  "-i",
  `aevalsrc=exprs='0.6*sin(2*PI*1000*t)*between(t,5,5.05)':s=48000:d=20`,
  "-vf",
  `drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='between(t,5,5.034)'`,
  "-c:v",
  "libx264",
  "-pix_fmt",
  "yuv420p",
  "-crf",
  "18",
  "-c:a",
  "pcm_s16le",
  "-t",
  "20",
  source,
]);

console.log(`rendering a ${LENGTH}s clip from ${START}s…`);
await renderClip(
  {
    ffmpeg,
    input: source,
    output,
    start: START,
    duration: LENGTH,
    aspect: "9:16",
    crf: 20,
    preset: "veryfast",
    hasAudio: true,
    crop: null,
    title: null,
  },
  { path: source, duration: 20, width: 640, height: 360, fps: FPS, hasAudio: true, bitrate: 0 },
);

// Video: walk signalstats metadata and take the first bright frame.
const { stdout: stats } = await run(ffmpeg, [
  "-hide_banner",
  "-nostats",
  "-i",
  output,
  "-an",
  "-vf",
  "signalstats,metadata=print:file=-",
  "-f",
  "null",
  "-",
]);
let pendingTime = Number.NaN;
let flashTime = Number.NaN;
for (const line of stats.toString("utf8").split(/\r?\n/)) {
  const time = /pts_time:([\d.]+)/.exec(line);
  if (time) pendingTime = Number(time[1]);
  const ymax = /lavfi\.signalstats\.YMAX=([\d.]+)/.exec(line);
  if (ymax && Number(ymax[1]) > 200 && !Number.isFinite(flashTime)) flashTime = pendingTime;
}

// Audio: first sample above the noise floor.
const { stdout: pcm } = await run(ffmpeg, [
  "-v",
  "error",
  "-i",
  output,
  "-map",
  "0:a:0",
  "-ac",
  "1",
  "-ar",
  "48000",
  "-f",
  "s16le",
  "-",
]);
const samples = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength));
let beepSample = -1;
for (let i = 24000; i < samples.length; i += 1) {
  if (Math.abs(samples[i]) > 8000) {
    beepSample = i;
    break;
  }
}
const beepTime = beepSample / 48000;

const expected = MARK - START;
const offsetMs = (beepTime - flashTime) * 1000;
const frameMs = 1000 / FPS;

console.log("");
console.log(`  flash frame at   ${flashTime.toFixed(3)}s`);
console.log(`  beep onset at    ${beepTime.toFixed(3)}s`);
console.log(`  expected both at ${expected.toFixed(3)}s`);
console.log(`  offset           ${offsetMs.toFixed(1)} ms  (one frame = ${frameMs.toFixed(1)} ms)`);
console.log("");

if (!Number.isFinite(flashTime) || !Number.isFinite(beepTime)) {
  console.error("FAIL: could not find the flash or the beep in the output");
  process.exit(1);
}
if (Math.abs(beepTime - expected) > 0.05) {
  console.error("FAIL: the audio did not land where the picture did");
  process.exit(1);
}
if (Math.abs(offsetMs) > frameMs) {
  console.error("FAIL: picture and sound are more than a frame apart");
  process.exit(1);
}

console.log("PASS: picture and sound are within one frame.");
