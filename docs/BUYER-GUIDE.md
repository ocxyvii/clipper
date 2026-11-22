# clipper — what you're buying

One link in. Titled, platform-ready clips out. Runs entirely on your own
machine: no subscription, no upload, no per-clip fee, no daily quota, no
watermark.

## What's in the package

| | |
| --- | --- |
| **Studio UI** | A local web app: paste a link, add a title, describe the subject, watch each clip render, play and download the results. |
| **CLI** | The same engine from the terminal, for batches, scripts and automation. |
| **Engine** | Link resolution and caching, audio analysis, shot detection, transcript-aware moment selection, title typography, two-pass loudness, H.264/AAC encoding. |
| **Docs** | `README.md` (full reference) and this guide. |
| **QA script** | `npm run verify` builds a flash-and-beep source, renders it, and measures picture/sound alignment in the output. |

## What you need

- A Mac, Linux or Windows machine with Node.js 22.18 or newer
- `ffmpeg` and `ffprobe` (6.0+, with libx264)
- `yt-dlp` for links (not needed for local files)

Static builds work. Put them on `PATH`, or in a `bin` folder next to `clipper/`,
or point `FFMPEG`, `FFPROBE` and `YTDLP` at them.

## First clip

```bash
cd clipper
npm run studio
```

Open `http://localhost:4321`, paste a link, type a title, click **Cut the clips**.
Finished files land in `outputs/<slug>/`, with a `clips.json` recording the exact
in/out points, the score, the score breakdown and why each moment was chosen.

From the terminal:

```bash
node src/cli.ts "https://www.youtube.com/watch?v=…" \
  -t "How to make money day trading in 2026" \
  --topic "day trading risk 2026" \
  -d 45-90 -n 4
```

## What makes the cuts good

1. **Whole thoughts.** When captions exist (auto or manual), the transcript is
   split into sentences. Clips open at the start of a phrase and close at the end
   of one, with a 0.18 s lead-in so the first word is never clipped.
2. **Subject matching.** Give a topic and the words are matched against the
   transcript (light stemming, so trade/trading/traders all count). Windows that
   never touch the subject are discarded.
3. **Hook judgement.** A clip that opens on a question, a number or the subject
   itself scores above one that opens on "so, um".
4. **Energy and rhythm.** Loudness, the opening three seconds, cut density and
   dead air at the edges all count, and no two clips overlap.
5. **Length.** From 3 seconds to 10 minutes, fixed or a range — each moment can
   settle at its natural length.

## What makes the output clean

- **Sync**: timestamps reset on the picture, audio is resampled to start at zero,
  and the QA script measures the result. It reports 0.1 ms on the test source.
- **Loudness**: two passes. The first measures the exact clip window, the second
  applies one linear gain to −14 LUFS with a −1.5 dBTP ceiling, so levels do not
  pump. Measured output: −14.0 LUFS.
- **Framing**: baked-in letterbox bars are detected and removed, then either a
  blurred cover or a full-bleed centre crop fills the frame, at 1080×1920 with a
  square pixel aspect.
- **Titles**: bold system face, auto-sized to at most three balanced lines,
  inside the safe area, with outline, shadow and a gradient scrim.
- **Encode**: H.264 High, yuv420p, 30 fps CFR, AAC 192 kbps, `+faststart`.

## Limits worth knowing

- Subject matching needs English captions. YouTube auto-captions work; if a video
  has none, the job says so and cuts on audio and picture instead.
- Captions choose the moments but are not burned in as subtitles.
- Local files can use a sidecar transcript: `video.en.vtt` or `video.srt` beside
  the video.
- Encoding is the slow part: a 10-second 1080×1920 clip takes about 80 seconds at
  the default `medium` preset on a 4-core Mac. Set **Encode → Fast**
  (`--preset veryfast`) when you want speed over the last few percent of quality.
- Only clip footage you have the rights to use.

## Common tasks

**Private or age-gated links** — export a `cookies.txt` and pass
`--cookies cookies.txt` (or the path in the UI's Finishing panel).

**Square or landscape posts** — `--aspect 1:1`, `4:5` or `16:9`.

**Batch a channel** — loop the CLI over your links and keep each run's
`clips.json`; downloads are cached, so re-runs are free.

**Different title per clip** — separate titles with `|`, in clip order.

**Check the machine is healthy** — `npm run verify` for sync, and
`node src/cli.ts analyze <link>` to preview the chosen moments without encoding.

## Licence

Commercial license, included as `LICENSE`. It covers unlimited output for you
and your clients, on machines you control; it does not cover redistributing or
reselling the source, or hosting it as a service for third parties. Third-party
components (ffmpeg, yt-dlp) keep their own licences.
