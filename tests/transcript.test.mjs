import assert from "node:assert/strict";
import test from "node:test";
import { buildSentences } from "../src/analyze.ts";
import { parseVtt } from "../src/transcript.ts";

test("parseVtt reads the current YouTube/spec VTT format", () => {
  // Header metadata, a NOTE block, a numeric cue identifier, cue settings after
  // the arrow, inline <c> styling and an HTML entity.
  const cues = parseVtt(`WEBVTT
Kind: captions
Language: en

NOTE this is a comment

1
00:00:01.000 --> 00:00:03.500 align:start position:0%
the market opened <c.colorE5E5E5>flat</c> today

00:00:05.000 --> 00:00:07.000
&amp; then it climbed
`);

  assert.deepEqual(cues, [
    { start: 1, end: 3.5, text: "the market opened flat today" },
    { start: 5, end: 7, text: "& then it climbed" },
  ]);
});

test("parseVtt accepts BOM, CRLF, comma decimals and multi-line cue text", () => {
  const cues = parseVtt("\uFEFFWEBVTT\r\n\r\n00:00:00,500 --> 00:00:02,000\r\nhello\r\nthere\r\n");

  assert.deepEqual(cues, [{ start: 0.5, end: 2, text: "hello there" }]);
});

test("parseVtt keeps the most complete wording when captions roll forward", () => {
  // Auto captions repeat the line and grow it cue by cue; the timeline should
  // collapse to one cue spanning the whole line, with the words intact.
  const cues = parseVtt(`WEBVTT

00:00:00.000 --> 00:00:01.500
so we went to the

00:00:01.500 --> 00:00:03.000
so we went to the beach

00:00:03.000 --> 00:00:04.500
so we went to the beach

00:00:04.500 --> 00:00:06.000
so we went to the beach and swam
`);

  assert.deepEqual(cues, [{ start: 0, end: 6, text: "so we went to the beach and swam" }]);
});

test("parseVtt joins overlapping fragments without repeating the seam", () => {
  const cues = parseVtt(`WEBVTT

00:00:00.000 --> 00:00:02.000
we walked down the road

00:00:02.100 --> 00:00:04.000
the road was empty
`);

  assert.deepEqual(cues, [{ start: 0, end: 4, text: "we walked down the road was empty" }]);
});

test("parseVtt keeps long cues apart so phrase cuts survive", () => {
  // Combined they exceed the 64-character cue budget; merging them would erase
  // the cue boundary the cutter needs.
  const cues = parseVtt(`WEBVTT

00:00:00.000 --> 00:00:02.000
the first line is quite long and detailed

00:00:02.100 --> 00:00:04.000
the second line is also long and detailed
`);

  assert.deepEqual(
    cues,
    [
      { start: 0, end: 2, text: "the first line is quite long and detailed" },
      { start: 2.1, end: 4, text: "the second line is also long and detailed" },
    ],
    "cues past the 64-character budget must keep their own timing, not merge",
  );
});

test("parseVtt drops sound tags, empty and zero-length cues", () => {
  const cues = parseVtt(`WEBVTT

NOTE metadata

00:00:00.000 --> 00:00:01.000
[Music]

00:00:02.000 --> 00:00:02.000
zero length

00:00:03.000 --> 00:00:04.000
a real line
`);

  assert.deepEqual(cues, [{ start: 3, end: 4, text: "a real line" }]);
});

test("a parsed VTT keeps the pauses the sentence builder cuts on", () => {
  const cues = parseVtt(`WEBVTT

00:00:00.000 --> 00:00:02.000
we started early

00:00:02.500 --> 00:00:04.000
before the sun came up

00:00:07.000 --> 00:00:09.000
and the road was empty

00:00:09.600 --> 00:00:11.000
for miles.
`);

  assert.equal(cues.length, 4, "the 0.5s and 3s gaps must survive parsing so the sentence builder can cut on them");

  const sentences = buildSentences(cues);
  assert.equal(sentences.length, 2, "the 3s gap and the final full stop should each close a sentence");
  assert.equal(sentences[0].start, 0);
  assert.equal(sentences[0].end, 4);
  assert.equal(sentences[0].text, "we started early before the sun came up");
  assert.equal(sentences[1].start, 7);
  assert.equal(sentences[1].end, 11);
  assert.equal(sentences[1].text, "and the road was empty for miles.");
});
