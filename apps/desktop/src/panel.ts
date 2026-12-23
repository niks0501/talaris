import { open, save } from "@tauri-apps/plugin-dialog";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { api, formatClock } from "./api";
import { applyAppearance } from "./appearance";
import type {
  AppSnapshotDto,
  ExportFormat,
  JobDetailDto,
  JobSummaryDto,
  RecordingStatusDto,
  SettingsDto,
} from "./types";

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

let snapshot: AppSnapshotDto | null = null;
let selectedJobId: string | null = null;
let selectedDetail: JobDetailDto | null = null;
let selectedAiHighlights = new Set<number>();
let initializedAiJobs = new Set<string>();
let previewSeq = 0;
let pickerSeq = 0;
let recordTransitionInFlight = false;
let stopCooldownUntil = 0;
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

function applyRecordingTelemetry(rec: RecordingStatusDto): void {
  const dot = $("status-dot");
  const micBadge = $("mic-badge");
  const recBtn = $<HTMLButtonElement>("btn-record");
  const markBtn = $<HTMLButtonElement>("btn-mark");
  const captureStatus = $("capture-status");
  const savedPill = $("saved-pill");
  const meterFill = $("level-meter-fill");

  dot.classList.remove("recording", "transcribing");
  if (rec.active) {
    dot.classList.add("recording");
    micBadge.textContent = "Mic live";
    micBadge.className = "badge badge-danger";
    recBtn.textContent = "Stop recording";
    recBtn.disabled = recordTransitionInFlight;
    markBtn.disabled = false;
    captureStatus.textContent = rec.problem
      ? rec.problem
      : `Recording ${formatClock(rec.duration_ms)}`;
    savedPill.classList.add("hidden");
    meterFill.style.width = `${Math.round(Math.min(1, Math.max(0, rec.input_level)) * 100)}%`;
  } else {
    if (snapshot?.queue.status === "running") {
      dot.classList.add("transcribing");
    }
    micBadge.textContent = "Mic off";
    micBadge.className = "badge badge-muted";
    recBtn.textContent = "Start recording";
    recBtn.disabled = recordTransitionInFlight;
    markBtn.disabled = true;
    captureStatus.textContent = rec.saved_banner
      ? rec.saved_banner
      : "Ready. Microphone is off.";
    savedPill.classList.toggle("hidden", !rec.saved_banner);
    meterFill.style.width = "0%";
  }
}

function invalidateAiPreview(reason?: string): void {
  previewSeq += 1;
  $<HTMLTextAreaElement>("ai-preview-text").value = "";
  $<HTMLButtonElement>("btn-ai-copy").disabled = true;
  if (reason) {
    $("ai-copy-status").textContent = reason;
  }
}

function render(s: AppSnapshotDto): void {
  snapshot = s;
  applyRecordingTelemetry(s.recording);

  const hint = $("shortcut-hint");
  hint.innerHTML = "";
  hint.append("Wake: ");
  const k1 = document.createElement("kbd");
  k1.textContent = s.settings.wake_shortcut;
  hint.append(k1, " · Mark: ");
  const k2 = document.createElement("kbd");
  k2.textContent = s.settings.mark_shortcut;
  hint.append(k2);

  const recoveryBanner = $("banner-recovery");
  const recoveryList = $("recovery-list");
  if (s.recovery.length > 0) {
    recoveryList.innerHTML = "";
    for (const item of s.recovery) {
      const row = document.createElement("div");
      row.textContent = item.error
        ? `${item.interview_id}: could not recover (${item.error})`
        : `${item.interview_id}: recovered ${formatClock(item.duration_ms ?? 0)} of audio`;
      recoveryList.append(row);
    }
    recoveryBanner.classList.remove("hidden");
  } else {
    recoveryBanner.classList.add("hidden");
  }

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
  $<HTMLButtonElement>("btn-queue-resume").disabled = !q.paused_job_id;
  $<HTMLButtonElement>("btn-queue-cancel").disabled =
    q.status !== "running" && q.status !== "paused" && q.status !== "queued";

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

  const defaultBtn = $<HTMLButtonElement>("btn-save-default");
  const activeJob = selectedJobId ? s.jobs.find((j) => j.job_id === selectedJobId) : undefined;
  if (selectedJobId && !activeJob) {
    selectedJobId = null;
    selectedDetail = null;
    selectedAiHighlights.clear();
    invalidateAiPreview("Selected interview was removed.");
    $("ready-output-drawer").classList.add("hidden");
    $("ai-chat-drawer").classList.add("hidden");
  }
  const lastFmt = activeJob?.last_export_format ?? s.settings.last_export_format;
  defaultBtn.textContent = `Save ${lastFmt.toUpperCase()} (last)`;
  defaultBtn.dataset.format = lastFmt;

  if (s.jobs_root_sync_warning) {
    showError(`Local storage warning: ${s.jobs_root_sync_warning}`);
  } else if (s.last_error) {
    showError(s.last_error);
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
  } else if (job.paused) {
    parts.push("Paused");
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
  } else if (job.paused) {
    const resumeBtn = document.createElement("button");
    resumeBtn.className = "btn btn-sm btn-primary";
    resumeBtn.textContent = "Resume";
    resumeBtn.onclick = async () => {
      try {
        showError(null);
        render(await api.resumeQueue());
      } catch (e) {
        showError(String(e));
      }
    };
    actions.append(resumeBtn);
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
  if (selectedJobId !== job.job_id) {
    selectedDetail = null;
    selectedAiHighlights.clear();
    invalidateAiPreview();
  }
  selectedJobId = job.job_id;
  $("ready-title").textContent = `Output: ${job.interview_id}`;
  const lastFmt = job.last_export_format ?? snapshot?.settings.last_export_format ?? "docx";
  const defaultBtn = $<HTMLButtonElement>("btn-save-default");
  defaultBtn.textContent = `Save ${lastFmt.toUpperCase()} (last)`;
  defaultBtn.dataset.format = lastFmt;
  $("output-meta").textContent = `Last format: ${lastFmt.toUpperCase()} · ${job.checked_highlight_count} checked highlight${job.checked_highlight_count === 1 ? "" : "s"}`;
  $("quote-picker").classList.add("hidden");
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
  updateRamAdvice(s.model_name);
}

function updateRamAdvice(modelName: string): void {
  const el = $("ram-advice");
  if (modelName === "Medium") {
    el.textContent = "Medium uses high RAM. If typing slows down, pick Small, Base (~388 MB RAM), or export the job folder.";
  } else if (modelName === "Base" || modelName === "Tiny") {
    el.textContent = `${modelName} keeps memory use low on constrained PCs.`;
  } else {
    el.textContent = "Short on memory? Switch to Base (~388 MB RAM) or export the job folder to transcribe on another PC.";
  }
}

async function handlePrivateCopy(text: string): Promise<void> {
  const res = await api.copyPrivately(text);
  if (res.ok) {
    $("output-meta").textContent = res.message;
    $("copy-fallback").classList.add("hidden");
    return;
  }
  $("copy-fallback-msg").textContent = `Copy failed: ${res.message}. Your text stays visible below.`;
  $<HTMLTextAreaElement>("copy-fallback-text").value = res.text;
  $("copy-fallback").classList.remove("hidden");
}

async function saveWithFormat(format: ExportFormat): Promise<void> {
  if (!selectedJobId) return;
  const notesFolder = snapshot?.settings.notes_folder;
  const defaultPath =
    format === "markdown" && notesFolder
      ? `${notesFolder}\\${selectedJobId}.md`
      : `${selectedJobId}.${format === "markdown" ? "md" : format}`;
  const dest = await save({
    defaultPath,
    filters: [{ name: format.toUpperCase(), extensions: [format === "markdown" ? "md" : format] }],
  });
  if (!dest) return;
  try {
    showError(null);
    const msg = await api.exportJob(selectedJobId, format, dest);
    $("output-meta").textContent = msg;
  } catch (e) {
    showError(String(e));
  }
}

async function loadPassagePicker(): Promise<void> {
  if (!selectedJobId) return;
  const reqJob = selectedJobId;
  const seq = ++pickerSeq;
  const detail = await api.getJobDetail(reqJob);
  if (seq !== pickerSeq || reqJob !== selectedJobId) return;
  selectedDetail = detail;
  const checked = detail.highlights.filter((h) => h.checked);
  const validIndices = new Set(checked.map((h) => h.index));
  selectedAiHighlights = new Set(
    [...selectedAiHighlights].filter((i) => validIndices.has(i)),
  );
  if (!initializedAiJobs.has(reqJob)) {
    initializedAiJobs.add(reqJob);
    for (const h of checked) selectedAiHighlights.add(h.index);
  }
  const container = $("ai-passage-list");
  container.innerHTML = "";
  if (checked.length === 0) {
    const empty = document.createElement("div");
    empty.className = "meta-text";
    empty.textContent = "Check at least one highlight in Review first.";
    container.append(empty);
    return;
  }
  for (const hl of checked) {
    const row = document.createElement("label");
    row.className = "picker-row";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = selectedAiHighlights.has(hl.index);
    cb.onchange = () => {
      if (cb.checked) selectedAiHighlights.add(hl.index);
      else selectedAiHighlights.delete(hl.index);
      invalidateAiPreview("Selection changed. Update preview before copying.");
    };
    const span = document.createElement("span");
    const snippet = hl.text.length > 52 ? `${hl.text.slice(0, 52)}…` : hl.text;
    span.textContent = `${hl.participant_code ?? "Speaker"} · ${hl.time_range}: "${snippet}"`;
    row.append(cb, span);
    container.append(row);
  }
}

async function updateAiPreview(): Promise<void> {
  if (!selectedJobId) return;
  const reqJob = selectedJobId;
  if (!selectedDetail || selectedDetail.job_id !== reqJob) {
    await loadPassagePicker();
  }
  if (reqJob !== selectedJobId) return;
  const chosen = [...selectedAiHighlights];
  if (chosen.length === 0) {
    invalidateAiPreview("Select at least one checked highlight first.");
    return;
  }
  const terms = $<HTMLInputElement>("ai-redactions")
    .value.split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const seq = ++previewSeq;
  try {
    const pack = await api.previewPromptPack(reqJob, chosen, terms);
    if (seq !== previewSeq || reqJob !== selectedJobId) return;
    $<HTMLTextAreaElement>("ai-preview-text").value = pack;
    $<HTMLButtonElement>("btn-ai-copy").disabled = false;
    $("ai-copy-status").textContent = "Preview ready. Nothing is uploaded or auto-pasted.";
  } catch (e) {
    if (seq !== previewSeq) return;
    invalidateAiPreview(String(e));
  }
}

async function init(): Promise<void> {
  render(await api.getSnapshot());
  await api.onStateChanged((s) => {
    render(s);
    if (selectedJobId && !$("ai-chat-drawer").classList.contains("hidden")) {
      loadPassagePicker().catch(() => {});
    }
  });
  await api.onJobChanged((jobId) => {
    if (selectedJobId === jobId) {
      selectedDetail = null;
      invalidateAiPreview("Interview changed in Review. Update preview before copying.");
      if (!$("ai-chat-drawer").classList.contains("hidden")) {
        loadPassagePicker().catch(() => {});
      }
    }
  });

  recordTick = window.setInterval(async () => {
    if (snapshot?.recording.active) {
      try {
        const rec = await api.getRecordingStatus();
        snapshot.recording = rec;
        applyRecordingTelemetry(rec);
      } catch {
        // Ignore transient poll errors while closing
      }
    }
  }, 250);

  window.addEventListener("beforeunload", () => {
    if (recordTick !== null) window.clearInterval(recordTick);
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      api.hidePanel().catch(() => {});
    }
  });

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
  $("btn-open-review").onclick = () =>
    api.openReviewWindow(selectedJobId ?? undefined).catch((e) => showError(String(e)));
  $("btn-dismiss-recovery").onclick = async () => {
    await api.dismissRecovery();
  };
  $("btn-refresh").onclick = async () => render(await api.getSnapshot());

  $("btn-record").onclick = async () => {
    if (!snapshot || recordTransitionInFlight || Date.now() < stopCooldownUntil) return;
    showError(null);
    recordTransitionInFlight = true;
    $<HTMLButtonElement>("btn-record").disabled = true;
    const wasRecording = snapshot.recording.active;
    try {
      if (wasRecording) {
        $("saved-pill").classList.add("hidden");
        $("capture-status").textContent = "Finalizing recording...";
        render(await api.stopRecording());
      } else {
        render(await api.startRecording());
      }
    } catch (e) {
      showError(String(e));
      render(await api.getSnapshot());
    } finally {
      if (wasRecording) {
        stopCooldownUntil = Date.now() + 700;
      }
      recordTransitionInFlight = false;
      const delay = Math.max(0, stopCooldownUntil - Date.now());
      window.setTimeout(() => {
        $<HTMLButtonElement>("btn-record").disabled = false;
      }, delay);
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

  $("btn-mode-quiet").onclick = async () => render(await api.setQueueMode("quiet"));
  $("btn-mode-fast").onclick = async () => render(await api.setQueueMode("fast"));
  $("btn-queue-pause").onclick = async () => render(await api.pauseQueue());
  $("btn-queue-resume").onclick = async () => {
    try {
      showError(null);
      render(await api.resumeQueue());
    } catch (e) {
      showError(String(e));
    }
  };
  $("btn-queue-cancel").onclick = async () => render(await api.cancelQueue());

  $("btn-close-ready").onclick = () => $("ready-output-drawer").classList.add("hidden");
  $("btn-save-default").onclick = () => {
    const fmt = ($("btn-save-default").dataset.format ?? "docx") as ExportFormat;
    saveWithFormat(fmt).catch((e) => showError(String(e)));
  };
  $("btn-save-docx").onclick = () => saveWithFormat("docx").catch((e) => showError(String(e)));
  $("btn-save-md").onclick = () => saveWithFormat("markdown").catch((e) => showError(String(e)));
  $("btn-copy-quote").onclick = async () => {
    if (!selectedJobId) return;
    try {
      const detail = await api.getJobDetail(selectedJobId);
      const checked = detail.highlights.filter((h) => h.checked);
      const picker = $("quote-picker");
      picker.innerHTML = "";
      if (checked.length === 0) {
        $("output-meta").textContent = "Check a highlight in Review first before copying a coded quote.";
        picker.classList.add("hidden");
        return;
      }
      if (checked.length === 1) {
        const quote = await api.getCodedQuote(selectedJobId, checked[0].index);
        await handlePrivateCopy(quote);
        picker.classList.add("hidden");
        return;
      }
      for (const hl of checked) {
        const btn = document.createElement("button");
        btn.className = "btn btn-sm";
        const snippet = hl.text.length > 44 ? `${hl.text.slice(0, 44)}…` : hl.text;
        btn.textContent = `${hl.participant_code ?? "Speaker"} · ${hl.time_range}: "${snippet}"`;
        btn.onclick = async () => {
          try {
            const quote = await api.getCodedQuote(selectedJobId!, hl.index);
            await handlePrivateCopy(quote);
            picker.classList.add("hidden");
          } catch (e) {
            showError(String(e));
          }
        };
        picker.append(btn);
      }
      picker.classList.remove("hidden");
    } catch (e) {
      showError(String(e));
    }
  };
  $("btn-copy-full").onclick = async () => {
    if (!selectedJobId) return;
    try {
      showError(null);
      const text = await api.getJobTextPreview(selectedJobId, "txt");
      await handlePrivateCopy(text);
    } catch (e) {
      showError(String(e));
    }
  };
  $("btn-ai-preview").onclick = async () => {
    $("ready-output-drawer").classList.add("hidden");
    $("ai-chat-drawer").classList.remove("hidden");
    invalidateAiPreview("Loading checked highlights...");
    try {
      await loadPassagePicker();
      await updateAiPreview();
    } catch (e) {
      invalidateAiPreview(String(e));
    }
  };

  $<HTMLInputElement>("ai-redactions").oninput = () =>
    invalidateAiPreview("Redaction terms changed. Update preview before copying.");
  $("btn-close-ai").onclick = () => {
    invalidateAiPreview();
    $("ai-chat-drawer").classList.add("hidden");
  };
  $("btn-ai-refresh").onclick = () => updateAiPreview().catch((e) => invalidateAiPreview(String(e)));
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

  $("btn-settings").onclick = () => {
    if (!snapshot) return;
    populateSettings(snapshot.settings);
    $("settings-status").textContent = "";
    $("settings-drawer").classList.remove("hidden");
    $("ready-output-drawer").classList.add("hidden");
    $("ai-chat-drawer").classList.add("hidden");
  };
  $<HTMLSelectElement>("set-model").onchange = (e) => {
    updateRamAdvice((e.target as HTMLSelectElement).value);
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
  $("btn-open-models").onclick = () =>
    api.openReviewWindow(selectedJobId ?? undefined).catch((e) => showError(String(e)));
}

applyAppearance();
init().catch((err) => showError(String(err)));
