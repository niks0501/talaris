// What the Ask AI sheet's controls do. The page gives it its way to draw, to
// speak and to open a passage.

import { api } from "./api.ts";
import { askNeeds, askRequest, chooseQuestion, consentKey, forInterview, type AskState } from "./ask-ai.ts";
import type { AskQuestion, AskScope, AskStatusDto, JobDetailDto } from "./types.ts";

export interface AskHost {
  ask: AskState;
  detail: () => JobDetailDto | null;
  /** My words as they stand, which decide what is hidden. */
  myWords: () => string;
  render: () => void;
  /** Puts the keyboard on the step now showing. */
  focusStep: () => void;
  toast: (message: string) => void;
  /** Puts the passage in hand, so it can be heard and quoted. */
  openPassage: (first: number, last: number) => void;
}

export function askController(host: AskHost) {
  const { ask, render } = host;
  let seq = 0;
  /** What the sheet last drew from; a change means its text may be stale. */
  let seenDetail: JobDetailDto | null = null;
  let seenWords = "";

  async function preview(): Promise<void> {
    const job = ask.jobId;
    if (!job || ask.screen !== "share") return;
    seenDetail = host.detail();
    seenWords = host.myWords();
    const mine = ++seq;
    let share = null;
    let error = "";
    // The button goes off now; drawn later, as this may be called while drawing.
    ask.stale = true;
    queueMicrotask(() => mine === seq && ask.stale && render());
    try {
      share = await api.askPreview(job, ask.app, askRequest(ask));
    } catch (e) {
      error = String(e);
    }
    if (mine !== seq || ask.jobId !== job) return;
    if (share?.text !== ask.share?.text) ask.readToEnd = false;
    ask.share = share;
    ask.shareError = error;
    ask.stale = false;
    render();
  }

  function show(screen: AskState["screen"]): void {
    ask.screen = screen;
    ask.problem = null;
    ask.error = "";
    ask.reader = null;
    render();
    host.focusStep();
    void preview();
  }

  function failed(error: unknown): void {
    const words = String(error);
    ask.problem = words === "no_app" || words === "offline" ? words : null;
    ask.error = ask.problem ? "" : words;
    render();
  }

  /** Runs one command on the interview in view and keeps what it says now. */
  async function run(command: (job: string) => Promise<AskStatusDto>): Promise<boolean> {
    const job = ask.jobId;
    if (!job) return false;
    try {
      const status = await command(job);
      if (ask.jobId !== job) return false;
      ask.status = status;
      ask.problem = null;
      ask.error = "";
      return true;
    } catch (e) {
      failed(e);
      return false;
    }
  }

  const sharingHere = () => ask.status?.active?.job_id === ask.jobId;
  const stopped = "You hid more words, so sharing stopped. Share the text again.";

  /** Reads what stands now: the share may have ended and quotes may have changed. */
  async function recheck(): Promise<void> {
    const was = sharingHere();
    if (!(await run(api.askStatus))) return;
    if (was && !sharingHere()) {
      if (ask.screen === "wait") ask.screen = "apps";
      ask.error = stopped;
    }
    render();
  }

  return {
    preview,

    async open(): Promise<void> {
      const job = host.detail()?.job_id;
      if (!job) return;
      forInterview(ask, job);
      ask.problem = null;
      ask.error = "";
      if (await run(api.askStatus)) {
        const sharing = ask.status?.active?.job_id === job;
        if (ask.screen === "wait" && !sharing) ask.screen = "apps";
        if (ask.screen === "apps" && sharing) ask.screen = "wait";
        render();
        host.focusStep();
        void preview();
      }
    },

    /**
     * After every draw: an edit to the words, or a name newly hidden in My
     * words, makes the preview stale and may end a share that holds the name.
     */
    drawn(): void {
      if (seenDetail === host.detail() && seenWords === host.myWords()) return;
      seenDetail = host.detail();
      seenWords = host.myWords();
      if (ask.screen === "share") void preview();
      else if (sharingHere() || ask.screen === "findings") void recheck();
    },

    /** The reader read the share or saved findings. */
    async changed(jobId: string): Promise<void> {
      if (jobId !== ask.jobId || !(await run(api.askStatus))) return;
      const { active, record } = ask.status!;
      const answered = Boolean(active && record.answer?.share_id === active.record_id);
      if (ask.screen === "wait" && answered) ask.screen = "findings";
      render();
    },

    async action(action: string, el: HTMLElement): Promise<void> {
      // A sheet drawn for one interview must never act while another is shown.
      if (ask.jobId !== host.detail()?.job_id) return;
      if (action === "ask-back") return show("apps");
      if (action === "ask-claude") {
        ask.app = "claude";
        return show(ask.status?.reader_added ? "share" : "setup");
      }
      if (action === "ask-other") {
        ask.app = "other";
        return show("share");
      }
      if (action === "ask-setup") return show("setup");
      if (action === "ask-added") {
        ask.app = "claude";
        try {
          await api.askReaderAdded();
        } catch (e) {
          return failed(e);
        }
        if (await run(api.askStatus)) show("share");
        return;
      }
      if (action === "ask-add") {
        try {
          ask.reader = await api.askAddToClaude();
          ask.problem = null;
          ask.error = "";
          render();
        } catch (e) {
          failed(e);
        }
        return;
      }
      if (action === "ask-get-claude") return void api.askGetClaude().catch(failed);
      if (action === "ask-findings") return show("findings");
      if (action === "ask-record") return show("record");
      if (action === "ask-waiting") return show("wait");
      if (action === "ask-paste") return show("paste");
      if (action === "ask-scope") {
        ask.scope = el.dataset.scope as AskScope;
        render();
        return preview();
      }
      if (action === "ask-kind") {
        ask.kind = el.dataset.kind as AskState["kind"];
        return render();
      }
      if (action === "ask-unhide") {
        ask.hidden = ask.hidden.filter((_, i) => i !== Number(el.dataset.index));
        render();
        return preview();
      }
      if (action === "ask-training-help") {
        ask.trainingHelp = !ask.trainingHelp;
        return render();
      }
      if (action === "ask-fix-need") {
        const id = el.dataset.target ?? "";
        const target =
          id === "ask-pick" ? document.querySelector<HTMLElement>(".ask-pick input") : document.getElementById(id);
        const control = target?.matches("input, [tabindex]") ? target : target?.querySelector<HTMLElement>("button");
        control?.scrollIntoView({ block: "nearest" });
        control?.focus();
        return;
      }
      if (action === "ask-go") {
        const share = ask.share;
        if (!share || askNeeds(ask)) return;
        const agreed = { consent: true, training_off: true, read_to_end: ask.readToEnd };
        const sent = await run((job) => api.askStart(job, ask.app, askRequest(ask), share.text, agreed));
        if (!sent) return preview();
        ask.answer = "";
        ask.kind = "interview";
        return show(ask.app === "claude" ? "wait" : "paste");
      }
      if (action === "ask-stop") {
        if (!(await run(api.askStop))) return;
        host.toast("Stopped. Nothing more is shared.");
        if (ask.screen === "wait") show("apps");
        else render();
        return;
      }
      if (action === "ask-reopen") return void api.askReopen(ask.jobId!).catch(failed);
      if (action === "ask-check") {
        if (await run((job) => api.askPaste(job, ask.answer))) show("findings");
        return;
      }
      if (action === "ask-quote") {
        const finding = Number(el.dataset.finding);
        const index = Number(el.dataset.quote);
        const at = () => ask.status?.findings[finding]?.quotes[index];
        const pressed = at();
        if (pressed?.kind !== "exact") return;
        const job = ask.jobId;
        // Checked against the words as they are now before the passage opens.
        if (!(await run((id) => api.askFound(id, finding, index)))) {
          const why = ask.error;
          await run(api.askStatus);
          ask.error = why;
          return render();
        }
        const now = at();
        render();
        if (job === host.detail()?.job_id && now?.kind === "exact" && now.text === pressed.text) {
          host.openPassage(now.first!, now.last!);
        }
        return;
      }
      if (action === "ask-show-text") {
        const id = el.dataset.id!;
        if (!ask.shownTexts.delete(id)) ask.shownTexts.add(id);
        return render();
      }
    },

    /** A tick or a choice. */
    async change(target: HTMLInputElement): Promise<void> {
      const what = target.dataset.ask;
      if (what === "keep") {
        // A withdrawn yes is never reused.
        if (target.checked) {
          ask.consented.delete(consentKey(ask, "interview"));
          ask.consented.delete(consentKey(ask, "lecture"));
        }
        if (await run((job) => api.askKeep(job, target.checked))) render();
      } else if (what === "question") {
        chooseQuestion(ask, target.value as AskQuestion);
        render();
        await preview();
      } else if (what === "consent") {
        if (target.checked) ask.consented.add(consentKey(ask));
        else ask.consented.delete(consentKey(ask));
        render();
      } else if (what === "training") {
        if (target.checked) ask.trainingOff.add(ask.app);
        else ask.trainingOff.delete(ask.app);
        render();
      } else if (what === "pick") {
        const turn = target.dataset.turn!;
        if (target.checked) ask.picked.add(turn);
        else ask.picked.delete(turn);
        render();
        await preview();
      }
    },

    typed(target: HTMLInputElement | HTMLTextAreaElement): void {
      const what = target.dataset.ask;
      if (what === "own") {
        ask.own = target.value;
        render();
        void preview();
      } else if (what === "answer") {
        ask.answer = target.value;
        // Drawing again would move the caret of a long pasted answer.
        const check = document.querySelector<HTMLButtonElement>('[data-action="ask-check"]');
        if (check) check.disabled = !target.value.trim();
      }
    },

    async hide(input: HTMLInputElement): Promise<void> {
      const term = input.value.trim();
      if (!term || ask.hidden.includes(term)) return;
      ask.hidden = [...ask.hidden, term];
      input.value = "";
      render();
      void preview();
      // A share made before this still holds the word.
      if (sharingHere() && (await run(api.askStop))) {
        ask.error = stopped;
        render();
      }
    },

    /** The text box or the sheet was scrolled, or it was drawn. */
    measure(box: HTMLElement): void {
      if (ask.readToEnd || !ask.share || ask.stale) return;
      if (box.scrollTop + box.clientHeight < box.scrollHeight - 4) return;
      // Its end has to be in view, not below the fold of the sheet.
      const view = box.closest(".rev-side-body")?.getBoundingClientRect();
      if (view && box.getBoundingClientRect().bottom > view.bottom + 4) return;
      ask.readToEnd = true;
      render();
    },
  };
}
