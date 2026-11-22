import { ClipError, run } from "./tools.ts";

export type MediaInfo = {
  path: string;
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  bitrate: number;
  /** True for top/bottom field order (broadcast, older camcorders). */
  interlaced: boolean;
};

function parseFps(value: string | undefined): number {
  if (!value) return 0;
  if (value.includes("/")) {
    const [num, den] = value.split("/").map(Number);
    if (!num || !den) return 0;
    return num / den;
  }
  return Number(value) || 0;
}

export async function probe(ffprobe: string, file: string): Promise<MediaInfo> {
  const { stdout } = await run(ffprobe, [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    file,
  ]);

  let data: any;
  try {
    data = JSON.parse(stdout.toString("utf8"));
  } catch {
    throw new ClipError(`could not read media info for ${file}`);
  }

  const streams: any[] = Array.isArray(data.streams) ? data.streams : [];
  const video = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const audio = streams.find((s) => s.codec_type === "audio");

  if (!video) {
    throw new ClipError(`${file} has no video stream`);
  }

  const duration = Number(data.format?.duration ?? video.duration ?? 0);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new ClipError(`could not read the duration of ${file}`);
  }

  // ffprobe reports "progressive", "unknown" or a field order such as "tt".
  const fieldOrder = String(video.field_order ?? "unknown").toLowerCase();

  return {
    path: file,
    duration,
    width: Number(video.width ?? 0),
    height: Number(video.height ?? 0),
    fps: parseFps(video.avg_frame_rate) || parseFps(video.r_frame_rate) || 30,
    hasAudio: Boolean(audio),
    bitrate: Number(data.format?.bit_rate ?? 0),
    interlaced: ["tt", "bb", "tb", "bt"].includes(fieldOrder),
  };
}
