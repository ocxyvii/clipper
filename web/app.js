const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const state = {
  min: 30,
  max: 30,
  count: 3,
  aspect: "9:16",
  jobId: null,
  outputDir: null,
  stream: null,
  busy: false,
};

const els = {
  form: $("#job-form"),
  input: $("#input"),
  title: $("#title"),
  topic: $("#topic"),
  note: $("#form-note"),
  submit: $("#submit"),
  submitLabel: $(".submit-label"),
  status: $("#status"),
  statusText: $("#status-text"),
  meta: $("#studio-meta"),
  newJob: $("#new-job"),
  idle: $("#idle"),
  running: $("#running"),
  results: $("#results"),
  stages: $("#stages"),
  clipRows: $("#clip-rows"),
  console: $("#console"),
  nowTitle: $("#now-title"),
  nowSub: $("#now-sub"),
  resultTitle: $("#result-title"),
  resultMeta: $("#result-meta"),
  clipGrid: $("#clip-grid"),
  outputDir: $("#output-dir"),
  recent: $("#recent"),
  recentList: $("#recent-list"),
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setStatus(kind, label) {
  els.status.dataset.state = kind;
  els.statusText.textContent = label;
}

function setMeta(text) {
  els.meta.textContent = text;
  els.meta.title = text;
}

function showView(name) {
  els.idle.hidden = name !== "idle";
  els.running.hidden = name !== "running";
  els.results.hidden = name !== "results";
  els.newJob.hidden = name === "idle";
}

function note(message, isError = false) {
  els.note.textContent = message;
  els.note.classList.toggle("is-error", isError);
}

function setBusy(busy) {
  state.busy = busy;
  els.submit.disabled = busy;
  els.submitLabel.textContent = busy ? "Cutting…" : "Cut the clips";
}

function formatClock(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${String(rest).padStart(2, "0")}`;
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function closeStream() {
  if (state.stream) {
    state.stream.close();
    state.stream = null;
  }
}

/* ── form controls ─────────────────────────────────────────── */

function bindChips(id, onPick) {
  const group = $(id);
  group.addEventListener("click", (event) => {
    const chip = event.target.closest(".chip");
    if (!chip) return;
    $$(".chip", group).forEach((other) => other.classList.toggle("is-on", other === chip));
    onPick(chip);
  });
}

const customRange = $("#custom-range");

bindChips("#length-chips", (chip) => {
  if (chip.dataset.custom) {
    customRange.hidden = false;
    readCustomRange();
    return;
  }
  customRange.hidden = true;
  state.min = Number(chip.dataset.min);
  state.max = Number(chip.dataset.max);
});

function readCustomRange() {
  const min = Math.max(3, Math.min(600, Number($("#min-seconds").value) || 3));
  const max = Math.max(3, Math.min(600, Number($("#max-seconds").value) || min));
  state.min = Math.min(min, max);
  state.max = Math.max(min, max);
  $("#min-seconds").value = state.min;
  $("#max-seconds").value = state.max;
}

$("#min-seconds").addEventListener("input", readCustomRange);
$("#max-seconds").addEventListener("input", readCustomRange);

bindChips("#count-chips", (chip) => {
  state.count = Number(chip.dataset.count);
});
bindChips("#aspect-chips", (chip) => {
  state.aspect = chip.dataset.aspect;
});

$("#paste").addEventListener("click", async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text) {
      els.input.value = text.trim();
      els.input.focus();
      note("Link pasted. Add a title, then cut.");
    }
  } catch {
    els.input.focus();
    note("Clipboard access was blocked — paste with ⌘V.", true);
  }
});

els.newJob.addEventListener("click", () => {
  closeStream();
  setBusy(false);
  showView("idle");
  setStatus("ready", "Ready");
  setMeta("waiting for a link");
  note("Everything is encoded on this machine.");
  els.input.focus();
});

$("#copy-path").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  if (!state.outputDir) return;
  try {
    await navigator.clipboard.writeText(state.outputDir);
    button.textContent = "Copied";
    setTimeout(() => (button.textContent = "Copy folder path"), 1400);
  } catch {
    note("Could not copy — select the path manually.", true);
  }
});

/* ── job events ────────────────────────────────────────────── */

function resetRun() {
  els.stages.replaceChildren();
  els.clipRows.replaceChildren();
  els.console.replaceChildren();
  els.nowTitle.textContent = "Reading the link…";
  els.nowSub.textContent = "This panel updates as each stage finishes.";
}

function pushLog(message) {
  const lines = String(message).split("\n");
  for (const line of lines) {
    if (!line.trim()) continue;
    els.console.append(el("div", null, line));
  }
  while (els.console.childElementCount > 160) els.console.firstElementChild.remove();
  els.console.scrollTop = els.console.scrollHeight;
}

function addStage(label, index, total) {
  const previous = els.stages.lastElementChild;
  if (previous) previous.classList.replace("is-now", "is-done");

  const item = el("li", "stage is-now");
  item.append(el("span", "stage-dot"));
  item.append(el("span", "stage-label", label));
  item.append(el("span", "stage-index", total ? `${index}/${total}` : ""));
  els.stages.append(item);
  els.stages.scrollTop = els.stages.scrollHeight;
}

function clipRow(index) {
  let row = $(`[data-clip="${index}"]`, els.clipRows);
  if (row) return row;

  row = el("div", "clip-row");
  row.dataset.clip = String(index);
  const id = el("span", "clip-row-id", String(index).padStart(2, "0"));
  const main = el("div", "clip-row-main");
  const top = el("div", "clip-row-top");
  const label = el("span", null, "Finding the in-point…");
  const pct = el("span", null, "0%");
  top.append(label, pct);
  const bar = el("div", "bar");
  const fill = el("span");
  bar.append(fill);
  main.append(top, bar);
  row.append(id, main);
  els.clipRows.append(row);
  return row;
}

function handleEvent(event) {
  switch (event.type) {
    case "stage":
      addStage(event.label, event.index, event.total);
      setMeta(event.label);
      break;
    case "log":
      pushLog(event.message);
      break;
    case "source": {
      els.nowTitle.textContent = event.title;
      els.nowSub.textContent = `${formatClock(event.durationSec)} source · ${event.width}×${event.height}`;
      setMeta(event.title);
      break;
    }
    case "candidates":
      pushLog(`${event.candidates.length} moments chosen`);
      break;
    case "progress": {
      const row = clipRow(event.index);
      const fill = $(".bar span", row);
      const top = $(".clip-row-top span:last-child", row);
      const value = Math.round(event.fraction * 100);
      fill.style.width = `${value}%`;
      top.textContent = `${value}%`;
      break;
    }
    case "clip": {
      const row = clipRow(event.index);
      $(".clip-row-top span", row).textContent =
        `${formatClock(event.startSec)} → ${formatClock(event.endSec)}`;
      $(".bar span", row).style.width = "100%";
      row.classList.add("is-done");
      break;
    }
    default:
      break;
  }
}

/* ── results ───────────────────────────────────────────────── */

function renderResults(manifest, jobId, outputDir) {
  closeStream();
  setBusy(false);
  state.jobId = jobId;
  state.outputDir = outputDir ?? null;

  for (const item of $$(".stage", els.stages)) item.classList.replace("is-now", "is-done");

  els.resultTitle.textContent = manifest.source.title;
  const lengths = manifest.settings.minSeconds === manifest.settings.maxSeconds
    ? `${manifest.settings.minSeconds}s`
    : `${manifest.settings.minSeconds}–${manifest.settings.maxSeconds}s`;
  const parts = [
    `${manifest.clips.length} clip${manifest.clips.length === 1 ? "" : "s"}`,
    `${manifest.settings.aspect} · ${manifest.clips[0]?.width ?? 1080}×${manifest.clips[0]?.height ?? 1920}`,
    lengths,
    manifest.analysis.topicMatched ? "topic-matched" : "audio + picture",
  ];
  els.resultMeta.textContent = parts.join("   ·   ");

  els.clipGrid.replaceChildren();
  manifest.clips.forEach((clip, index) => {
    const name = clip.file.split("/").pop();
    // Start half a second in: clip one opens on a fade, so frame zero is black.
    const src = `/api/jobs/${jobId}/clips/${encodeURIComponent(name)}#t=0.5`;
    const href = `/api/jobs/${jobId}/download/${encodeURIComponent(name)}`;

    const card = el("article", "clip-card");
    card.style.animationDelay = `${index * 70}ms`;

    const frame = el("div", "clip-video");
    frame.style.aspectRatio = `${clip.width} / ${clip.height}`;
    const video = document.createElement("video");
    video.src = src;
    video.controls = true;
    video.playsInline = true;
    video.preload = "metadata";
    frame.append(video);
    frame.append(el("span", "clip-badge", `#${String(clip.index).padStart(2, "0")}`));

    const body = el("div", "clip-body");
    body.append(el("p", "clip-title", clip.title ?? manifest.source.title));
    if (clip.reason) body.append(el("p", "clip-note", clip.reason));

    const stats = el("div", "clip-stats");
    stats.append(el("span", null, formatClock(clip.durationSec)));
    stats.append(el("span", "sep", "/"));
    stats.append(el("span", null, formatBytes(clip.bytes)));
    if (clip.parts?.relevance > 0.3) {
      stats.append(el("span", "topic", `topic ${Math.round(clip.parts.relevance * 100)}`));
    }
    body.append(stats);

    const actions = el("div", "clip-actions");
    const download = el("a", "clip-download", "Download");
    download.href = href;
    download.download = name;
    actions.append(download);
    body.append(actions);

    card.append(frame, body);
    els.clipGrid.append(card);
  });

  els.outputDir.textContent = outputDir ?? "";
  els.outputDir.title = outputDir ?? "";
  setStatus("done", "Done");
  setMeta(`${manifest.clips.length} clips ready`);
  showView("results");
}

function failState(message) {
  closeStream();
  setBusy(false);
  setStatus("error", "Stopped");
  setMeta("the job could not finish");
  if (els.running.hidden) showView("running");
  for (const item of $$(".stage.is-now", els.stages)) item.classList.replace("is-now", "is-done");
  pushLog(`error: ${message}`);
  note(message, true);
}

/* ── job lifecycle ─────────────────────────────────────────── */

function subscribe(jobId) {
  closeStream();
  state.jobId = jobId;
  const stream = new EventSource(`/api/jobs/${jobId}/events`);
  state.stream = stream;

  stream.onmessage = (message) => {
    let data;
    try {
      data = JSON.parse(message.data);
    } catch {
      return;
    }

    if (data.type === "snapshot") {
      resetRun();
      for (const event of data.events ?? []) handleEvent(event);
      if (data.manifest) {
        renderResults(data.manifest, jobId, data.outputDir);
        return;
      }
      if (data.status === "error") {
        failState(data.error ?? "the job failed");
        return;
      }
      if (data.status === "queued" || data.status === "running") {
        showView("running");
        setStatus("working", data.status === "queued" ? "Queued" : "Cutting");
        setBusy(true);
      }
      return;
    }

    if (data.type === "done") {
      renderResults(data.manifest, jobId, data.outputDir);
      return;
    }
    if (data.type === "failed") {
      failState(data.message ?? "the job failed");
      return;
    }
    if (data.type === "status") {
      setStatus("working", "Cutting");
      setMeta("encoding on this machine");
      return;
    }
    if (data.type === "queued") {
      setStatus("working", "Queued");
      setMeta(data.position > 1 ? `${data.position - 1} job ahead` : "starting");
      return;
    }
    handleEvent(data);
  };

  stream.onerror = () => {
    if (state.stream !== stream) return;
    setMeta("reconnecting to the job…");
  };
}

async function loadRecent() {
  try {
    const response = await fetch("/api/jobs");
    if (!response.ok) return;
    const jobs = await response.json();

    // A refresh in the middle of a render should pick the job back up.
    const active = jobs.find((job) => job.status === "running");
    if (active && !state.busy) {
      openJob(active.id);
      return;
    }

    const finished = jobs.filter((job) => job.status === "done");
    if (finished.length === 0) return;

    els.recentList.replaceChildren();
    for (const job of finished.slice(0, 4)) {
      const button = el(
        "button",
        "recent-item",
        `${job.title}${job.clips ? ` · ${job.clips}` : ""}`,
      );
      button.type = "button";
      button.addEventListener("click", () => openJob(job.id));
      els.recentList.append(button);
    }
    els.recent.hidden = false;
  } catch {
    /* the UI still works without the recent list */
  }
}

async function openJob(jobId) {
  try {
    const response = await fetch(`/api/jobs/${jobId}`);
    if (!response.ok) throw new Error("this job is no longer in memory");
    const job = await response.json();
    if (job.manifest) {
      resetRun();
      renderResults(job.manifest, jobId, job.outputDir);
      return;
    }
    resetRun();
    showView("running");
    setBusy(true);
    subscribe(jobId);
  } catch (error) {
    note(error.message, true);
  }
}

els.form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (state.busy) return;

  const input = els.input.value.trim();
  if (!input) {
    note("Paste a video link or a file path first.", true);
    els.input.focus();
    return;
  }

  if (!$("#custom-range").hidden) readCustomRange();

  const payload = {
    input,
    title: els.title.value.trim(),
    topic: els.topic.value.trim(),
    minSeconds: state.min,
    maxSeconds: state.max,
    count: state.count,
    aspect: state.aspect,
    frame: $("#frame").value,
    crf: Number($("#crf").value),
    preset: $("#preset").value,
    captions: $("#captions").checked,
    subtitles: $("#subtitles").checked,
    maxHeight: Number($("#max-height").value),
    titlePosition: $("#title-pos").value,
    cookies: $("#cookies").value.trim(),
  };

  setBusy(true);
  showView("running");
  resetRun();
  setStatus("working", "Starting");
  setMeta("sending the job");
  note("Working. This panel will fill in as it goes.");

  try {
    const response = await fetch("/api/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error ?? `the server answered ${response.status}`);
    subscribe(body.id);
  } catch (error) {
    failState(error.message ?? "could not start the job");
  }
});

showView("idle");
setStatus("ready", "Ready");
loadRecent();
