import type { Cue } from "./analyze.ts";

/**
 * Word-timed captions, burned in.
 *
 * Captions are where a clip reads as *edited* rather than cut. The transcript
 * gives us cue-level timing; speech inside a cue is close enough to even that
 * splitting each cue by syllable weight lands every word on the frame a viewer
 * expects. Words are grouped into short chunks and the current word is
 * highlighted, which is the look the strongest short-form accounts use.
 */

export type CaptionWord = { start: number; end: number; text: string };
export type CaptionChunk = CaptionWord[];

const SENTENCE_END = /[.!?…]["')\]]?$/;
const HIGHLIGHT = "&H0000D6FF"; // warm yellow, ASS is BGR
const WHITE = "&H00FFFFFF";

/** Text that libass would otherwise read as markup. */
function assText(text: string): string {
  return text.replace(/\\/g, "/").replace(/[{}]/g, "").trim();
}

function assTime(seconds: number): string {
  const total = Math.max(0, seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total - hours * 3600 - minutes * 60;
  return `${hours}:${String(minutes).padStart(2, "0")}:${rest.toFixed(2).padStart(5, "0")}`;
}

/**
 * Split the cues that overlap a clip into words, with times relative to the
 * clip's first frame. Each cue's duration is shared out by syllable weight, so
 * "extraordinary" holds the screen longer than "and".
 */
export function captionWords(cues: Cue[], from: number, to: number): CaptionWord[] {
  const words: CaptionWord[] = [];

  for (const cue of cues) {
    if (cue.end <= from || cue.start >= to) continue;

    const text = cue.text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const parts = text.split(" ").filter(Boolean);
    if (parts.length === 0) continue;

    const weights = parts.map((part) => Math.max(1, part.replace(/[^\p{L}\p{N}]/gu, "").length));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    const span = Math.max(0.05, cue.end - cue.start);

    let cursor = cue.start;
    parts.forEach((part, index) => {
      const share = (weights[index] / totalWeight) * span;
      const start = cursor;
      const end = index === parts.length - 1 ? cue.end : cursor + share;
      cursor = end;

      // Judge the word by its midpoint, so one straddling the cut is kept and
      // the rest of a partially-overlapping cue is not squeezed into the clip.
      const midpoint = (start + end) / 2;
      if (midpoint < from || midpoint >= to) return;

      const clampedStart = Math.max(0, start - from);
      const clampedEnd = Math.min(to - from, Math.max(0.02, end - from));
      if (clampedEnd - clampedStart <= 0.005) return;
      words.push({ start: clampedStart, end: clampedEnd, text: part });
    });
  }

  words.sort((a, b) => a.start - b.start);

  // Keep every word start inside its predecessor's end, so no two events overlap.
  for (let index = 1; index < words.length; index += 1) {
    if (words[index].start < words[index - 1].end) {
      words[index - 1].end = words[index].start;
    }
  }

  return words.filter((word) => word.end > word.start);
}

/**
 * Group words into captions of at most `maxWords` and `maxChars`, always
 * breaking after a full stop — a caption that straddles two sentences reads as
 * a mistake.
 */
export function chunkWords(
  words: CaptionWord[],
  maxWords = 3,
  maxChars = 18,
): CaptionChunk[] {
  const chunks: CaptionChunk[] = [];
  let current: CaptionWord[] = [];
  let chars = 0;

  const flush = () => {
    if (current.length > 0) chunks.push(current);
    current = [];
    chars = 0;
  };

  for (const word of words) {
    const extra = word.text.length + (current.length > 0 ? 1 : 0);
    if (current.length > 0 && (current.length >= maxWords || chars + extra > maxChars)) {
      flush();
    }
    current.push(word);
    chars += word.text.length + (current.length > 1 ? 1 : 0);
    if (SENTENCE_END.test(word.text)) flush();
  }
  flush();

  // A lone trailing word reads as an accident; fold it into the previous line.
  if (chunks.length >= 2) {
    const last = chunks[chunks.length - 1];
    const previous = chunks[chunks.length - 2];
    if (last.length === 1 && previous.length < maxWords + 1) {
      previous.push(...last);
      chunks.pop();
    }
  }

  return chunks;
}

export type CaptionOptions = {
  width: number;
  height: number;
  /** Pixels from the bottom of the frame to the caption baseline box. */
  marginV?: number;
  fontSize?: number;
  /** Colour of the spoken word, `&HBBGGRR`. */
  highlight?: string;
};

/**
 * Render the chunks to an ASS script. One event per word keeps the highlight
 * exact: the same line is drawn, with only the active word in accent colour, so
 * the text does not jump between words.
 */
export function buildAss(chunks: CaptionChunk[], options: CaptionOptions): string {
  const { width, height } = options;
  const fontSize = options.fontSize ?? Math.round(Math.min(width, height) * 0.064);
  const marginV = options.marginV ?? Math.round(height * (height > width ? 0.16 : 0.085));
  const highlight = options.highlight ?? HIGHLIGHT;
  const outline = Math.max(3, Math.round(fontSize * 0.075));
  const shadow = Math.max(1, Math.round(fontSize * 0.03));

  const header = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    "YCbCr Matrix: TV.709",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, " +
      "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, " +
      "Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Caption,Arial,${fontSize},${WHITE},${WHITE},&H00000000,&H80000000,-1,0,0,0,100,100,0,0,` +
      `1,${outline},${shadow},2,60,60,${marginV},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];

  const events: string[] = [];

  for (const chunk of chunks) {
    if (chunk.length === 0) continue;
    const chunkStart = chunk[0].start;
    const chunkEnd = chunk[chunk.length - 1].end;
    if (chunkEnd <= chunkStart) continue;

    for (let index = 0; index < chunk.length; index += 1) {
      const start = index === 0 ? chunkStart : chunk[index].start;
      const end = index === chunk.length - 1 ? chunkEnd : chunk[index + 1].start;
      if (end - start <= 0.01) continue;

      const line = chunk
        .map((word, wordIndex) => {
          const text = assText(word.text);
          if (!text) return "";
          return wordIndex === index
            ? `{\\1c${highlight}&}${text}{\\1c${WHITE}&}`
            : text;
        })
        .filter(Boolean)
        .join(" ");

      if (!line) continue;
      events.push(
        `Dialogue: 0,${assTime(start)},${assTime(end)},Caption,,0,0,0,,${line}`,
      );
    }
  }

  return `${header.join("\n")}\n${events.join("\n")}\n`;
}
