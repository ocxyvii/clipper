import type { MediaInfo } from "./probe.ts";
import { ClipError, run } from "./tools.ts";

const SAMPLE_RATE = 8000;
export const HOP_SECONDS = 0.2;

/** How far before the first spoken word a clip may open, so the word is not clipped. */
const LEAD_IN = 0.18;
/** How far past the last spoken word a clip may close, so it does not cut the breath. */
const TAIL_ROOM = 0.22;

export type Energy = {
  hop: number;
  /** Normalized 0..1 loudness per hop. */
  values: number[];
  /** Loudness at the 95th percentile, used to normalize. */
  reference: number;
  silence: number;
};

export type SceneCut = { time: number; score: number };

/** One line of the video's captions, already cleaned and merged. */
export type Cue = { start: number; end: number; text: string };

export type DurationRange = { min: number; max: number };

/** A complete thought, assembled from one or more caption cues. */
export type Sentence = {
  start: number;
  end: number;
  text: string;
  words: string[];
  question: boolean;
  numbers: number;
  filler: boolean;
};

function mean(values: number[], from: number, to: number): number {
  const start = Math.max(0, Math.floor(from));
  const end = Math.min(values.length, Math.ceil(to));
  if (end <= start) return 0;
  let sum = 0;
  for (let i = start; i < end; i += 1) sum += values[i];
  return sum / (end - start);
}

export function windowEnergy(energy: Energy, start: number, end: number): number {
  return mean(energy.values, start / energy.hop, end / energy.hop);
}

/**
 * Decode the audio track to mono PCM and reduce it to a per-hop RMS envelope.
 */
export async function audioEnergy(ffmpeg: string, info: MediaInfo, log: (m: string) => void): Promise<Energy> {
  const hops = Math.max(1, Math.ceil(info.duration / HOP_SECONDS));

  if (!info.hasAudio) {
    log("no audio track: picking moments from the picture alone");
    return { hop: HOP_SECONDS, values: new Array(hops).fill(0), reference: 0, silence: 0 };
  }

  const { stdout } = await run(ffmpeg, [
    "-v",
    "error",
    "-i",
    info.path,
    "-map",
    "0:a:0",
    "-ac",
    "1",
    "-ar",
    String(SAMPLE_RATE),
    "-f",
    "s16le",
    "-",
  ]);

  const samples = new Int16Array(
    stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.byteLength),
  );

  const perHop = Math.round(SAMPLE_RATE * HOP_SECONDS);
  const rms: number[] = [];
  for (let offset = 0; offset < samples.length; offset += perHop) {
    const end = Math.min(samples.length, offset + perHop);
    let sum = 0;
    for (let i = offset; i < end; i += 1) {
      const value = samples[i] / 32768;
      sum += value * value;
    }
    rms.push(Math.sqrt(sum / Math.max(1, end - offset)));
  }

  while (rms.length < hops) rms.push(0);

  const sorted = [...rms].sort((a, b) => a - b);
  const reference = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] || 0;
  const values = rms.map((value) => (reference > 0 ? Math.min(1, value / reference) : 0));

  const silent = values.filter((value) => value < 0.12).length / values.length;
  if (silent > 0.97 && reference < 0.002) {
    log("the audio track is silent: picking moments from the picture alone");
  }

  return { hop: HOP_SECONDS, values, reference, silence: silent };
}

/**
 * Detect shot changes with ffmpeg's scene score, keeping the cut strength.
 */
export async function sceneCuts(ffmpeg: string, info: MediaInfo, log: (m: string) => void): Promise<SceneCut[]> {
  const threshold = 0.2;
  const graph = `select='gt(scene,${threshold})',metadata=print:file=-`;

  let stdout: string;
  try {
    const result = await run(ffmpeg, [
      "-hide_banner",
      "-nostats",
      "-i",
      info.path,
      "-an",
      "-vf",
      graph,
      "-f",
      "null",
      "-",
    ]);
    stdout = result.stdout.toString("utf8");
  } catch (error) {
    log(`shot detection failed, continuing without it: ${(error as Error).message.split("\n")[0]}`);
    return [];
  }

  const cuts: SceneCut[] = [];
  let currentTime = Number.NaN;

  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith("frame:")) {
      const match = /pts_time:([\d.]+)/.exec(line);
      currentTime = match ? Number(match[1]) : Number.NaN;
      continue;
    }
    if (line.startsWith("lavfi.scene_score=")) {
      const score = Number(line.slice("lavfi.scene_score=".length));
      if (Number.isFinite(currentTime) && Number.isFinite(score)) {
        cuts.push({ time: currentTime, score });
      }
    }
  }

  cuts.sort((a, b) => a.time - b.time);
  return cuts;
}

const STOPWORDS = new Set(
  (
    "a an the and or but if then than that this these those to of in on for with without from by at as " +
    "is are was were be been being it its i you your we our they their them he she his her how what why " +
    "when where who which do does did doing done make makes making made can could should would will shall " +
    "just about into over under more most very really new get gets got go goes going want wants need needs " +
    "best top video clip clips short shorts please some any all one two three also so not no yes up down out"
  ).split(" "),
);

const FILLER = /^(so|and|but|uh|um|erm|yeah|yep|okay|ok|well|like|right|now|then|anyway|basically|actually)\b/i;

function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** A cheap stemmer: enough to match trade/trading/traders and risks/risky. */
function stem(word: string): string {
  let value = word;
  if (value.length > 5 && value.endsWith("ing")) value = value.slice(0, -3);
  else if (value.length > 4 && value.endsWith("ies")) value = `${value.slice(0, -3)}y`;
  else if (value.length > 4 && value.endsWith("ed")) value = value.slice(0, -2);
  else if (value.length > 4 && value.endsWith("es")) value = value.slice(0, -2);
  else if (value.length > 3 && value.endsWith("s") && !value.endsWith("ss")) value = value.slice(0, -1);
  return value;
}

function tokenMatches(token: string, keyword: string): boolean {
  const a = stem(token);
  const b = stem(keyword);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return true;
  return false;
}

/**
 * Turn "how to make money day trading in 2026" into the words worth hunting for
 * in a transcript: unigrams plus the adjacent pairs that carry the meaning.
 */
export function topicKeywords(topic: string): string[] {
  const words = topic
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  const keywords: string[] = [];
  for (const word of words) {
    if (STOPWORDS.has(word)) continue;
    if (word.length < 3 && !/^\d+$/.test(word)) continue;
    if (!keywords.includes(word)) keywords.push(word);
  }

  for (let i = 0; i < words.length - 1; i += 1) {
    const a = words[i];
    const b = words[i + 1];
    if (STOPWORDS.has(a) || STOPWORDS.has(b)) continue;
    if (a.length < 3 || (b.length < 3 && !/^\d+$/.test(b))) continue;
    const phrase = `${a} ${b}`;
    if (!keywords.includes(phrase)) keywords.push(phrase);
  }

  // The bitmask below only has room for 32 tags; the best ones are at the front.
  return keywords.slice(0, 32);
}

export type CueStats = { cue: Cue; hits: number; mask: number };

function matchKeywords(cue: Cue, keywords: string[]): { hits: number; mask: number } {
  const text = cue.text.toLowerCase();
  const words = text.split(/[^a-z0-9]+/).filter(Boolean);
  let hits = 0;
  let mask = 0;

  for (let index = 0; index < keywords.length; index += 1) {
    const keyword = keywords[index];
    if (keyword.includes(" ")) {
      if (text.includes(keyword)) {
        hits += 1;
        mask |= 1 << index;
      }
      continue;
    }
    let count = 0;
    for (const word of words) {
      if (tokenMatches(normalizeWord(word), keyword)) count += 1;
    }
    if (count > 0) {
      hits += count;
      mask |= 1 << index;
    }
  }

  return { hits, mask };
}

function popcount(value: number): number {
  let count = 0;
  let bits = value;
  while (bits !== 0) {
    bits &= bits - 1;
    count += 1;
  }
  return count;
}

/**
 * Group caption cues into complete thoughts. A new sentence starts on a pause, a
 * terminal punctuation mark, or the transcript's own capitalisation.
 */
export function buildSentences(cues: Cue[]): Sentence[] {
  const sentences: Sentence[] = [];
  let parts: string[] = [];
  let start = 0;
  let end = 0;

  // Every transcript has its own rhythm: dense lyric cues sit back to back,
  // interview captions pause for breath. Break where this transcript pauses.
  const gaps: number[] = [];
  for (let index = 1; index < cues.length; index += 1) {
    const gap = cues[index].start - cues[index - 1].end;
    if (gap > 0.02) gaps.push(gap);
  }
  gaps.sort((a, b) => a - b);
  const medianGap = gaps.length > 0 ? gaps[Math.floor(gaps.length / 2)] : 0.4;
  const pauseBreak = Math.max(0.3, Math.min(0.8, medianGap * 2.2));

  const flush = () => {
    if (parts.length === 0) return;
    const text = parts.join(" ").replace(/\s+/g, " ").trim();
    parts = [];
    if (!text) return;
    const words = text.toLowerCase().split(/[^a-z0-9']+/).filter(Boolean);
    if (words.length === 0) return;
    sentences.push({
      start,
      end,
      text,
      words,
      question: /\?/.test(text),
      numbers: (text.match(/\d/g) ?? []).length,
      filler: FILLER.test(text),
    });
  };

  for (const cue of cues) {
    if (parts.length === 0) {
      start = cue.start;
      end = cue.end;
      parts.push(cue.text);
    } else if (cue.start - end > pauseBreak) {
      flush();
      start = cue.start;
      end = cue.end;
      parts.push(cue.text);
    } else {
      parts.push(cue.text);
      end = cue.end;
    }
    if (/[.!?…]$/.test(cue.text.trim())) flush();
  }
  flush();

  return sentences;
}

export type Candidate = {
  start: number;
  end: number;
  score: number;
  parts: {
    audio: number;
    hook: number;
    visual: number;
    activity: number;
    relevance: number;
  };
  cuts: number;
  /** Human-readable note on why this moment was kept. */
  reason: string;
  /** Complete sentences the clip covers. */
  sentences: number;
};

export type SelectOptions = {
  duration: number;
  range: DurationRange;
  count: number;
  energy: Energy;
  cuts: SceneCut[];
  cues?: Cue[];
  keywords?: string[];
};

function snapStart(start: number, cuts: SceneCut[], limit: number): number {
  let best = start;
  for (const cut of cuts) {
    if (cut.time > start + 0.4 || cut.time < start - limit) continue;
    if (best === start || cut.time > best) best = cut.time;
  }
  return best;
}

function snapEnd(end: number, cuts: SceneCut[], start: number, limit: number, duration: number): number {
  let best = end;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const cut of cuts) {
    if (cut.time < start + 4 || cut.time > duration - 0.5) continue;
    const distance = Math.abs(cut.time - end);
    if (distance > limit) continue;
    if (distance < bestDistance) {
      best = cut.time;
      bestDistance = distance;
    }
  }
  return best;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function collect(results: Candidate[], count: number): Candidate[] {
  results.sort((a, b) => b.score - a.score);

  const picked: Candidate[] = [];
  for (const candidate of results) {
    if (picked.some((other) => candidate.start < other.end + 0.6 && other.start < candidate.end + 0.6)) {
      continue;
    }
    picked.push(candidate);
    if (picked.length >= count) break;
  }

  return picked.sort((a, b) => a.start - b.start);
}

type WindowMetrics = {
  audio: number;
  hook: number;
  visual: number;
  activity: number;
  deadAir: number;
};

function measureWindow(
  options: SelectOptions,
  start: number,
  end: number,
  globalCutRate: number,
): WindowMetrics {
  const { energy, cuts } = options;
  const span = end - start;
  const slice = energy.values.slice(Math.floor(start / energy.hop), Math.ceil(end / energy.hop));
  const audio = mean(energy.values, start / energy.hop, end / energy.hop);
  const hook = mean(energy.values, start / energy.hop, (start + 3) / energy.hop);
  const activity = slice.length === 0 ? 0 : slice.filter((value) => value > 0.35).length / slice.length;

  const inside = cuts.filter((cut) => cut.time >= start && cut.time <= end);
  const cutRate = inside.length / Math.max(1, span / 10);
  const visual = Math.min(1, cutRate / globalCutRate / 1.8);

  const lead = mean(energy.values, start / energy.hop, (start + 1) / energy.hop);
  const tail = mean(energy.values, (end - 2) / energy.hop, end / energy.hop);
  const deadAir = Math.max(0, 0.28 - lead) + Math.max(0, 0.22 - tail);

  return { audio, hook, visual, activity, deadAir };
}

/* ─────────────────────────── transcript-aware selection ─────────────────────────── */

type CueUnit = Cue & { sentenceStart: boolean; sentenceEnd: boolean };

function buildUnits(cues: Cue[], sentences: Sentence[]): CueUnit[] {
  // Sentence boundaries land on cue timestamps, so compare at millisecond precision.
  const starts = new Set(sentences.map((sentence) => sentence.start.toFixed(2)));
  const ends = new Set(sentences.map((sentence) => sentence.end.toFixed(2)));
  return cues.map((cue) => ({
    ...cue,
    sentenceStart: starts.has(cue.start.toFixed(2)),
    sentenceEnd: ends.has(cue.end.toFixed(2)),
  }));
}

function selectFromTranscript(
  options: SelectOptions,
  sentences: Sentence[],
  cues: Cue[],
  keywords: string[],
  globalCutRate: number,
): Candidate[] {
  const { duration, range, count } = options;
  const units = buildUnits(cues, sentences);
  const stats = units.map((unit) => matchKeywords(unit, keywords));
  const hasTopic = keywords.length > 0 && stats.some((stat) => stat.hits > 0);
  const results: Candidate[] = [];

  // Which complete thought each cue belongs to, for judging the opening line.
  const sentenceOf: number[] = new Array(units.length).fill(0);
  {
    let sentenceIndex = 0;
    for (let index = 0; index < units.length; index += 1) {
      while (
        sentenceIndex < sentences.length - 1 &&
        sentences[sentenceIndex].end < units[index].start - 0.01
      ) {
        sentenceIndex += 1;
      }
      sentenceOf[index] = sentenceIndex;
    }
  }

  for (let from = 0; from < units.length; from += 1) {
    if (units[from].start > duration - range.min) break;

    let hits = 0;
    let mask = 0;
    let covered = 0;
    const opening = sentences[sentenceOf[from]] ?? sentences[0];

    for (let to = from; to < units.length; to += 1) {
      const rawSpan = units[to].end - units[from].start;
      if (rawSpan > range.max + 0.01) break;
      if (units[to].end > duration - 0.05) break;

      hits += stats[to].hits;
      mask |= stats[to].mask;
      if (units[to].sentenceEnd) covered += 1;

      if (rawSpan < range.min - 0.01) continue;

      const start = Math.max(0, units[from].start - LEAD_IN);
      const end = Math.min(duration, units[to].end + TAIL_ROOM);
      const span = end - start;
      if (span > range.max + 0.45) continue;

      const metrics = measureWindow(options, start, end, globalCutRate);

      let relevance = 0;
      if (hasTopic) {
        const coverage = popcount(mask) / keywords.length;
        const density = Math.min(1, hits / Math.max(2, span / 32));
        relevance = clamp01(0.62 * density + 0.38 * coverage);
        if (relevance < 0.06) continue;
      }

      const opensClean = units[from].sentenceStart;
      const closesClean = units[to].sentenceEnd;
      const boundary = (opensClean ? 1 : 0.5) + (closesClean ? 1 : 0.5);
      const boundaryScore = boundary / 2;

      let hookQuality = 0;
      if (opening?.question) hookQuality += 0.4;
      if ((opening?.numbers ?? 0) > 0) hookQuality += 0.2;
      if (hasTopic && sentenceOf[from] !== undefined) {
        const openingHits = units
          .slice(from, Math.min(units.length, from + 4))
          .reduce((sum, _unit, offset) => sum + (sentenceOf[from + offset] === sentenceOf[from] ? stats[from + offset].hits : 0), 0);
        if (openingHits > 0) hookQuality += 0.4;
      }
      if (opening?.filler) hookQuality -= 0.5;
      hookQuality = clamp01(hookQuality);

      const completeness =
        (0.6 + 0.4 * Math.min(1, covered / 3)) *
        ((opening?.words.length ?? 0) >= 4 ? 1 : 0.78);

      const score = hasTopic
        ? 0.26 * relevance +
          0.18 * metrics.audio +
          0.1 * metrics.hook +
          0.09 * metrics.visual +
          0.07 * metrics.activity +
          0.11 * hookQuality +
          0.09 * boundaryScore +
          0.1 * completeness -
          0.45 * metrics.deadAir
        : 0.3 * metrics.audio +
          0.16 * metrics.hook +
          0.14 * metrics.visual +
          0.12 * metrics.activity +
          0.1 * hookQuality +
          0.1 * boundaryScore +
          0.08 * completeness -
          0.5 * metrics.deadAir;

      const notes: string[] = [];
      if (hasTopic) notes.push(`${hits} topic hit${hits === 1 ? "" : "s"} · ${popcount(mask)} of ${keywords.length} terms`);
      if (opensClean && closesClean) notes.push("opens and closes on a whole thought");
      else if (opensClean) notes.push("opens on a new thought");
      else if (closesClean) notes.push("closes on a whole thought");
      if (covered > 0) notes.push(`${covered} complete sentence${covered === 1 ? "" : "s"}`);
      if (opening?.question) notes.push("opens on a question");
      else if ((opening?.numbers ?? 0) > 0) notes.push("opens with a concrete number");
      else if (hasTopic && hookQuality >= 0.4) notes.push("opens on the subject");
      if (metrics.audio > 0.72) notes.push("high energy");
      else if (metrics.audio < 0.3) notes.push("calm, low-energy passage");
      if (metrics.visual > 0.55) notes.push("visually busy");

      results.push({
        start,
        end,
        score,
        parts: {
          audio: metrics.audio,
          hook: metrics.hook,
          visual: metrics.visual,
          activity: metrics.activity,
          relevance,
        },
        cuts: options.cuts.filter((cut) => cut.time >= start && cut.time <= end).length,
        reason: notes.join(" · "),
        sentences: covered,
      });
    }
  }

  return collect(results, count);
}

/* ─────────────────────────── waveform selection (music, no speech) ─────────────────────────── */

function selectFromEnergy(
  options: SelectOptions,
  cueStats: CueStats[],
  keywords: string[],
  globalCutRate: number,
): Candidate[] {
  const { duration, range, count } = options;
  const hasTopic = keywords.length > 0 && cueStats.some((stat) => stat.hits > 0);
  const step = Math.max(options.energy.hop, 0.5);
  const results: Candidate[] = [];

  const lengths =
    range.max > range.min
      ? [...new Set([range.min, Math.round((range.min + range.max) / 2), range.max])]
      : [range.min];

  for (let start = 0; start <= duration - range.min + 1e-6; start += step) {
    for (const length of lengths) {
      const end = Math.min(duration, start + length);
      const span = end - start;
      if (span < range.min - 0.01) continue;

      const metrics = measureWindow(options, start, end, globalCutRate);

      let relevance = 0;
      if (hasTopic) {
        let hits = 0;
        let mask = 0;
        for (const stat of cueStats) {
          if (stat.cue.end <= start || stat.cue.start >= end) continue;
          hits += stat.hits;
          mask |= stat.mask;
        }
        const coverage = popcount(mask) / keywords.length;
        const density = Math.min(1, hits / Math.max(2, span / 32));
        relevance = clamp01(0.62 * density + 0.38 * coverage);
        if (relevance < 0.06) continue;
      }

      const score = hasTopic
        ? 0.3 * metrics.audio +
          0.13 * metrics.hook +
          0.13 * metrics.visual +
          0.12 * metrics.activity +
          0.32 * relevance -
          0.6 * metrics.deadAir
        : 0.42 * metrics.audio +
          0.2 * metrics.hook +
          0.2 * metrics.visual +
          0.18 * metrics.activity -
          0.6 * metrics.deadAir;

      const notes: string[] = [];
      if (hasTopic) notes.push("matches the subject");
      if (metrics.audio > 0.7) notes.push("loudest stretch");
      if (metrics.visual > 0.55) notes.push("fast cutting");
      if (notes.length === 0) notes.push("steady, clean stretch");

      results.push({
        start,
        end,
        score,
        parts: {
          audio: metrics.audio,
          hook: metrics.hook,
          visual: metrics.visual,
          activity: metrics.activity,
          relevance,
        },
        cuts: options.cuts.filter((cut) => cut.time >= start && cut.time <= end).length,
        reason: notes.join(" · "),
        sentences: 0,
      });
    }
  }

  return collect(results, count);
}

/**
 * Pick the moments. With captions, candidates are measured against phrase and
 * sentence boundaries so clips open on a thought and close on one; without them,
 * the loudness/rhythm grid does the work. Either way the strongest
 * non-overlapping moments win.
 */
export function selectCandidates(options: SelectOptions): Candidate[] {
  const { duration, range, count, cues } = options;
  const keywords = options.keywords ?? [];

  if (duration - range.min <= 0) {
    throw new ClipError(
      `the source is ${duration.toFixed(1)}s, shorter than the ${range.min}s clip length; pass a smaller --duration`,
    );
  }

  const cueStats = (cues ?? []).map((cue) => ({ cue, ...matchKeywords(cue, keywords) }));
  const globalCutRate = Math.max(0.25, options.cuts.length / Math.max(1, duration / 10));
  const sentences = buildSentences(cues ?? []);

  let picked: Candidate[];
  if (cues && cues.length > 1 && sentences.length > 0) {
    picked = selectFromTranscript(options, sentences, cues, keywords, globalCutRate);
    // An odd transcript can leave no window inside the requested length.
    if (picked.length === 0) picked = selectFromEnergy(options, cueStats, keywords, globalCutRate);
  } else {
    picked = selectFromEnergy(options, cueStats, keywords, globalCutRate);
  }

  // Snap to shots only for the waveform path: transcript cuts are already intentional.
  if (!cues || cues.length <= 1 || sentences.length === 0) {
    picked = picked.map((candidate) => {
      const start = Math.max(0, Math.min(duration - range.min, snapStart(candidate.start, options.cuts, 3)));
      const snappedEnd = snapEnd(candidate.end, options.cuts, start, 2.2, duration);
      const end = Math.max(start + range.min, Math.min(duration, snappedEnd));
      return { ...candidate, start, end };
    });
  }

  return picked
    .filter((candidate) => candidate.end - candidate.start >= Math.min(range.min, 3))
    .sort((a, b) => a.start - b.start)
    .slice(0, count);
}
