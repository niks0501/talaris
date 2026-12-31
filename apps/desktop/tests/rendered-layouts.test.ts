// Intent: cover the rendered layout regressions from #41, #43, #46 and #55
// that panel.test.ts and review.test.ts do not already assert.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { createAskState, renderAskSheet } from "../src/ask-ai.ts";
import { type PanelUiState, renderPanelHtml } from "../src/panel-view.ts";
import { createProtectionUi } from "../src/protection-view.ts";
import type { AppSnapshotDto, JobDetailDto } from "../src/types.ts";
import { desktopPage, renderView } from "./rendered-page.ts";

function makeDetail(overrides: Partial<JobDetailDto> = {}): JobDetailDto {
  return {
    second_listen_warning: null, display_name: null, words: [], key_moments: [], checks: [], heard: [],
    fixes: [], last_word: null, resume_word: null, has_locked_labelled_quote: false,
    speakers_guessed: false, speaker_samples: {}, word_matches: [], applied_word_matches: [],
    second_listen: null,
    job_id: "job-1",
    interview_id: "INT-Market-02",
    duration_ms: 134_000,
    has_audio: true,
    has_raw_transcript: true,
    marks: [],
    highlights: [],
    participant_codes: {},
    speakers: [],
    turns: [],
    queue: [],
    last_export_format: "docx",
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<AppSnapshotDto> = {}): AppSnapshotDto {
  return {
    passage_extra_ms: 5000, jobs_bytes: 0, tray_failure: null,
    protection: {locked: false, can_unlock: false, recovery_key: false, preparing: null, unsealed: 0, locked_interviews: 0, set_aside_interviews: 0},
    bundled_speech_ready: false, bundled_both_ready: false, engine_ready: true, listening_notice: null,
    damaged_model_files: [], speech_files_checking: false, timing_in_progress: false, timing_failed: false,
    settings: {
      tips_seen: [], listening_choice: "fast", listening_setup_done: false,
      measured_fast_seconds_per_hour: null, measured_accurate_seconds_per_hour: null, my_words: [],
      speech_files_setup_done: false, word_match_mode: "auto", table_shape: "auto",
      second_listen_enabled: true, recovery_reminder_dismissed: false,
      wake_shortcut: "Ctrl+Shift+Space",
      mark_shortcut: "Ctrl+Shift+M",
      mode: "quiet",
      whisper_cli_path: "C:\\tools\\whisper-cli.exe",
      model_name: "Small",
      language: "auto",
      notes_folder:
        "C:\\Users\\test\\Documents\\Fieldwork_Interviews_2026_Long_Notes_Folder_Name_With_Many_Words",
      input_device:
        "Microphone Array (Realtek High Definition Audio USB-C Extended Dock With Noise Suppression)",
      last_export_format: "docx",
      desktop_glass: true,
      mic_setup_done: true,
      first_open_listening: "none",
      my_words_setup_done: true,
    },
    recording: {
      active: false,
      job_id: null,
      interview_id: null,
      duration_ms: 0,
      input_level: 0,
      saved_banner: null,
      problem: null,
    },
    queue: {
      estimated_minutes_left: null, last_error_message: null,
      active_job_id: null,
      active_interview_id: null,
      paused_job_id: null,
      status: "idle",
      mode: "quiet",
      done_chunks: 0,
      total_chunks: 0,
      queued_job_ids: [],
      last_error: null,
    },
    recovery: [],
    jobs: [
      {
        unreadable: null, size_bytes: 0, has_locked_labelled_quote: false, total_key_moments: 0,
        remaining_key_moments: 0, to_check: 0, to_check_sound_ms: 0, resume_word: null, ask: null,
        job_id: "job-1",
        interview_id: "INT-Market-02",
        display_name: "Market Vendors Round 2 with Very Long Unbroken Fieldwork Identifier_20261229",
        recording_status: "finished",
        duration_ms: 134_000,
        has_audio: true,
        has_raw_transcript: true,
        mark_count: 0,
        highlight_count: 0,
        checked_highlight_count: 0,
        last_export_format: "docx",
        queued: false,
        transcribing: false,
        paused: false,
        chunks_done: 0,
        chunks_total: 0,
      },
    ],
    jobs_root: "C:\\Users\\test\\Talaris\\jobs",
    models_root: "C:\\Users\\test\\Talaris\\models",
    jobs_root_sync_warning: null,
    last_error: null,
    fast_file_added: true,
    accurate_file_added: true,
    selected_model: "Small",
    selected_speech_ready: true,
    ...overrides,
  };
}

function makeUi(overrides: Partial<PanelUiState> = {}): PanelUiState {
  return {
    tab: "rec",
    sub: [],
    selectedJobId: "job-1",
    selectedDetail: makeDetail(),
    copyFailedMessage: null,
    copyFailedText: "",
    pendingCopyQuoteIndex: null,
    models: [],
    modelsLoaded: true,
    inputDevices: [
      {
        name: "Microphone Array (Realtek High Definition Audio USB-C Extended Dock With Noise Suppression)",
        is_default: true,
      },
    ],
    firstRunDismissed: true,
    micTested: true,
    micTestMessage: null,
    dropping: false,
    menu: null,
    toast: null,
    problemMessage: null,
    savedDismissed: false,
    capturingShortcut: null,
    shortcutError: null,
    recordTransitionInFlight: false,
    protection: createProtectionUi(),
    ...overrides,
  };
}

// #41 (eadfc77): Ask AI warning button must stay inside its warning plate,
// align left with the warning text, and keep symmetric top/bottom space.
test("Ask AI warning button sits inside its plate with symmetric spacing in both themes", async (t) => {
  const page = await desktopPage(t);
  const detail = makeDetail();
  for (const [label, screen, app, problem] of [
    ["no_app", "setup", "chatgpt", "no_app"],
    ["offline", "share", "chatgpt", "offline"],
  ] as const) {
    const ask = createAskState();
    ask.jobId = detail.job_id;
    ask.screen = screen;
    ask.app = app;
    ask.problem = problem;
    const html = `<aside class="rev-side glass thick">${renderAskSheet(ask, detail)}</aside>`;
    for (const width of [360, 420]) {
      await page.setViewportSize({ width, height: 700 });
      await renderView(page, html, "review-body");
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        const box = await page.locator(".plate[role='alert']").evaluate((plate) => {
          const button = plate.querySelector("button");
          const title = plate.querySelector(".row-title");
          if (!button || !title) return null;
          const p = plate.getBoundingClientRect();
          const b = button.getBoundingClientRect();
          const ti = title.getBoundingClientRect();
          return {
            plate: { left: p.left, right: p.right, top: p.top, bottom: p.bottom },
            button: { left: b.left, right: b.right, top: b.top, bottom: b.bottom },
            title: { left: ti.left, top: ti.top },
          };
        });
        assert.ok(box, `${label} ${width}px ${theme}: expected warning plate with title and button`);
        assert.ok(box.button.left >= box.plate.left, `${label} ${width}px ${theme}: button overflows left edge`);
        assert.ok(box.button.right <= box.plate.right, `${label} ${width}px ${theme}: button overflows right edge`);
        assert.ok(box.button.top >= box.plate.top, `${label} ${width}px ${theme}: button overflows top edge`);
        assert.ok(box.button.bottom <= box.plate.bottom, `${label} ${width}px ${theme}: button overflows bottom edge`);
        assert.ok(
          Math.abs(box.button.left - box.title.left) <= 2,
          `${label} ${width}px ${theme}: button left (${box.button.left}) should align with title left (${box.title.left})`,
        );
        const topSpace = box.title.top - box.plate.top;
        const bottomSpace = box.plate.bottom - box.button.bottom;
        assert.ok(
          Math.abs(bottomSpace - topSpace) <= 2,
          `${label} ${width}px ${theme}: bottom space (${bottomSpace.toFixed(1)}px) should match top space (${topSpace.toFixed(1)}px)`,
        );
      }
    }
  }
});

// #43 (005d1ef): Built-in panel headings wrap at 339px instead of truncating,
// while interview-name headings (h1.is-name) keep their intentional ellipsis.
test("built-in headings wrap completely at 339px while interview names ellipsize", async (t) => {
  const page = await desktopPage(t);
  await page.setViewportSize({ width: 339, height: 565 });
  const listeningFirstOpen = makeSnapshot({ jobs: [], bundled_both_ready: true });
  listeningFirstOpen.settings.first_open_listening = "minutes";
  listeningFirstOpen.settings.listening_setup_done = false;
  const cases: [string, AppSnapshotDto, PanelUiState][] = [
    ["first-open listening", listeningFirstOpen, makeUi({ tab: "rec", sub: [], firstRunDismissed: false })],
    ["settings listening", makeSnapshot(), makeUi({ tab: "set", sub: ["listening"] })],
    ["settings speech files", makeSnapshot(), makeUi({ tab: "set", sub: ["speech-files"] })],
    ["settings my words", makeSnapshot(), makeUi({ tab: "set", sub: ["my-words"] })],
  ];
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const [label, snap, ui] of cases) {
      await renderView(page, renderPanelHtml(snap, ui), "panel-body");
      const metrics = await page.locator(".sheet-head h1").first().evaluate((el) => {
        const style = getComputedStyle(el);
        const head = el.closest(".sheet-head")?.getBoundingClientRect();
        const rect = el.getBoundingClientRect();
        return {
          text: el.textContent?.trim() ?? "",
          isName: el.classList.contains("is-name"),
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          whiteSpace: style.whiteSpace,
          textOverflow: style.textOverflow,
          fitsHead: head ? rect.right <= head.right + 1 : true,
        };
      });
      assert.equal(metrics.isName, false, `${label} ${theme}: built-in heading must not carry is-name`);
      assert.notEqual(metrics.whiteSpace, "nowrap", `${label} ${theme}: built-in heading "${metrics.text}" must wrap`);
      assert.notEqual(metrics.textOverflow, "ellipsis", `${label} ${theme}: built-in heading "${metrics.text}" must not ellipsize`);
      assert.ok(
        metrics.scrollWidth <= metrics.clientWidth + 1 && metrics.fitsHead,
        `${label} ${theme}: built-in heading "${metrics.text}" clipped (${metrics.scrollWidth} > ${metrics.clientWidth})`,
      );
    }

    const detailSnap = makeSnapshot();
    const detailUi = makeUi({ tab: "list", sub: ["item"] });
    await renderView(page, renderPanelHtml(detailSnap, detailUi), "panel-body");
    const nameMetrics = await page.locator(".sheet-head h1.is-name").first().evaluate((el) => {
      const style = getComputedStyle(el);
      const head = el.closest(".sheet-head")?.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      return {
        whiteSpace: style.whiteSpace,
        textOverflow: style.textOverflow,
        fitsHead: head ? rect.right <= head.right + 1 : true,
      };
    });
    assert.equal(nameMetrics.whiteSpace, "nowrap", `${theme}: interview name heading should stay single-line`);
    assert.equal(nameMetrics.textOverflow, "ellipsis", `${theme}: interview name heading should keep ellipsis`);
    assert.ok(nameMetrics.fitsHead, `${theme}: interview name heading must not overflow header`);
  }
});

// #46 (23cc5b5): Both My words layouts (first-open and Settings) keep the match
// label readable at 372px (100%) and 339px (110% scaling) by wrapping the toggle underneath when needed.
test("both My words layouts keep match label readable at 339px and 372px", async (t) => {
  const page = await desktopPage(t);
  const firstOpenSnap = makeSnapshot({ jobs: [] });
  firstOpenSnap.settings.first_open_listening = "minutes";
  firstOpenSnap.settings.my_words_setup_done = false;
  const variants: [string, AppSnapshotDto, PanelUiState][] = [
    ["first-open", firstOpenSnap, makeUi({ tab: "rec", sub: [], firstRunDismissed: false })],
    ["settings", makeSnapshot(), makeUi({ tab: "set", sub: ["my-words"] })],
  ];
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const [scaleLabel, viewport, zoom] of [
      ["372px@100%", { width: 372, height: 620 }, "1"],
      ["339px@110%", { width: 339, height: 565 }, "1"],
      ["372px@110%zoom", { width: 372, height: 620 }, "1.1"],
    ] as const) {
      await page.setViewportSize(viewport);
      for (const [label, snap, ui] of variants) {
        await renderView(page, renderPanelHtml(snap, ui), "panel-body");
        await page.evaluate((z) => {
          document.body.style.zoom = z;
        }, zoom);
        const layout = await page.locator(".my-words-mode").evaluate((wrap) => {
          const span = wrap.querySelector("span");
          const toggle = wrap.querySelector(".mode-toggle");
          if (!span || !toggle) return null;
          const range = document.createRange();
          range.selectNodeContents(span);
          const lineCount = new Set(
            [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0).map((r) => Math.round(r.top)),
          ).size;
          const w = wrap.getBoundingClientRect();
          const s = span.getBoundingClientRect();
          const tg = toggle.getBoundingClientRect();
          return {
            lineCount,
            wrapRight: w.right,
            toggleRight: tg.right,
            wrappedBelow: tg.top >= s.bottom - 1,
            spanWidth: s.width,
            labelRight: s.right,
          };
        });
        assert.ok(layout, `${label} ${theme} ${scaleLabel}: missing .my-words-mode`);
        assert.ok(layout.lineCount <= 2, `${label} ${theme} ${scaleLabel}: match label wrapped to ${layout.lineCount} lines`);
        assert.ok(layout.toggleRight <= layout.wrapRight + 1, `${label} ${theme} ${scaleLabel}: toggle overflows container`);
        assert.ok(layout.labelRight <= layout.wrapRight + 1, `${label} ${theme} ${scaleLabel}: label overflows container`);
        assert.ok(
          layout.wrappedBelow || layout.spanWidth >= 150,
          `${label} ${theme} ${scaleLabel}: label squeezed beside toggle (${layout.spanWidth.toFixed(1)}px)`,
        );
      }
    }
  }
});

// #55 (6ff5d05): Long device and folder names stay inside their rows without overflow,
// and closing a panel menu returns keyboard focus to the button that opened it.
test("Settings long microphone and folder rows stay inside the panel at 339px", async (t) => {
  const page = await desktopPage(t);
  await page.setViewportSize({ width: 339, height: 565 });
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await renderView(page, renderPanelHtml(makeSnapshot(), makeUi({ tab: "set", sub: [] })), "panel-body");
    const rows = await page.locator(".row").evaluateAll((nodes) =>
      nodes.map((row) => {
        const r = row.getBoundingClientRect();
        const title = row.querySelector(".row-title");
        const sub = row.querySelector(".row-sub");
        const value = row.querySelector(".row-value");
        return {
          text: title?.textContent?.trim().slice(0, 32) ?? "",
          rowRight: r.right,
          viewportWidth: innerWidth,
          rowScrollOk: row.scrollWidth <= row.clientWidth + 1,
          subFits: sub ? sub.getBoundingClientRect().right <= r.right + 1 : true,
          titleFits: title ? title.getBoundingClientRect().right <= r.right + 1 : true,
          valueFits: value
            ? value.getBoundingClientRect().right <= r.right + 1 &&
              (value.scrollWidth <= value.clientWidth + 1 ||
                (getComputedStyle(value).textOverflow === "ellipsis" && getComputedStyle(value).overflowX === "hidden"))
            : true,
        };
      }),
    );
    assert.ok(rows.length > 0, `${theme}: expected Settings rows`);
    for (const row of rows) {
      assert.ok(row.rowRight <= row.viewportWidth + 1, `${theme}: row "${row.text}" overflows viewport`);
      assert.ok(row.rowScrollOk, `${theme}: row "${row.text}" overflows horizontally`);
      assert.ok(
        row.titleFits && row.subFits && row.valueFits,
        `${theme}: row text "${row.text}" extends past row edge`,
      );
    }
  }
});

test("closing a panel menu with Escape restores focus to its opener button", async (t) => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
  });
  t.after(() => server.close());
  await server.listen();
  const page = await desktopPage(t);
  await page.setViewportSize({ width: 372, height: 620 });
  await page.addInitScript((snapshot) => {
    const invoke = async (command: string) => {
      if (command === "get_snapshot") return structuredClone(snapshot);
      if (command === "list_input_devices") {
        return ["Built-in Microphone", "USB-C Conference Microphone"];
      }
      return command.startsWith("list_") ? [] : null;
    };
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback: () => 0,
        metadata: { currentWindow: { label: "panel" }, currentWebview: { label: "panel" } },
      },
    });
  }, makeSnapshot());
  await page.goto(server.resolvedUrls!.local[0]);
  await page.locator('[data-action="tab"][data-tab="set"]').click();
  const opener = page.locator('[data-action="menu-mic"]');
  await opener.waitFor({ state: "visible" });
  await opener.click();
  const menu = page.locator(".panel-menu");
  await menu.waitFor({ state: "visible" });
  const firstOption = menu.locator("button").first();
  await firstOption.focus();
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  const activeAction = await page.evaluate(
    () => (document.activeElement as HTMLElement | null)?.dataset.action ?? null,
  );
  assert.equal(activeAction, "menu-mic", "focus should return to the menu opener after Escape");
});
