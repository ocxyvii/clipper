import assert from "node:assert/strict";
import test from "node:test";
import { buildAss, captionWords, chunkWords } from "../src/captions.ts";

const cue = (start, end, text) => ({ start, end, text });
const word = (text, start) => ({ text, start, end: start + 1 });

test("caption words line up with the clip window", () => {
  const words = captionWords([cue(10, 12, "hello brave new world")], 10, 12);
  assert.equal(words.length, 4);
  assert.equal(words[0].start, 0);
  assert.ok(Math.abs(words.at(-1).end - 2) < 1e-9);
  for (let index = 1; index < words.length; index += 1) {
    assert.ok(words[index].start >= words[index - 1].end - 1e-9, "words must not overlap");
  }
});

test("a cue that only partly overlaps the clip is not squeezed into it", () => {
  const words = captionWords([cue(8, 12, "one two three four five six seven eight")], 10, 12);
  // Halved into 0.5s words, only the four starting inside the window survive.
  assert.equal(words.length, 4);
  assert.ok(words[0].start >= 0);
  assert.ok(words.at(-1).end <= 2 + 1e-9);
});

test("chunks break after a sentence and stay short", () => {
  const words = "one two. three four five six".split(" ").map((text, index) => word(text, index));
  const chunks = chunkWords(words, 3, 18);
  assert.deepEqual(
    chunks.map((chunk) => chunk.map((entry) => entry.text)),
    [
      ["one", "two."],
      ["three", "four", "five", "six"],
    ],
  );
  for (const chunk of chunks) assert.ok(chunk.length <= 4);
});

test("the ASS script is sized to the frame, escapes markup and highlights one word", () => {
  const ass = buildAss(
    [
      [
        { start: 0, end: 0.5, text: "don't" },
        { start: 0.5, end: 1, text: "{stop}" },
      ],
    ],
    { width: 1080, height: 1920 },
  );

  assert.match(ass, /PlayResX: 1080/);
  assert.match(ass, /PlayResY: 1920/);
  assert.ok(!ass.includes("{stop}"), "braces must be stripped so libass cannot read them as tags");
  // ASS style rows are positional: alignment is the 19th field (bottom-centre).
  const style = ass.split("\n").find((line) => line.startsWith("Style:"));
  assert.equal(style.split(",")[18], "2");

  const events = ass.split("\n").filter((line) => line.startsWith("Dialogue:"));
  assert.equal(events.length, 2);
  assert.ok(events[0].includes("{\\1c&H0000D6FF&}don't"));
  assert.ok(events[0].includes("0:00:00.00,0:00:00.50"));
  assert.ok(events[1].includes("0:00:00.50,0:00:01.00"));
});

test("an empty caption set still produces a valid script", () => {
  const ass = buildAss([], { width: 1920, height: 1080 });
  assert.match(ass, /\[Events\]/);
  assert.equal(ass.split("\n").filter((line) => line.startsWith("Dialogue:")).length, 0);
});
