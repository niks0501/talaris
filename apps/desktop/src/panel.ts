import { open, save } from "@tauri-apps/plugin-dialog";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { api, formatClock } from "./api";
import type { AppSnapshotDto, ExportFormat, JobSummaryDto, SettingsDto } from "./types";

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

let snapshot: AppSnapshotDto | null = null;
let selectedJobId: string | null = null;
let stopInFlight = false;
let recordTick: number | null = null;

function showError(message: string | null): void {
  const el = $("banner-error");
  if (!message) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.textContent = message;
  el.classList.remove("hidden");
}

function render(s: AppSnapshotDto): void {
  snapshot = s;

  const dot = $("status-dot");
  dot.classList.remove("recording", "transcribing");
  const micBadge = $("mic-badge");
  const recBtn = $<HTMLButtonElement>("btn-record");
  const markBtn = $<HTMLButtonElement>("btn-mark");
  const captureStatus = $("capture-status");
  const savedPill = $("saved-pill");

  if (s.recording.active) {
    dot.classList.add("recording");
    micBadge.textContent = "Mic live";
    micBadge.className = "badge badge-danger";
    recBtn.textContent = "Stop recording";
    recBtn.disabled = stopInFlight;
    markBtn.disabled = false;
    captureStatus.textContent = s.recording.problem
      ? s.recording.problem
      : `Recording ${formatClock(s.recording.duration_ms)}`;
    savedPill.classList.add("hidden");
  } else {
    if (s.queue.status === "running") {
      dot.classList.add("transcribing");
    }
    micBadge.textContent = "Mic off";
    micBadge.className = "badge badge-muted";
    recBtn.textContent = "Start recording";
    recBtn.disabled = false;
    markBtn.disabled = true;
    captureStatus.textContent = s.recording.saved_banner
      ? s.recording.saved_banner
      : "Ready. Microphone is off.";
    if (s.recording.saved_banner) {
      savedPill.classList.remove("hidden");
    } else {
      savedPill.classList.add("hidden");
    }
  }

  // Shortcut hint
  const hint = $("shortcut-hint");
  hint.innerHTML = "";
  hint.append("Wake: ");
  const k1 = document.createElement("kbd");
  k1.textContent = s.settings.wake_shortcut;
  hint.append(k1, " · Mark: ");
  const k2 = document.createElement("kbd");
  k2.textContent = s.settings.mark_shortcut;
  hint.append(k2);

  // Separate startup recovery banner
  const recoveryBanner = $("banner-recovery");
  const recoveryList = $("recovery-list");
  if (s.recovery.length > 0) {
    recoveryList.innerHTML = "";
    for (const item of s.recovery) {
      const row = document.createElement("div");
      if (item.error) {
        row.textContent = `${item.interview_id}: could not recover (${item.error})`;
      } else {
        row.textContent = `${item.interview_id}: recovered ${formatClock(item.duration_ms ?? 0)} of audio`;
      }
      recoveryList.append(row);
    }
    recoveryBanner.classList.remove("hidden");
  } else {
    recoveryBanner.classList.add("hidden");
  }

  // Queue state & mode toggle
  $("btn-mode-quiet").classList.toggle("seg-active", s.settings.mode === "quiet");
  $("btn-mode-fast").classList.toggle("seg-active", s.settings.mode === "fast");
  const q = s.queue;
  const qStatus = $("queue-status");
  if (q.status === "running") {
    qStatus.textContent = `Transcribing ${q.active_interview_id ?? "job"} · chunk ${q.done_chunks}/${q.total_chunks} (${q.mode === "quiet" ? "Work quietly" : "Finish faster"})`;
  } else if (q.status === "paused") {
    qStatus.textContent = `Paused ${q.active_interview_id ?? "job"} · ${q.done_chunks}/${q.total_chunks} saved. Recognizer unloaded.`;
  } else if (q.status === "queued") {
    qStatus.textContent = `Queued (${q.queued_job_ids.length} waiting).`;
  } else if (q.status === "failed" && q.last_error) {
    qStatus.textContent = `Stopped: ${q.last_error}`;
  } else if (q.status === "cancelled") {
    qStatus.textContent = "Cancelled. Recognizer unloaded.";
  } else {
    qStatus.textContent = "Idle. Recognizer unloaded.";
  }
  $<HTMLButtonElement>("btn-queue-pause").disabled = q.status !== "running";
  $<HTMLButtonElement>("btn-queue-resume").disabled =
    q.status !== "paused" && !(q.status === "failed" && q.active_job_id !== null);
  $<HTMLButtonElement>("btn-queue-cancel").disabled =
    q.status !== "running" && q.status !== "paused" && q.status !== "queued";

  // Jobs list
  const jobsList = $("jobs-list");
  jobsList.innerHTML = "";
  if (s.jobs.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "No interviews yet.";
    jobsList.append(empty);
  } else {
    for (const job of s.jobs.slice(0, 8)) {
      jobsList.append(buildJobRow(job));
    }
  }

  // Sync warning if jobs root is inside a synced folder
  if (s.jobs_root_sync_warning) {
    showError(`Local storage warning: ${s.jobs_root_sync_warning}`);
  }
}

function buildJobRow(job: JobSummaryDto): HTMLElement {
  const row = document.createElement("div");
  row.className = "job-row";

  const main = document.createElement("div");
  main.className = "job-main";
  const title = document.createElement("div");
  title.className = "job-title";
  title.textContent = job.interview_id;
  const sub = document.createElement("div");
  sub.className = "job-sub";
  const parts: string[] = [formatClock(job.duration_ms)];
  if (job.mark_count > 0) parts.push(`${job.mark_count} mark${job.mark_count === 1 ? "" : "s"}`);
  if (job.transcribing) {
    parts.push(`Transcribing ${job.chunks_done}/${job.chunks_total}`);
  } else if (job.queued) {
    parts.push("Queued");
  } else if (job.has_raw_transcript) {
    parts.push("Ready");
  } else if (job.recording_status === "recovered") {
    parts.push("Recovered");
  } else if (job.recording_status === "finished") {
    parts.push("Saved");
  }
  sub.textContent = parts.join(" · ");
  main.append(title, sub);

  const actions = document.createElement("div");
  actions.className = "job-actions";

  if (job.has_raw_transcript) {
    const outBtn = document.createElement("button");
    outBtn.className = "btn btn-sm btn-primary";
    outBtn.textContent = "Output";
    outBtn.onclick = () => openReadyOutput(job);
    actions.append(outBtn);
  } else if (job.has_audio && !job.queued && !job.transcribing && job.recording_status !== "recording") {
    const trBtn = document.createElement("button");
    trBtn.className = "btn btn-sm";
    trBtn.textContent = "Transcribe";
    trBtn.onclick = async () => {
      try {
        showError(null);
        render(await api.enqueueTranscription(job.job_id));
      } catch (e) {
        showError(String(e));
      }
    };
    actions.append(trBtn);
  }

  const revBtn = document.createElement("button");
  revBtn.className = "btn btn-sm";
  revBtn.textContent = "Review";
  revBtn.onclick = () => api.openReviewWindow(job.job_id).catch((e) => showError(String(e)));
  actions.append(revBtn);

  row.append(main, actions);
  return row;
}

function openReadyOutput(job: JobSummaryDto): void {
  selectedJobId = job.job_id;
  $("ready-title").textContent = `Output: ${job.interview_id}`;
  const lastFmt = job.last_export_format ?? snapshot?.settings.last_export_format ?? "docx";
  $("output-meta").textContent = `Last format: ${lastFmt.toUpperCase()} · ${job.checked_highlight_count} checked highlight${job.checked_highlight_count === 1 ? "" : "s"}`;
  $("copy-fallback").classList.add("hidden");
  $("ready-output-drawer").classList.remove("hidden");
  $("ai-chat-drawer").classList.add("hidden");
  $("settings-drawer").classList.add("hidden");
}

function populateSettings(s: SettingsDto): void {
  $<HTMLInputElement>("set-wake").value = s.wake_shortcut;
  $<HTMLInputElement>("set-mark").value = s.mark_shortcut;
  $<HTMLInputElement>("set-whisper").value = s.whisper_cli_path;
  $<HTMLSelectElement>("set-model").value = s.model_name;
  $<HTMLInputElement>("set-language").value = s.language;
  $<HTMLInputElement>("set-notes").value = s.notes_folder;
}

async function handlePrivateCopy(text: string, fallbackBox: boolean): Promise<void> {
  const res = await api.copyPrivately(text);
  if (res.ok) {
    $("output-meta").textContent = res.message;
    if (fallbackBox) $("copy-fallback").classList.add("hidden");
    return;
  }
  // Keep text visible on copy failure with a clear message.
  $("copy-fallback-msg").textContent = `Copy failed: ${res.message}. Your text stays visible below.`;
  $<HTMLTextAreaElement>("copy-fallback-text").value = res.text;
  $("copy-fallback").classList.remove("hidden");
}

async function updateAiPreview(): Promise<void> {
  if (!selectedJobId) return;
  const detail = await api.getJobDetail(selectedJobId);
  const checked = detail.highlights.filter((h) => h.checked).map((h) => h.index);
  const terms = $<HTMLInputElement>("ai-redactions")
    .value.split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (checked.length === 0) {
    $<HTMLTextAreaElement>("ai-preview-text").value = "";
    $("ai-copy-status").textContent = "Check at least one highlight in Review first.";
    return;
  }
  const pack = await api.previewPromptPack(selectedJobId, checked, terms);
  $<HTMLTextAreaElement>("ai-preview-text").value = pack;
  $("ai-copy-status").textContent = "Preview updated. Nothing is uploaded or auto-pasted.";
}

async function init(): Promise<void> {
  render(await api.getSnapshot());
  await api.onStateChanged(render);

  // Refresh elapsed timer smoothly while recording
  recordTick = window.setInterval(async () => {
    if (snapshot?.recording.active) {
      try {
        render(await api.getSnapshot());
      } catch {
        // Ignore transient poll errors while closing
      }
    }
  }, 500);

  window.addEventListener("beforeunload", () => {
    if (recordTick !== null) window.clearInterval(recordTick);
  });

  // Escape hides panel to tray (destroying WebView2)
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      api.hidePanel().catch(() => {});
    }
  });

  // Drag-and-drop import via Tauri native drag-drop event
  const dropZone = $("drop-zone");
  const webview = getCurrentWebviewWindow();
  await webview.onDragDropEvent(async (event) => {
    if (event.payload.type === "over" || event.payload.type === "enter") {
      dropZone.classList.add("drag-over");
    } else if (event.payload.type === "leave") {
      dropZone.classList.remove("drag-over");
    } else if (event.payload.type === "drop") {
      dropZone.classList.remove("drag-over");
      for (const path of event.payload.paths) {
        try {
          showError(null);
          render(await api.importAudio(path, true));
        } catch (err) {
          showError(String(err));
        }
      }
    }
  });

  $("btn-hide").onclick = () => api.hidePanel().catch((e) => showError(String(e)));
  $("btn-open-review").onclick = () => api.openReviewWindow(selectedJobId ?? undefined).catch((e) => showError(String(e)));
  $("btn-dismiss-recovery").onclick = async () => {
    await api.dismissRecovery();
    render(await api.getSnapshot());
  };
  $("btn-refresh").onclick = async () => render(await api.getSnapshot());

  // Record / debounced Stop showing Saved immediately before transcription
  $("btn-record").onclick = async () => {
    if (!snapshot) return;
    showError(null);
    if (snapshot.recording.active) {
      if (stopInFlight) return;
      stopInFlight = true;
      $<HTMLButtonElement>("btn-record").disabled = true;
      $("saved-pill").classList.remove("hidden");
      $("capture-status").textContent = "Saving recording...";
      try {
        render(await api.stopRecording());
      } catch (e) {
        showError(String(e));
      } finally {
        stopInFlight = false;
      }
    } else {
      try {
        render(await api.startRecording());
      } catch (e) {
        showError(String(e));
      }
    }
  };

  $("btn-mark").onclick = async () => {
    try {
      showError(null);
      render(await api.markMoment());
    } catch (e) {
      showError(String(e));
    }
  };

  $("btn-import").onclick = async () => {
    const picked = await open({
      multiple: true,
      filters: [{ name: "Audio", extensions: ["wav", "m4a", "mp3", "flac", "ogg"] }],
    });
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    for (const p of paths) {
      try {
        showError(null);
        render(await api.importAudio(p, true));
      } catch (e) {
        showError(String(e));
      }
    }
  };

  // Queue controls
  $("btn-mode-quiet").onclick = async () => render(await api.setQueueMode("quiet"));
  $("btn-mode-fast").onclick = async () => render(await api.setQueueMode("fast"));
  $("btn-queue-pause").onclick = async () => render(await api.pauseQueue());
  $("btn-queue-resume").onclick = async () => render(await api.resumeQueue());
  $("btn-queue-cancel").onclick = async () => render(await api.cancelQueue());

  // Ready output drawer
  $("btn-close-ready").onclick = () => $("ready-output-drawer").classList.add("hidden");
  $("btn-save-docx").onclick = async () => {
    if (!selectedJobId) return;
    const dest = await save({
      defaultPath: `${selectedJobId}.docx`,
      filters: [{ name: "Word Document", extensions: ["docx"] }],
    });
    if (!dest) return;
    try {
      showError(null);
      const msg = await api.exportJob(selectedJobId, "docx" as ExportFormat, dest);
      $("output-meta").textContent = msg;
      render(await api.getSnapshot());
    } catch (e) {
      showError(String(e));
    }
  };
  $("btn-save-md").onclick = async () => {
    if (!selectedJobId) return;
    const notesFolder = snapshot?.settings.notes_folder;
    const dest = await save({
      defaultPath: notesFolder ? `${notesFolder}\\${selectedJobId}.md` : `${selectedJobId}.md`,
      filters: [{ name: "Markdown", extensions: ["md"] }],
    });
    if (!dest) return;
    try {
      showError(null);
      const msg = await api.exportJob(selectedJobId, "markdown" as ExportFormat, dest);
      $("output-meta").textContent = msg;
      render(await api.getSnapshot());
    } catch (e) {
      showError(String(e));
    }
  };
  $("btn-copy-private").onclick = async () => {
    if (!selectedJobId) return;
    try {
      showError(null);
      const fmt: ExportFormat = "txt";
      const text = await api.getJobTextPreview(selectedJobId, fmt);
      await handlePrivateCopy(text, true);
    } catch (e) {
      showError(String(e));
    }
  };
  $("btn-ai-preview").onclick = async () => {
    $("ready-output-drawer").classList.add("hidden");
    $("ai-chat-drawer").classList.remove("hidden");
    try {
      await updateAiPreview();
    } catch (e) {
      $("ai-copy-status").textContent = String(e);
    }
  };

  // AI chat drawer
  $("btn-close-ai").onclick = () => $("ai-chat-drawer").classList.add("hidden");
  $("btn-ai-refresh").onclick = async () => {
    try {
      await updateAiPreview();
    } catch (e) {
      $("ai-copy-status").textContent = String(e);
    }
  };
  $("btn-ai-copy").onclick = async () => {
    const text = $<HTMLTextAreaElement>("ai-preview-text").value;
    if (!text) {
      $("ai-copy-status").textContent = "Update the preview first.";
      return;
    }
    const res = await api.copyPrivately(text);
    $("ai-copy-status").textContent = res.ok
      ? `${res.message} Paste manually into your chosen chat.`
      : `Copy failed: ${res.message}. Text stays visible above.`;
  };

  // Settings drawer
  $("btn-settings").onclick = () => {
    if (!snapshot) return;
    populateSettings(snapshot.settings);
    $("settings-status").textContent = "";
    $("settings-drawer").classList.remove("hidden");
    $("ready-output-drawer").classList.add("hidden");
    $("ai-chat-drawer").classList.add("hidden");
  };
  $("btn-close-settings").onclick = () => $("settings-drawer").classList.add("hidden");
  $("btn-pick-whisper").onclick = async () => {
    const picked = await open({ filters: [{ name: "Executable", extensions: ["exe"] }] });
    if (typeof picked === "string") $<HTMLInputElement>("set-whisper").value = picked;
  };
  $("btn-pick-notes").onclick = async () => {
    const picked = await open({ directory: true });
    if (typeof picked === "string") $<HTMLInputElement>("set-notes").value = picked;
  };
  $("btn-save-settings").onclick = async () => {
    if (!snapshot) return;
    const updated: SettingsDto = {
      ...snapshot.settings,
      wake_shortcut: $<HTMLInputElement>("set-wake").value.trim(),
      mark_shortcut: $<HTMLInputElement>("set-mark").value.trim(),
      whisper_cli_path: $<HTMLInputElement>("set-whisper").value.trim(),
      model_name: $<HTMLSelectElement>("set-model").value,
      language: $<HTMLInputElement>("set-language").value.trim() || "auto",
      notes_folder: $<HTMLInputElement>("set-notes").value.trim(),
    };
    try {
      showError(null);
      render(await api.saveSettings(updated));
      $("settings-status").textContent = "Settings saved.";
    } catch (e) {
      $("settings-status").textContent = String(e);
    }
  };
  $("btn-open-models").onclick = () => api.openReviewWindow(selectedJobId ?? undefined).catch((e) => showError(String(e)));
}

init().catch((err) => showError(String(err)));
