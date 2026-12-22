import { open, save } from "@tauri-apps/plugin-dialog";
import { api, formatBytes, formatClock } from "./api";
import type { AppSnapshotDto, ExportFormat, JobDetailDto, ModelInfoDto } from "./types";

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

let snapshot: AppSnapshotDto | null = null;
let currentDetail: JobDetailDto | null = null;
let pendingDeleteJobId: string | null = null;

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
    sub.textContent = `${formatClock(job.duration_ms)} · ${job.mark_count} mark${job.mark_count === 1 ? "" : "s"}`;
    row.append(t, sub);
    row.onclick = () => selectJob(job.job_id);
    sidebar.append(row);
  }
}

async function selectJob(jobId: string): Promise<void> {
  try {
    showError(null);
    const detail = await api.getJobDetail(jobId);
    renderDetail(detail);
    if (snapshot) renderSidebar(snapshot);
  } catch (e) {
    showError(String(e));
  }
}

function renderDetail(d: JobDetailDto): void {
  currentDetail = d;
  $("no-job-selected").classList.add("hidden");
  $("job-detail").classList.remove("hidden");
  $("detail-title").textContent = d.interview_id;
  $("detail-meta").textContent = `${formatClock(d.duration_ms)} · ${d.marks.length} mark${d.marks.length === 1 ? "" : "s"} · ${d.turns.length} turn${d.turns.length === 1 ? "" : "s"}${d.last_export_format ? ` · Last export: ${d.last_export_format.toUpperCase()}` : ""}`;

  // Marked moments first (5s pre-roll)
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

  // Speaker codes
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

  // Highlights & coded quotes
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

  // Transcript turns with boundary replay & one-click word shifting
  const turnsList = $("turns-list");
  turnsList.innerHTML = "";
  if (d.turns.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = d.has_raw_transcript
      ? "Transcript has no words."
      : "No transcript yet. Transcribe from the compact tray panel first.";
    turnsList.append(empty);
  } else {
    for (const turn of d.turns) {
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
  await api.onStateChanged(renderSidebar);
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
      $("job-detail").classList.add("hidden");
      $("no-job-selected").classList.remove("hidden");
      showNotice("Interview deleted.");
    } catch (e) {
      showError(String(e));
    }
  };

  $("btn-rev-ai-preview").onclick = async () => {
    if (!currentDetail) return;
    const checked = currentDetail.highlights.filter((h) => h.checked).map((h) => h.index);
    const terms = $<HTMLInputElement>("rev-redactions")
      .value.split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    const ta = $<HTMLTextAreaElement>("rev-ai-text");
    try {
      const pack = await api.previewPromptPack(currentDetail.job_id, checked, terms);
      ta.value = pack;
      ta.classList.remove("hidden");
      showError(null);
    } catch (e) {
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

init().catch((e) => showError(String(e)));
