import { open, save } from "@tauri-apps/plugin-dialog";
import { api, formatBytes, formatClock } from "./api";
import { applyAppearance } from "./appearance";
import { bendGlass } from "./glass";
import type { AppSnapshotDto, ExportFormat, JobDetailDto, ModelInfoDto } from "./types";

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

const MARK_WINDOW_MS = 10_000;

let snapshot: AppSnapshotDto | null = null;
let currentDetail: JobDetailDto | null = null;
let pendingDeleteJobId: string | null = null;
let showFullTranscript = false;
let selectedAiHighlights = new Set<number>();
let initializedAiJobs = new Set<string>();
let previewSeq = 0;

function showError(msg: string | null): void {
  const el = $("review-error");
  if (!msg) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.textContent = msg;
  el.classList.remove("hidden");
}

function showNotice(msg: string | null): void {
  const el = $("review-notice");
  if (!msg) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.textContent = msg;
  el.classList.remove("hidden");
}

function invalidateAiPreview(): void {
  previewSeq += 1;
  const ta = $<HTMLTextAreaElement>("rev-ai-text");
  ta.value = "";
  ta.classList.add("hidden");
  $<HTMLButtonElement>("btn-rev-ai-copy").disabled = true;
}

function switchTab(tab: "review" | "models" | "storage"): void {
  document.querySelectorAll<HTMLButtonElement>(".review-tabs .seg-btn").forEach((btn) => {
    btn.classList.toggle("seg-active", btn.dataset.tab === tab);
  });
  $("tab-review").classList.toggle("hidden", tab !== "review");
  $("tab-models").classList.toggle("hidden", tab !== "models");
  $("tab-storage").classList.toggle("hidden", tab !== "storage");
  if (tab === "models") loadModels().catch((e) => showError(String(e)));
}

function renderSidebar(s: AppSnapshotDto): void {
  snapshot = s;
  $("storage-jobs-path").textContent = s.jobs_root;
  $("storage-models-path").textContent = s.models_root;
  $("storage-sync-status").textContent = s.jobs_root_sync_warning
    ? s.jobs_root_sync_warning
    : "Local unsynced folder";

  const sidebar = $("sidebar-jobs");
  sidebar.innerHTML = "";
  if (s.jobs.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "No interviews yet.";
    sidebar.append(empty);
    return;
  }
  for (const job of s.jobs) {
    const row = document.createElement("button");
    row.className = "sidebar-job";
    if (currentDetail?.job_id === job.job_id) row.classList.add("selected");
    const t = document.createElement("div");
    t.className = "job-title";
    t.textContent = job.interview_id;
    const sub = document.createElement("div");
    sub.className = "job-sub";
    const status =
      job.recording_status === "recording"
        ? "Recording"
        : job.transcribing
          ? `Transcribing ${job.chunks_done}/${job.chunks_total}`
          : job.paused
            ? "Paused"
            : job.queued
              ? "Queued"
              : job.has_raw_transcript
                ? "Ready"
                : job.recording_status === "recovered"
                  ? "Recovered"
                  : "Saved";
    sub.textContent = `${formatClock(job.duration_ms)} · ${job.mark_count} mark${job.mark_count === 1 ? "" : "s"} · ${status}`;
    row.append(t, sub);
    row.onclick = () => selectJob(job.job_id);
    sidebar.append(row);
  }
}

async function selectJob(jobId: string): Promise<void> {
  try {
    showError(null);
    if (currentDetail?.job_id !== jobId) {
      selectedAiHighlights.clear();
      invalidateAiPreview();
    }
    const detail = await api.getJobDetail(jobId);
    showFullTranscript = detail.marks.length === 0;
    renderDetail(detail);
    if (snapshot) renderSidebar(snapshot);
  } catch (e) {
    showError(String(e));
  }
}

function renderPassagePicker(d: JobDetailDto): void {
  const checked = d.highlights.filter((h) => h.checked);
  const valid = new Set(checked.map((h) => h.index));
  selectedAiHighlights = new Set([...selectedAiHighlights].filter((i) => valid.has(i)));
  if (!initializedAiJobs.has(d.job_id)) {
    initializedAiJobs.add(d.job_id);
    for (const h of checked) selectedAiHighlights.add(h.index);
  }
  const list = $("rev-passage-list");
  list.innerHTML = "";
  for (const hl of checked) {
    const row = document.createElement("label");
    row.className = "picker-row";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = selectedAiHighlights.has(hl.index);
    cb.onchange = () => {
      if (cb.checked) selectedAiHighlights.add(hl.index);
      else selectedAiHighlights.delete(hl.index);
      invalidateAiPreview();
    };
    const span = document.createElement("span");
    const snippet = hl.text.length > 48 ? `${hl.text.slice(0, 48)}…` : hl.text;
    span.textContent = `${hl.participant_code ?? "Speaker"} · ${hl.time_range}: "${snippet}"`;
    row.append(cb, span);
    list.append(row);
  }
}

function renderDetail(d: JobDetailDto): void {
  currentDetail = d;
  $("no-job-selected").classList.add("hidden");
  $("job-detail").classList.remove("hidden");
  $("detail-title").textContent = d.interview_id;
  $("detail-meta").textContent = `${formatClock(d.duration_ms)} · ${d.marks.length} mark${d.marks.length === 1 ? "" : "s"} · ${d.turns.length} turn${d.turns.length === 1 ? "" : "s"}${d.last_export_format ? ` · Last export: ${d.last_export_format.toUpperCase()}` : ""}`;

  const trBtn = $<HTMLButtonElement>("btn-det-transcribe");
  const summary = snapshot?.jobs.find((j) => j.job_id === d.job_id);
  const isRecording = summary?.recording_status === "recording";
  const isPaused = Boolean(summary?.paused);
  const isBusy = Boolean(summary?.queued || summary?.transcribing || isRecording);
  trBtn.classList.toggle("hidden", !d.has_audio || d.has_raw_transcript || isBusy);
  trBtn.textContent = isPaused ? "Resume" : "Transcribe";

  const toggleBtn = $("btn-toggle-full-transcript");
  toggleBtn.classList.toggle("hidden", d.marks.length === 0);
  toggleBtn.textContent = showFullTranscript
    ? "Show marked moments only"
    : "Show full transcript";

  const marksList = $("marks-list");
  marksList.innerHTML = "";
  if (d.marks.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "No marked moments yet.";
    marksList.append(empty);
  } else {
    d.marks.forEach((mark, idx) => {
      const row = document.createElement("div");
      row.className = "mark-row";
      const label = document.createElement("span");
      label.className = "mono";
      label.textContent = `#${idx + 1} at ${formatClock(mark.offset_ms)}`;
      const playBtn = document.createElement("button");
      playBtn.className = "btn btn-sm";
      playBtn.textContent = "Replay -5s";
      playBtn.disabled = !d.has_audio;
      playBtn.onclick = () => api.replayMark(d.job_id, mark.offset_ms).catch((e) => showError(String(e)));
      row.append(label, playBtn);
      marksList.append(row);
    });
  }

  const codesList = $("speaker-codes-list");
  codesList.innerHTML = "";
  if (d.speakers.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "Assign a speaker label to a turn to give them a participant code (e.g. P01).";
    codesList.append(empty);
  } else {
    for (const label of d.speakers) {
      const row = document.createElement("div");
      row.className = "code-row";
      const lbl = document.createElement("span");
      lbl.textContent = label;
      const input = document.createElement("input");
      input.type = "text";
      input.value = d.participant_codes[label] ?? "";
      input.placeholder = "P01";
      input.style.width = "90px";
      const saveBtn = document.createElement("button");
      saveBtn.className = "btn btn-sm";
      saveBtn.textContent = "Save";
      saveBtn.onclick = async () => {
        try {
          showError(null);
          invalidateAiPreview();
          renderDetail(await api.setParticipantCode(d.job_id, label, input.value.trim()));
          showNotice(`Saved participant code for ${label}.`);
        } catch (e) {
          showError(String(e));
        }
      };
      row.append(lbl, input, saveBtn);
      codesList.append(row);
    }
  }

  const hlList = $("highlights-list");
  hlList.innerHTML = "";
  if (d.highlights.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "No highlights yet. Add one from any turn below.";
    hlList.append(empty);
  } else {
    for (const hl of d.highlights) {
      const row = document.createElement("div");
      row.className = "highlight-row";
      const text = document.createElement("div");
      text.textContent = `"${hl.text}"`;
      const meta = document.createElement("div");
      meta.className = "meta-text";
      meta.textContent = `${hl.participant_code ?? hl.speaker ?? "Unlabelled"} · ${hl.time_range} · ${hl.checked ? "Checked" : "Unchecked"}`;
      const actions = document.createElement("div");
      actions.className = "output-actions";

      const checkBtn = document.createElement("button");
      checkBtn.className = "btn btn-sm";
      checkBtn.textContent = hl.checked ? "Uncheck" : "Mark checked";
      checkBtn.onclick = async () => {
        try {
          invalidateAiPreview();
          renderDetail(await api.setHighlightChecked(d.job_id, hl.index, !hl.checked));
        } catch (e) {
          showError(String(e));
        }
      };

      const quoteBtn = document.createElement("button");
      quoteBtn.className = "btn btn-sm btn-primary";
      quoteBtn.textContent = "Copy coded quote";
      quoteBtn.disabled = !hl.checked;
      quoteBtn.onclick = async () => {
        try {
          showError(null);
          const q = await api.getCodedQuote(d.job_id, hl.index);
          const res = await api.copyPrivately(q);
          showNotice(res.ok ? `${res.message}: ${q}` : `Copy failed: ${res.message}. Quote: ${q}`);
        } catch (e) {
          showError(String(e));
        }
      };

      actions.append(checkBtn, quoteBtn);
      row.append(text, meta, actions);
      hlList.append(row);
    }
  }

  renderPassagePicker(d);

  const turnsList = $("turns-list");
  turnsList.innerHTML = "";
  const visibleTurns =
    !showFullTranscript && d.marks.length > 0
      ? d.turns.filter((turn) =>
          d.marks.some(
            (m) =>
              turn.end_ms >= Math.max(0, m.offset_ms - MARK_WINDOW_MS) &&
              turn.start_ms <= m.offset_ms + MARK_WINDOW_MS,
          ),
        )
      : d.turns;

  if (visibleTurns.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = d.has_raw_transcript
      ? d.turns.length > 0
        ? "No turns overlap the marked moments. Click Show full transcript to inspect all turns."
        : "Transcript has no words."
      : "No transcript yet. Click Transcribe above to run local speech recognition.";
    turnsList.append(empty);
  } else {
    for (const turn of visibleTurns) {
      const card = document.createElement("div");
      card.className = "turn-card";

      const head = document.createElement("div");
      head.className = "turn-head";
      const spk = document.createElement("span");
      spk.className = "turn-speaker";
      const spkLabel = turn.participant_code ?? turn.speaker ?? "Unlabelled";
      spk.textContent = `[${formatClock(turn.start_ms)}–${formatClock(turn.end_ms)}] ${spkLabel}`;
      head.append(spk);

      const words = document.createElement("div");
      words.className = "turn-words";
      words.textContent = turn.text;

      const controls = document.createElement("div");
      controls.className = "turn-controls";

      const spkInput = document.createElement("input");
      spkInput.type = "text";
      spkInput.placeholder = "Speaker label";
      spkInput.value = turn.speaker ?? "";
      spkInput.style.width = "105px";
      const assignBtn = document.createElement("button");
      assignBtn.className = "btn btn-sm";
      assignBtn.textContent = "Set speaker";
      assignBtn.onclick = async () => {
        try {
          const val = spkInput.value.trim();
          invalidateAiPreview();
          renderDetail(await api.assignSpeaker(d.job_id, turn.first_word, turn.last_word, val || null));
        } catch (e) {
          showError(String(e));
        }
      };

      const hlBtn = document.createElement("button");
      hlBtn.className = "btn btn-sm";
      hlBtn.textContent = "Highlight";
      hlBtn.onclick = async () => {
        try {
          invalidateAiPreview();
          renderDetail(await api.addHighlight(d.job_id, turn.first_word, turn.last_word, false));
          showNotice("Added highlight. Mark checked after replaying audio.");
        } catch (e) {
          showError(String(e));
        }
      };

      controls.append(spkInput, assignBtn, hlBtn);

      if (turn.boundary_ms_after !== null) {
        const bReplay = document.createElement("button");
        bReplay.className = "btn btn-sm";
        bReplay.textContent = "Replay boundary ±2s";
        bReplay.disabled = !d.has_audio;
        bReplay.onclick = () => api.replayBoundary(d.job_id, turn.index).catch((e) => showError(String(e)));

        const toNext = document.createElement("button");
        toNext.className = "btn btn-sm";
        toNext.textContent = "Shift last word →";
        toNext.onclick = async () => {
          try {
            invalidateAiPreview();
            renderDetail(await api.moveWords(d.job_id, turn.index, "next", 1));
          } catch (e) {
            showError(String(e));
          }
        };

        const toPrev = document.createElement("button");
        toPrev.className = "btn btn-sm";
        toPrev.textContent = "← Shift first word back";
        toPrev.onclick = async () => {
          try {
            invalidateAiPreview();
            renderDetail(await api.moveWords(d.job_id, turn.index, "previous", 1));
          } catch (e) {
            showError(String(e));
          }
        };

        controls.append(bReplay, toNext, toPrev);
      }

      card.append(head, words, controls);
      turnsList.append(card);
    }
  }
}

async function loadModels(): Promise<void> {
  const models: ModelInfoDto[] = await api.listModels();
  const list = $("models-list");
  list.innerHTML = "";
  for (const m of models) {
    const row = document.createElement("div");
    row.className = "model-row";
    const left = document.createElement("div");
    left.className = "job-main";
    const title = document.createElement("div");
    title.className = "job-title";
    title.textContent = `${m.name} (${m.file})`;
    const sub = document.createElement("div");
    sub.className = "job-sub mono";
    sub.textContent = `${formatBytes(m.size)} · SHA-256 ${m.sha256.slice(0, 12)}…`;
    left.append(title, sub);

    const badge = document.createElement("span");
    badge.className = m.installed ? "badge badge-ok" : "badge badge-muted";
    badge.textContent = m.installed ? "Installed" : "Not installed";

    row.append(left, badge);
    list.append(row);
  }
}

async function init(): Promise<void> {
  const s = await api.getSnapshot();
  renderSidebar(s);
  await api.onStateChanged((next) => {
    renderSidebar(next);
    if (currentDetail) {
      const updated = next.jobs.find((j) => j.job_id === currentDetail!.job_id);
      if (!updated) {
        currentDetail = null;
        selectedAiHighlights.clear();
        invalidateAiPreview();
        $("job-detail").classList.add("hidden");
        $("no-job-selected").classList.remove("hidden");
      } else if (updated.has_raw_transcript && !currentDetail.has_raw_transcript) {
        selectJob(updated.job_id).catch(() => {});
      } else {
        // Update only status action controls so active edits keep their focus and draft text.
        const trBtn = $<HTMLButtonElement>("btn-det-transcribe");
        const isRecording = updated.recording_status === "recording";
        const isBusy = updated.queued || updated.transcribing || isRecording;
        trBtn.classList.toggle("hidden", !currentDetail.has_audio || currentDetail.has_raw_transcript || isBusy);
        trBtn.textContent = updated.paused ? "Resume" : "Transcribe";
      }
    }
  });
  await api.onSelectJob((jobId) => {
    switchTab("review");
    selectJob(jobId);
  });

  const params = new URLSearchParams(window.location.search);
  const initialJob = params.get("job");
  if (initialJob) {
    await selectJob(initialJob);
  }

  document.querySelectorAll<HTMLButtonElement>(".review-tabs .seg-btn").forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.tab as "review" | "models" | "storage");
  });

  $("btn-close-window").onclick = () => api.closeReviewWindow().catch(() => {});
  $("btn-reload-jobs").onclick = async () => renderSidebar(await api.getSnapshot());
  $("btn-stop-playback").onclick = () => api.stopPlayback().catch(() => {});
  $("btn-toggle-full-transcript").onclick = () => {
    if (!currentDetail) return;
    showFullTranscript = !showFullTranscript;
    renderDetail(currentDetail);
  };

  $("btn-det-transcribe").onclick = async () => {
    if (!currentDetail) return;
    const summary = snapshot?.jobs.find((j) => j.job_id === currentDetail!.job_id);
    try {
      showError(null);
      if (summary?.paused) {
        renderSidebar(await api.resumeQueue());
        showNotice("Resumed transcription.");
      } else {
        renderSidebar(await api.enqueueTranscription(currentDetail.job_id));
        showNotice("Queued for background transcription.");
      }
    } catch (e) {
      showError(String(e));
    }
  };

  $("btn-det-docx").onclick = async () => {
    if (!currentDetail) return;
    const dest = await save({
      defaultPath: `${currentDetail.job_id}.docx`,
      filters: [{ name: "Word Document", extensions: ["docx"] }],
    });
    if (!dest) return;
    try {
      showNotice(await api.exportJob(currentDetail.job_id, "docx", dest));
    } catch (e) {
      showError(String(e));
    }
  };

  $("btn-det-md").onclick = async () => {
    if (!currentDetail) return;
    const notes = snapshot?.settings.notes_folder;
    const dest = await save({
      defaultPath: notes ? `${notes}\\${currentDetail.job_id}.md` : `${currentDetail.job_id}.md`,
      filters: [{ name: "Markdown", extensions: ["md"] }],
    });
    if (!dest) return;
    try {
      showNotice(await api.exportJob(currentDetail.job_id, "markdown", dest));
    } catch (e) {
      showError(String(e));
    }
  };

  $("btn-det-export-other").onclick = async () => {
    if (!currentDetail) return;
    const fmt = $<HTMLSelectElement>("det-export-format").value as ExportFormat;
    const dest = await save({
      defaultPath: `${currentDetail.job_id}.${fmt}`,
      filters: [{ name: fmt.toUpperCase(), extensions: [fmt] }],
    });
    if (!dest) return;
    try {
      showNotice(await api.exportJob(currentDetail.job_id, fmt, dest));
    } catch (e) {
      showError(String(e));
    }
  };

  $("btn-det-portable").onclick = async () => {
    if (!currentDetail) return;
    const dest = await open({ directory: true });
    if (typeof dest !== "string") return;
    try {
      showNotice(await api.exportPortableJob(currentDetail.job_id, dest));
    } catch (e) {
      showError(String(e));
    }
  };

  $("btn-det-delete").onclick = () => {
    if (!currentDetail) return;
    pendingDeleteJobId = currentDetail.job_id;
    $("confirm-title").textContent = `Delete "${currentDetail.interview_id}"?`;
    $("confirm-modal").classList.remove("hidden");
  };
  $("btn-confirm-cancel").onclick = () => {
    pendingDeleteJobId = null;
    $("confirm-modal").classList.add("hidden");
  };
  $("btn-confirm-ok").onclick = async () => {
    if (!pendingDeleteJobId) return;
    const id = pendingDeleteJobId;
    pendingDeleteJobId = null;
    $("confirm-modal").classList.add("hidden");
    try {
      const updated = await api.deleteJob(id);
      renderSidebar(updated);
      currentDetail = null;
      selectedAiHighlights.clear();
      invalidateAiPreview();
      $("job-detail").classList.add("hidden");
      $("no-job-selected").classList.remove("hidden");
      showNotice("Interview deleted.");
    } catch (e) {
      showError(String(e));
    }
  };

  $<HTMLInputElement>("rev-redactions").oninput = () => invalidateAiPreview();
  $("btn-rev-ai-preview").onclick = async () => {
    if (!currentDetail) return;
    const reqJob = currentDetail.job_id;
    const chosen = [...selectedAiHighlights];
    if (chosen.length === 0) {
      invalidateAiPreview();
      showError("Select at least one checked highlight first.");
      return;
    }
    const terms = $<HTMLInputElement>("rev-redactions")
      .value.split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    const seq = ++previewSeq;
    const ta = $<HTMLTextAreaElement>("rev-ai-text");
    try {
      const pack = await api.previewPromptPack(reqJob, chosen, terms);
      if (seq !== previewSeq || currentDetail?.job_id !== reqJob) return;
      ta.value = pack;
      ta.classList.remove("hidden");
      $<HTMLButtonElement>("btn-rev-ai-copy").disabled = false;
      showError(null);
    } catch (e) {
      if (seq !== previewSeq) return;
      invalidateAiPreview();
      showError(String(e));
    }
  };
  $("btn-rev-ai-copy").onclick = async () => {
    const ta = $<HTMLTextAreaElement>("rev-ai-text");
    if (!ta.value) {
      showError("Preview the AI chat text first.");
      return;
    }
    const res = await api.copyPrivately(ta.value);
    if (res.ok) {
      showNotice(`${res.message} Paste manually into your chosen chat.`);
    } else {
      showError(`Copy failed: ${res.message}. Text stays visible below.`);
    }
  };

  $("btn-import-model").onclick = async () => {
    const picked = await open({ filters: [{ name: "GGML Model", extensions: ["bin"] }] });
    if (typeof picked !== "string") return;
    try {
      showError(null);
      const info = await api.importModel(picked);
      showNotice(`Verified and installed ${info.name} (${info.file}).`);
      await loadModels();
    } catch (e) {
      showError(String(e));
    }
  };
}

applyAppearance();
bendGlass(document, { overText: true });
init().catch((e) => showError(String(e)));
