# clipper

Give it a video link. It finds the moments worth posting, sets your title in the
picture, and renders platform-ready clips. Two ways in: a local **studio UI** and
a **CLI**.

![clipper studio](docs/studio.png)

```bash
npm run studio      # http://localhost:4321
```

No account, no upload, no per-clip fee, no daily quota, no watermark.

## What it does

1. **Resolves the link** with `yt-dlp` (YouTube, Vimeo, Twitch, X, TikTok, direct
   MP4 links, and the rest of the ~1000 sites yt-dlp supports), caching the
   download so re-runs are free. Local files work too.
2. **Understands the video**: a loudness envelope 5× per second, ffmpeg's scene
   detector with each cut's strength, and the captions — read by default, not
   only when a topic is given. With no captions it falls back to audio + picture.
3. **Thinks in whole thoughts**: the transcript is split into sentences, and
   clips are measured against sentence and phrase boundaries, so a clip opens at
   the start of a thought and closes at the end of one. A topic, if you give one,
   is matched with light stemming (trade / trading / traders), and windows that
   never touch it are dropped.
4. **Finishes it**: baked-in letterbox bars detected and removed, interlaced
   footage deinterlaced, the picture placed sharp over a blurred cover (or a
   full-bleed crop) with a light luma sharpen when a 4K source is scaled down,
   your title typeset and burned in with a soft scrim, word-timed captions with
   the spoken word in accent colour, audio normalised in **two passes** to −14
   LUFS, H.264 High with `+faststart`. The source's frame rate
   is kept up to 60 fps, so game capture and sport stay smooth instead of being
   flattened to 30.

Everything is local: no API keys, no accounts, no upload.

## Captions

Captions are burned in by default, from the same transcript that decides the
cuts. Each cue's duration is shared out by syllable weight, so every word lands
where a viewer expects it; words are grouped into lines of up to three (four in
landscape) and the spoken word is highlighted in warm yellow — the pattern the
strongest short-form accounts use. Type is Arial Bold at 6.4% of the frame's
short side with a heavy outline and shadow, sitting above the platform's UI band
(16% up in vertical frames, 8.5% in landscape). Captions are composited inside
the clip's fade, and a bottom-placed title is lifted clear of them.

Turn them off with `--no-subtitles` in the CLI, or untick **Burn in captions**
in the studio. With `--no-captions`, or a local file that has no sidecar
transcript, there is nothing to time, so nothing is drawn.

## Requirements

- Node.js 22.18 or newer (runs TypeScript directly, no build step)
- `ffmpeg` / `ffprobe` 6.0+ with libx264 (a static build is fine)
- `yt-dlp` (only needed for links; local files work without it)

The tool looks for binaries on `PATH`, then in `./bin` and `../bin`, and honours
`FFMPEG`, `FFPROBE` and `YTDLP` if you point them somewhere else.

## Storage and a second drive

A three-hour source plus its merge can need around 11 GB, so downloads and
renders can live on another disk. The order is `--cache` / `--out`, then
`CLIPPER_CACHE` / `CLIPPER_OUT`, then `clipper.config.json` beside
`package.json`, then `./.cache` and `./outputs`.

```json
{ "cache": "/Volumes/TOP/clipper/cache", "out": "/Volumes/TOP/clipper/outputs" }
```

The studio takes the same flags: `node src/server.ts --cache /path --out /path`.
If the drive is disconnected when a job starts, it falls back to the project
folders and says so in the log rather than failing. With room to spare,
`--max-height 2160` keeps the 4K master for the sharpest downscale into a
1080-wide clip.

## Studio UI

```bash
npm run studio            # or: node src/server.ts --port 4321
```

Open the printed `http://localhost:4321`. The UI is plain HTML/CSS/JS served by
a dependency-free Node server; jobs stream their progress over SSE and finished
clips are served with range support so the browser can scrub them.

![Finished clips, ready to download](docs/studio-results.png)

- **Video link** — a URL or a path to a file on the machine.
- **Title in the clip** — burned in. Separate titles with `|` to give each clip
  its own (`"Part one | Part two"` assigns in order).
- **Burn in captions** — on by default: word-timed, three-word lines, the spoken
  word highlighted. Needs a transcript (links, or a sidecar `.vtt`/`.srt`).
- **What is it about?** — the accuracy control. With a topic, the captions are
  searched for those words; without one, clips still follow the strongest
  complete thoughts.
- **Length** — presets from 15 s to 5 min, or any custom `from`/`to` between
  3 s and 10 min. A range lets each moment settle at its natural length.
- **How many** — 1, 3, 5, 10, or any number up to 50 per job. Run as many jobs as
  you like; there is no daily limit.
- **Frame** — 9:16, 4:5, 1:1, 16:9. **Finishing** holds quality (CRF), encode
  effort, download cap, framing style, title position, cookies and the caption
  switch.

The server binds to `127.0.0.1` only and keeps one encode running at a time so
the machine stays responsive. Rendered files and `clips.json` land in
`outputs/<slug>/`. Recent jobs stay in memory for the session; a reload during a
render reattaches to it.

## CLI

```bash
# five 25-second vertical clips
node src/cli.ts "https://www.youtube.com/watch?v=7VY71v3oIN8" -n 5 -d 25

# a titled, topic-driven set: 45-90s each, cut to what the talk is about
node src/cli.ts "https://youtu.be/…" \
  -t "How to make money day trading in 2026" \
  --topic "day trading risk 2026" -d 45-90 -n 4

# see what it would pick, and why, without rendering
node src/cli.ts analyze "https://vimeo.com/123456789" -n 8 --topic "pricing"

# a local file with a sidecar transcript, square crops, titles at the bottom
node src/cli.ts ./footage.mp4 -a 1:1 -t "Night shift" --title-pos bottom -o ./posts
```

Add a `clip` alias: `npm link` (then `clip <link> -n 5`), or
`alias clip="node $PWD/src/cli.ts"`.

### Options

| Flag | Default | Meaning |
| --- | --- | --- |
| `-n, --count <n>` | `3` | how many clips to make (1–50) |
| `-d, --duration <len>` | `30` | `30`, `45s`, `2m`, or a range: `45-90`, `1m-3m` (3s–10min) |
| `-t, --title <text>` | – | title burned into the picture; repeat the flag, or split several with `\|` for one per clip |
| `--title-pos <pos>` | `top` | `top` or `bottom` |
| `--topic <words>` | – | what the clips should cover; searches the captions |
| `--no-captions` | off | skip the transcript and cut on audio and picture alone |
| `-a, --aspect <ratio>` | `9:16` | `9:16`, `16:9`, `1:1` or `4:5` |
| `--frame <mode>` | `blur` | `blur` (cover behind the picture) or `crop` (full-bleed centre) |
| `-o, --out <dir>` | `./outputs` | output root |
| `--name <slug>` | from title | folder and file name |
| `--crf <n>` | `19` | x264 quality, lower is better |
| `--preset <name>` | `medium` | `veryfast`, `fast`, `medium`, `slow` |
| `--jobs <n>` | cores ÷ 4 | clips rendered in parallel |
| `--max-height <px>` | `1080` | download resolution cap |
| `--cookies <file>` | – | `cookies.txt` for private or age-gated links |
| `--cache <dir>` | `./.cache` | download and caption cache |
| `--json` | off | print the manifest to stdout |
| `-q, --quiet` | off | only errors and the summary |

`clip analyze <link>` prints the ranked moments with a breakdown — audio energy,
hook strength, picture activity, topic relevance — plus a plain-English note on
why each one was kept, and exits without rendering.

## Output

```
outputs/<title-slug>/
  <title-slug>-01.mp4
  <title-slug>-02.mp4
  clips.json
```

`clips.json` records the source, the settings, the analysis and, for every clip,
its exact in/out points, score, breakdown, title and the reason it was chosen:

```json
{
  "source": { "input": "https://…", "title": "…", "durationSec": 213.1, "crop": null },
  "settings": { "minSeconds": 20, "maxSeconds": 30, "aspect": "9:16", "frame": "blur", "titles": ["…"] },
  "analysis": { "shotChanges": 107, "captionCues": 45, "topicMatched": true },
  "clips": [
    { "index": 1, "startSec": 94.0, "endSec": 119.4, "durationSec": 25.4,
      "score": 0.82, "sentences": 1,
      "reason": "26 topic hits · 5 of 5 terms · closes on a whole thought · high energy",
      "title": "Never Gonna Give You Up",
      "parts": { "audio": 0.88, "hook": 0.89, "visual": 0.65, "activity": 0.83, "relevance": 1 } }
  ]
}
```

## How the score works

With a transcript, each candidate window is scored on:

- **topic 26%** — keyword hits and how many distinct terms the window covers
- **audio 18%** — average loudness across the window
- **hook 10%** — loudness in the opening three seconds
- **boundary 9%** — whether the cut lands on a sentence start and a sentence end
  (a phrase boundary inside a long sentence scores half)
- **hook judgement 11%** — opens on a question, a number or the subject, and is
  not a filler opener ("so", "um", "and")
- **completeness 10%** — how many whole sentences the window holds, and whether
  the first one is a real sentence
- **picture 9%**, **activity 7%** — cut density against the video's own rhythm,
  and the share of the window that is not near-silence
- **dead air penalty** — quiet first or last seconds cost the candidate

Without a transcript the weights shift to audio 42%, hook 20%, picture 20%,
activity 18%, and cuts snap onto shot changes (up to 3 s earlier for the start,
2.2 s either way for the end). Either way the strongest non-overlapping moments
win, so clips never repeat footage.

## Sync and loudness, verified

`npm run verify` builds a source with a one-frame white flash and a 50 ms beep on
the same instant, renders a clip that starts mid-GOP, and measures where each one
landed in the encoded file. Current result: **0.1 ms offset**, well inside one
frame (33.3 ms).

Timestamps are reset on the picture (`setpts=PTS-STARTPTS`), audio is resampled
to start at zero (`aresample=async=1:first_pts=0`), the head fade is 50 ms so it
cannot eat the first syllable, and the audio is padded to the picture's exact
length.

Loudness is two-pass: one measurement of the clip window, then a single linear
gain to −14 LUFS / −1.5 dBTP. Measured output: **−14.0 LUFS**, no pumping.

## Tests

`npm test` runs the cutting logic on synthetic transcripts with Node's built-in
test runner — no dependencies, no network, no encoding. It covers the adaptive
pause threshold that builds sentences, sentence-versus-phrase boundary scoring
(a whole-thought cut must outrank a phrase cut), the length and no-overlap
guarantees of `selectCandidates` (including a 150-seed sweep of random
transcripts), and the WebVTT parser: cue settings, inline tags, entities, BOM/CRLF,
comma decimals, rolling auto captions and the 64-character cue budget. The
caption renderer is covered as well: word timings stay inside the clip window
and never overlap, chunks break on sentence ends, and the ASS script is sized to
the frame, escaped and highlighted one word at a time.

## How the title is set

The title is written to an assets file (no filtergraph escaping surprises) and
drawn with `drawtext` using a bold system face (Arial Bold on macOS, with Linux
and Windows fallbacks). Type size starts poster-sized and steps down until the
headline fits three balanced lines inside 86% of the frame width. It sits in the
platform-safe area 7% from the top (or 13% from the bottom), with a 0.55 black
outline, a soft shadow, and a cached vertical gradient scrim behind it. The scrim
and type composite before the clip fades, so everything fades together.

## Notes and limits

- Topic matching needs English captions. YouTube auto-captions work; local files
  can use a sidecar `video.en.vtt` or `video.srt`. Without captions the job says
  so and cuts on audio and picture.
- One transcript does two jobs: it decides where a thought starts and ends, and
  it feeds the burned-in captions. `--no-subtitles` keeps the cutting and drops
  the subtitles.
- Baked-in letterbox bars are detected with `cropdetect` across three samples and
  removed; changing or unusual framing is left alone rather than guessed at.
- Links are sized before they download. yt-dlp reports the size of the streams,
  the tool compares it with the free space on the cache drive, and if the merge
  would not fit it takes a lower resolution — or a single-file stream that needs
  no merge at all — and says so in the log. If nothing fits it stops before
  downloading and tells you how much space it needs.
- Long sources are decoded twice (audio pass and scene pass), so an hour of
  footage takes a few minutes before the first encode starts. The download cache
  means only the analysis repeats.
- Encoding is the slow part: on a 4-core Mac a 10-second 1080×1920 clip takes
  about 80 seconds at `--preset medium` (plus a few seconds of analysis and the
  loudness measurement). `--preset veryfast` is about three times quicker; the
  UI's **Encode → Fast** switches to it. A 60 fps source takes roughly twice as
  long as 30 fps for the same length.
- `--crf 19` is the quality default. Lower it (17–18) for the cleanest masters;
  the encode also uses x264's dark-area adaptive quantisation and keeps a little
  more fine texture than the stock defaults.
- Only clip footage you have the rights to use. The tool does not check licences.

## Licence

Commercial licence in `LICENSE`: unlimited output for you and your clients on
machines you control; no redistribution or resale of the source. Third-party
components keep their own terms. `docs/BUYER-GUIDE.md` is the one-page handover.
