import assert from "node:assert/strict";
import test from "node:test";
import { buildSentences, selectCandidates } from "../src/analyze.ts";

// The cutter widens a cue-boundary window by these margins so the first and last
// word are never clipped (LEAD_IN / TAIL_ROOM in src/analyze.ts).
const LEAD_IN = 0.18;
const TAIL_ROOM = 0.22;
const MARGINS = LEAD_IN + TAIL_ROOM;
// Windows are measured between cue timestamps with a 10ms tolerance, so a clip
// may close that much past the requested maximum before the margins are added.
const CUE_TOLERANCE = 0.01;

const cue = (start, end, text) => ({ start, end, text });

/**
 * A synthetic loudness envelope: every hop at `level`, or at a value drawn from
 * `level()` for a varied track. `reference` and `silence` are not read by
 * selectCandidates; they only complete the Energy shape.
 */
function energyTrack(duration, level = 0.8, hop = 0.2) {
  const samples = Math.max(1, Math.ceil(duration / hop));
  const values = Array.from({ length: samples }, () => (typeof level === "function" ? level() : level));
  return { hop, values, reference: 0.8, silence: 0 };
}

/** Compare clip times, which are arithmetic on floating-point cue timestamps. */
function assertNear(actual, expected, what, tolerance = 1e-6) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${what}: expected ${expected.toFixed(3)}s, got ${actual.toFixed(3)}s`,
  );
}

/**
 * Run the transcript-aware selector on `cues` with steady, unremarkable audio and
 * no shot changes, so only the transcript terms can move the score.
 */
function selectFrom(cues, { duration = 40, min = 6, max = min, count = 2 } = {}) {
  return selectCandidates({
    duration,
    range: { min, max },
    count,
    energy: energyTrack(duration),
    cuts: [],
    cues,
  });
}

/* ───────────────────────────── buildSentences ───────────────────────────── */

test("buildSentences keeps dense, unpunctuated cues in one thought", () => {
  // Lyric-style cueing: gaps of 0.1–0.2s are rhythm, not sentence ends. The
  // adaptive threshold clamps to its 0.3s floor here, so nothing splits.
  const sentences = buildSentences([
    cue(0, 1, "one two"),
    cue(1.1, 2, "three four"),
    cue(2.1, 3, "five six"),
    cue(3.2, 4, "seven eight"),
  ]);

  assert.equal(sentences.length, 1, "0.1–0.2s gaps must not split a sentence");
  assert.equal(sentences[0].start, 0);
  assert.equal(sentences[0].end, 4);
  assert.equal(sentences[0].text, "one two three four five six seven eight");
});

test("buildSentences breaks on a pause sized to the transcript's own rhythm", () => {
  // Gaps are 0.5, 0.7, 0.5, 0.9 → median 0.7 → break at 0.8s (clamped). Only the
  // 0.9s breath splits; a fixed 0.3s threshold would have cut every cue.
  const sentences = buildSentences([
    cue(0, 1, "the first line here"),
    cue(1.5, 2.5, "the second line here"),
    cue(3.2, 4.2, "the third line here"),
    cue(4.7, 5.7, "the fourth line here"),
    cue(6.6, 7.6, "the fifth line here"),
  ]);

  assert.equal(sentences.length, 2, "only the 0.9s gap is long enough to break");
  assert.equal(sentences[0].start, 0);
  // Four cues, including the 0.7s gap, stay one thought.
  assert.equal(sentences[0].end, 5.7);
  assert.equal(
    sentences[0].text,
    "the first line here the second line here the third line here the fourth line here",
  );
  assert.equal(sentences[1].start, 6.6);
  assert.equal(sentences[1].end, 7.6);
});

test("buildSentences starts a new sentence on terminal punctuation and records its shape", () => {
  const sentences = buildSentences([
    cue(0, 2, "Why is the sky blue?"),
    cue(2.1, 4, "It has 3 reasons."),
    cue(4.1, 6, "Actually that is wrong."),
  ]);

  assert.equal(sentences.length, 3, "each terminal mark should close a sentence");
  assert.equal(sentences[0].question, true);
  assert.equal(sentences[1].question, false, "the ? must not leak into the next sentence");
  assert.equal(sentences[1].numbers, 1);
  assert.equal(sentences[2].filler, true);
  assert.deepEqual(sentences[0].words, ["why", "is", "the", "sky", "blue"]);
  assert.equal(sentences[0].start, 0);
  assert.equal(sentences[2].end, 6);
});

test("buildSentences ignores a transcript with no cues", () => {
  // The selector falls back to the waveform path when this returns nothing.
  assert.deepEqual(buildSentences([]), []);
});

/* ─────────────────────── sentence vs phrase boundary scoring ─────────────────────── */

/** One 16–28s thought cut into six 2s phrase cues. */
const longSentence = [
  cue(16, 18, "walking through the market we"),
  cue(18, 20, "saw the lights come on"),
  cue(20, 22, "and the whole street started"),
  cue(22, 24, "to fill with people"),
  cue(24, 26, "who were laughing and"),
  cue(26, 28, "talking about the week."),
];

/**
 * Two regions of identical audio and length: 5.0–11.0 is two whole sentences,
 * 16.0–28.0 is one sentence whose 6s cue boundaries are all mid-thought.
 */
const boundaryCues = [
  cue(5, 8, "The city council approved the budget today."),
  cue(8, 11, "Residents will see changes next spring."),
  ...longSentence,
];

test("selectCandidates prefers cuts that open and close on whole sentences", () => {
  const picked = selectFrom(boundaryCues, { count: 2 });

  assert.equal(picked.length, 2, "expected the whole-sentence clip plus the best phrase clip");

  // Sorted by time: the sentence-aligned clip first, the phrase-only one second.
  const [whole, phrase] = picked;

  assertNear(whole.start, 5 - LEAD_IN, "whole clip start");
  assertNear(whole.end, 11 + TAIL_ROOM, "whole clip end");
  assert.equal(whole.sentences, 2);
  assert.match(whole.reason, /^opens and closes on a whole thought/);

  assertNear(phrase.start, 22 - LEAD_IN, "phrase clip start");
  assertNear(phrase.end, 28 + TAIL_ROOM, "phrase clip end");
  assert.equal(phrase.sentences, 1);
  assert.match(phrase.reason, /^closes on a whole thought/);
  assert.doesNotMatch(phrase.reason, /opens on/);

  // Same audio, same length: the boundary and completeness terms decide it.
  assert.ok(
    whole.score > phrase.score,
    `sentence-aligned clip scored ${whole.score.toFixed(4)}, phrase clip ${phrase.score.toFixed(4)}; ` +
      "a whole thought should outrank a mid-sentence cut",
  );
});

test("a window that closes a sentence outscores one that only opens it", () => {
  // Six cues making one 16–28s thought. Over 32s the best 6s window is 22–28,
  // which ends on the full stop. Cutting the source at 27s puts that closing
  // window out of reach, leaving 16–22, which only opens the sentence. Same
  // audio and same length, so only which side is clean separates their scores.
  const closing = selectFrom(longSentence, { duration: 32, count: 1 });
  const opening = selectFrom(longSentence, { duration: 27, count: 1 });

  assert.equal(closing.length, 1, "expected a clip closing the sentence within 32s");
  assert.equal(opening.length, 1, "expected a clip opening the sentence within 27s");

  assertNear(closing[0].start, 22 - LEAD_IN, "closing clip start");
  assertNear(closing[0].end, 28 + TAIL_ROOM, "closing clip end");
  assert.equal(closing[0].sentences, 1);
  assert.match(closing[0].reason, /^closes on a whole thought/);
  assert.doesNotMatch(closing[0].reason, /opens on/);

  assertNear(opening[0].start, 16 - LEAD_IN, "opening clip start");
  assertNear(opening[0].end, 22 + TAIL_ROOM, "opening clip end");
  assert.equal(opening[0].sentences, 0);
  assert.match(opening[0].reason, /^opens on a new thought/);
  assert.doesNotMatch(opening[0].reason, /closes/);

  assert.ok(
    closing[0].score > opening[0].score,
    `closing clip scored ${closing[0].score.toFixed(4)}, opening clip ${opening[0].score.toFixed(4)}; ` +
      "covering a whole sentence should be worth more than merely starting one",
  );
});

/* ───────────────────────────── length and overlap ───────────────────────────── */

test("transcript clips stay inside the requested length", () => {
  const picked = selectFrom(boundaryCues, { count: 8 });

  assert.ok(picked.length > 0, "the fixture should yield at least one 6s clip");

  for (const clip of picked) {
    const span = clip.end - clip.start;
    const at = clip.start.toFixed(2);
    assert.ok(span >= 6, `clip at ${at}s is ${span.toFixed(3)}s, under the 6s minimum`);
    assert.ok(
      span <= 6 + MARGINS + CUE_TOLERANCE + 1e-9,
      `clip at ${at}s is ${span.toFixed(3)}s; 6s plus the ${MARGINS.toFixed(2)}s boundary margins ` +
        `and ${CUE_TOLERANCE}s cue tolerance is the most allowed`,
    );
  }
});

test("selectCandidates rejects a clip length longer than the source", () => {
  assert.throws(
    () =>
      selectCandidates({
        duration: 5,
        range: { min: 10, max: 10 },
        count: 1,
        energy: energyTrack(5),
        cuts: [],
      }),
    /shorter than the 10s clip length/,
  );
});

/** Deterministic PRNG, so a failure is always reproducible from its seed. */
function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = "market river signal engine harvest letter window garden silver quiet north paper moment copper".split(" ");

test("selectCandidates keeps clips in bounds, inside the length and free of overlap", () => {
  for (let seed = 1; seed <= 150; seed += 1) {
    const rand = seededRandom(seed);
    const duration = 40 + Math.floor(rand() * 60);

    // A transcript with its own rhythm: phrase gaps, long breaths and
    // punctuation, the mix the sentence builder meets in the wild.
    const cues = [];
    let time = Math.round(rand() * 20) / 10;
    while (time < duration - 1.5) {
      const end = Math.round((time + 0.6 + rand() * 2.4) * 100) / 100;
      const wordCount = 3 + Math.floor(rand() * 7);
      let text = Array.from({ length: wordCount }, () => WORDS[Math.floor(rand() * WORDS.length)]).join(" ");
      if (rand() < 0.3) text += ".";
      else if (rand() < 0.1) text += "?";
      cues.push(cue(Math.round(time * 100) / 100, end, text));
      time = end + rand() * 1.3;
    }

    const min = 4 + Math.round(rand() * 8);
    const max = min + Math.round(rand() * 5);
    const count = 1 + Math.floor(rand() * 6);
    const energy = energyTrack(duration, () => 0.15 + rand() * 0.85);

    const cuts = [];
    for (let at = rand() * 5; at < duration; at += 2 + rand() * 12) {
      cuts.push({ time: Math.round(at * 100) / 100, score: 0.5 });
    }

    const picked = selectCandidates({ duration, range: { min, max }, count, energy, cuts, cues });
    assert.ok(picked.length <= count, `seed ${seed}: asked for ${count} clip(s), got ${picked.length}`);

    for (let index = 0; index < picked.length; index += 1) {
      const clip = picked[index];
      const span = clip.end - clip.start;
      const where = `seed ${seed}: clip ${clip.start.toFixed(2)}–${clip.end.toFixed(2)}s`;

      assert.ok(clip.start >= 0, `${where} starts before the source`);
      assert.ok(clip.end <= duration + 1e-9, `${where} ends past the ${duration}s source`);
      // The final filter keeps anything at least min(3, min) long.
      assert.ok(span >= Math.min(min, 3) - 1e-9, `${where} is ${span.toFixed(3)}s, under the length floor`);
      assert.ok(
        span <= max + MARGINS + CUE_TOLERANCE + 1e-9,
        `${where} is ${span.toFixed(3)}s, over the ${max}s maximum plus ${MARGINS.toFixed(2)}s of ` +
          `boundary margins and ${CUE_TOLERANCE}s of cue tolerance`,
      );

      if (index > 0) {
        const previous = picked[index - 1];
        assert.ok(
          previous.start <= clip.start,
          `seed ${seed}: clips are not in time order (${previous.start.toFixed(2)}s then ${clip.start.toFixed(2)}s)`,
        );
        assert.ok(
          previous.end <= clip.start + 1e-9,
          `seed ${seed}: clips overlap: ${previous.start.toFixed(2)}–${previous.end.toFixed(2)}s ` +
            `and ${clip.start.toFixed(2)}–${clip.end.toFixed(2)}s`,
        );
      }
    }
  }
});
