// What the Ask AI sheet's controls do. The page gives it its way to draw, to
// speak and to open a passage.

import { api } from "./api.ts";
import {
  appNamed,
  appName,
  askNeeds,
  askRequest,
  chooseApp,
  chooseQuestion,
  consentKey,
  forInterview,
  viewed,
  type AskState,
} from "./ask-ai.ts";
import type { AskAppKind, AskMark, AskQuestion, AskScope, AskStatusDto, JobDetailDto } from "./types.ts";

export interface AskHost {
  ask: AskState;
  detail: () => JobDetailDto | null;
  /** My words as they stand, which decide what is hidden. */
  myWords: () => string;
  render: () => void;
  /** Puts the keyboard on the step now showing. */
  focusStep: () => void;
  /** Brings the warning into view: the button that failed sits below it. */
  showProblem: () => void;
  toast: (message: string) => void;
  /** Puts the passage in hand, so it can be heard and quoted. */
  openPassage: (first: number, last: number) => void;
  /** Puts the passages on screen, where their ticks are. */
  showTranscript: () => Promise<void> | void;
  /** Whether the sheet is open, so what arrives in it counts as looked at. */
  showing: () => boolean;
}

/** The apps a share stays on with until it is answered. */
const INSIDE_OR_CLAUDE: AskAppKind[] = ["claude", "chatgpt", "antigravity"];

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
    ask.problem = words === "no_app" || words === "offline" || words === "busy" ? words : null;
    ask.error = ask.problem ? "" : words;
    render();
    host.showProblem();
  }

  const sharingHere = () => ask.status?.active?.job_id === ask.jobId;
  const stopped = "You hid more words, so sharing stopped. Share the text again.";
  const expired = "Sharing stopped after 24 hours. Share the text again.";
  /** The newest request of any kind; an older one's status is out of date. */
  let latest = 0;
  /** The newest command, which makes what an older one would do next unwanted. */
  let commands = 0;
  /**
   * The app whose sign-in is being waited for. Kept here, since looking at
   * another interview or app must not lose how the wait ended.
   */
  let waiting: AskAppKind | null = null;
  // Several interviews can be waiting at once, so each keeps its own.
  /** Interviews shared with an app, which may be on before any status says so. */
  const sent = new Set<string>();
  /** The answer saved before the share waited on began; only another one is its own. */
  const earlier = new Map<string, string | null | undefined>();
  /** A company's program has yet to answer, so this recording's kind is kept for another try. */
  const kindKept = new Set<string>();
  let expiry: ReturnType<typeof setTimeout> | undefined;

  const answered = ({ active, record }: AskStatusDto): boolean =>
    Boolean(active) && record.answer?.share_id === active!.record_id;

  const read = (job: string) => api.askStatus(job, ask.viewing);

  /** What came for this interview is on screen, so its row and button stop saying so. */
  const seen = (job: string) => void api.askSeen(job).catch(() => {});

  const ready = (app: AskAppKind, status: AskStatusDto): boolean =>
    app === "other" ||
    (app === "claude" ? status.reader_added : status.set_up.includes(app) && status.installed.includes(app));

  /** Takes a status in, and moves the sheet to what it shows. */
  function apply(status: AskStatusDto, reading: boolean): void {
    const job = ask.jobId!;
    const before = sharingHere() ? ask.status!.active : null;
    ask.status = status;
    if (!status.active) sent.delete(job);
    // A wait for sign-in that ends on an app now set up ended well.
    if (waiting && !status.sign_in && status.set_up.includes(waiting)) {
      ask.signedIn.add(waiting);
      if (waiting === ask.app && ask.screen === "setup" && ready(ask.app, status)) ask.screen = "share";
    }
    waiting = status.sign_in && !status.sign_in.failed ? status.sign_in.app : null;
    ask.problem = null;
    ask.error = "";
    // An answer asked for inside Talaris ends its own share, with or without words.
    const why = !sharingHere() && status.unanswered?.app === appName(ask.app) ? status.unanswered : null;
    const answer = status.record.answer?.share_id;
    if (status.active?.job_id === ask.jobId && answer !== status.active.record_id) earlier.set(job, answer);
    const landed = Boolean(answer) && answer !== earlier.get(job);
    if (kindKept.has(job) && (landed || answered(status))) {
      ask.kind = "interview";
      kindKept.delete(job);
    }
    if (why && (ask.screen === "wait" || ask.screen === "share")) {
      ask.screen = "share";
      ask.problem = why.kind === "stopped" ? null : why.kind;
      ask.resetsAt = why.resets_unix_ms ?? null;
      if (host.showing()) seen(job);
    } else if (ask.screen === "wait" && (answered(status) || (!status.active && landed))) {
      ask.screen = "findings";
      if (host.showing()) seen(job);
    } else if (ask.screen === "wait" && status.draft && !status.active) {
      // There was no internet, so the question was saved instead of sent.
      ask.screen = "share";
    } else if (reading && before && !sharingHere() && !landed && !status.unanswered) {
      // A share that a mere reading finds gone ended by itself.
      if (ask.screen === "wait") ask.screen = "apps";
      ask.error = Date.now() >= before.ends_unix_ms ? expired : stopped;
    }
    const { active } = status;
    clearTimeout(expiry);
    const left = sharingHere() ? active!.ends_unix_ms - Date.now() : 0;
    if (left > 0) expiry = setTimeout(() => void refresh(), left);
  }

  /** Runs one command on the interview in view and keeps what it says now. */
  async function run(command: (job: string) => Promise<AskStatusDto>): Promise<boolean> {
    const job = ask.jobId;
    if (!job) return false;
    const mine = ++latest;
    const reading = command === read;
    const turn = reading ? commands : ++commands;
    // A later read only brings fresher facts; a later command replaces this one.
    const wanted = () => (reading ? mine === latest : turn === commands);
    try {
      const status = await command(job);
      if (ask.jobId !== job) return false;
      if (mine === latest) apply(status, reading);
      return wanted();
    } catch (e) {
      if (ask.jobId === job && wanted()) failed(e);
      return false;
    }
  }

  /** The wait screen speaks of the app the share is with, whichever was looked at since. */
  function followShare(): void {
    const app = INSIDE_OR_CLAUDE.find((kind) => appName(kind) === ask.status?.active?.app);
    if (app && app !== ask.app) chooseApp(ask, app);
  }

  /** Reads what stands now: the share may have ended and quotes may have changed. */
  async function refresh(): Promise<void> {
    const screen = ask.screen;
    if (!(await run(read))) return;
    render();
    if (screen === ask.screen) return;
    host.focusStep();
    void preview();
  }

  /** Where the sheet opens: what needs looking at, then the question last asked. */
  function arrive(mark: AskMark | null): void {
    const status = ask.status!;
    const why = status.unanswered;
    if (status.active?.job_id === ask.jobId) {
      // Findings may have come in while another interview was in view.
      if (ask.screen === "apps") ask.screen = answered(status) ? "findings" : "wait";
      if (ask.screen === "wait") followShare();
      return;
    }
    if (ask.screen === "wait") ask.screen = "apps";
    if (mark?.state === "ready" && status.findings.length) {
      ask.screen = "findings";
      return;
    }
    if (mark?.state === "failed" && why) {
      chooseApp(ask, appNamed(why.app) ?? ask.app);
      ask.screen = "share";
      ask.problem = why.kind === "stopped" ? null : why.kind;
      ask.resetsAt = why.resets_unix_ms ?? null;
      return;
    }
    const { draft, last_app } = status;
    // A name hidden in the saved question stays hidden on the screen beside it.
    if (draft) ask.hidden = [...new Set([...ask.hidden, ...draft.hidden])];
    const app = draft?.app ?? (last_app && ready(last_app, status) ? last_app : null);
    if (ask.screen !== "apps" || !app || status.record.keep_on_pc) return;
    chooseApp(ask, app);
    ask.screen = "share";
  }

  return {
    preview,

    async open(mark: AskMark | null = null): Promise<void> {
      const job = host.detail()?.job_id;
      if (!job) return;
      forInterview(ask, job);
      ask.problem = null;
      ask.error = "";
      ask.viewing = null;
      if (!(await run(read))) return;
      arrive(mark);
      if (mark && mark.state !== "asking") seen(job);
      render();
      host.focusStep();
      void preview();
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
      if (ask.status?.draft || (ask.screen !== "share" && (sharingHere() || ask.screen === "findings"))) void refresh();
    },

    /** The reader read the share or saved findings. */
    async changed(jobId: string): Promise<void> {
      // A sign-in announces itself under the interview it was started from.
      if (jobId === ask.jobId || waiting) await refresh();
    },

    /** The window came forward or the internet came or went; a timer does not run while the PC sleeps. */
    async resumed(): Promise<void> {
      if (sharingHere() || ask.status?.draft || waiting) await refresh();
    },

    async action(action: string, el: HTMLElement): Promise<void> {
      // A sheet drawn for one interview must never act while another is shown.
      if (ask.jobId !== host.detail()?.job_id) return;
      if (action === "ask-back") return show("apps");
      if (action === "ask-claude") {
        chooseApp(ask, "claude");
        return show(ask.status?.reader_added ? "share" : "setup");
      }
      if (action === "ask-chatgpt" || action === "ask-antigravity") {
        const app: AskAppKind = action === "ask-chatgpt" ? "chatgpt" : "antigravity";
        chooseApp(ask, app);
        return show(ask.status && ready(app, ask.status) ? "share" : "setup");
      }
      if (action === "ask-use") {
        try {
          await api.askUse(ask.app);
        } catch (e) {
          return failed(e);
        }
        if (await run(read)) show("share");
        return;
      }
      if (action === "ask-recheck") {
        if (await run(read)) render();
        return;
      }
      if (action === "ask-sign-in") {
        try {
          await api.askSignIn(ask.jobId!, ask.app);
        } catch (e) {
          return failed(e);
        }
        // Noted before the status is read, as it may be over by then.
        waiting = ask.app;
        return refresh();
      }
      if (action === "ask-cancel-sign-in") {
        // A wait given up is not one that ended well.
        waiting = null;
        if (await run(api.askCancelSignIn)) render();
        return;
      }
      if (action === "ask-discard-draft") {
        if (!(await run(api.askDiscardDraft))) return;
        ask.shownTexts.delete("draft");
        render();
        return host.focusStep();
      }
      if (action === "ask-send-draft") {
        const draft = ask.status?.draft;
        if (!draft) return;
        const job = ask.jobId!;
        chooseApp(ask, draft.app);
        sent.add(job);
        earlier.set(job, ask.status?.record.answer?.share_id);
        ask.viewing = null;
        try {
          await api.askSendDraft(job);
        } catch (e) {
          sent.delete(job);
          if (ask.jobId !== job) return;
          if (String(e) === "changed") return refresh();
          return failed(e);
        }
        if (ask.jobId !== job) return;
        show("wait");
        return refresh();
      }
      if (action === "ask-get-program") return void api.askGetProgram(ask.app).catch(failed);
      if (action === "ask-other") {
        chooseApp(ask, "other");
        return show("share");
      }
      if (action === "ask-setup") return show("setup");
      if (action === "ask-added") {
        chooseApp(ask, "claude");
        try {
          await api.askReaderAdded();
        } catch (e) {
          return failed(e);
        }
        if (await run(read)) show("share");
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
      if (action === "ask-answer") {
        ask.viewing = Number(el.dataset.at);
        if (await run(read)) show("findings");
        return;
      }
      if (action === "ask-another") {
        const answer = viewed(ask);
        if (!answer) return;
        // What the AI reads and the hidden words stay; only the question is new.
        chooseApp(ask, appNamed(answer.app) ?? "other");
        const scope = ask.status?.record.shares.find((s) => s.id === answer.share_id)?.scope;
        if (scope && ask.app !== "antigravity") ask.scope = scope;
        ask.hidden = [...new Set([...ask.hidden, ...(answer.hidden ?? [])])];
        ask.question = "own";
        ask.own = "";
        ask.viewing = null;
        show("share");
        globalThis.document?.getElementById("ask-own")?.focus();
        return;
      }
      if (action === "ask-record") return show("record");
      if (action === "ask-waiting") {
        followShare();
        return show("wait");
      }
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
        if (id === "ask-pick") await host.showTranscript();
        const target =
          id === "ask-pick" ? document.querySelector<HTMLElement>(".ask-pick input") : document.getElementById(id);
        const control = target?.matches("input, [tabindex]") ? target : target?.querySelector<HTMLElement>("button");
        // The floating player covers the foot of the page, so a passage tick goes to the middle.
        control?.scrollIntoView({ block: id === "ask-pick" ? "center" : "nearest" });
        control?.focus();
        return;
      }
      if (action === "ask-go") {
        const share = ask.share;
        if (!share || askNeeds(ask)) return;
        const agreed = { consent: true, training_off: true, read_to_end: ask.readToEnd };
        const job = ask.jobId!;
        const hidden = ask.hidden;
        // A share stays live until it is read or answered; a copy is out of reach once made.
        const live = ask.app !== "other";
        const program = ask.app === "chatgpt" || ask.app === "antigravity";
        if (live) sent.add(job);
        earlier.set(job, ask.status?.record.answer?.share_id);
        if (program) kindKept.add(job);
        else kindKept.delete(job);
        ask.viewing = null;
        try {
          await api.askStart(job, ask.app, askRequest(ask), share.text, agreed);
        } catch (e) {
          if (live) sent.delete(job);
          if (ask.jobId !== job) return;
          failed(e);
          return preview();
        }
        if (ask.jobId !== job) return;
        // A word hidden while this was on its way has already ended the share.
        if (ask.hidden.some((term) => !hidden.includes(term))) return;
        ask.answer = "";
        if (!program) ask.kind = "interview";
        show(live ? "wait" : "paste");
        return refresh();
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
        const quote = ask.status?.findings[finding]?.quotes[index];
        const answer = viewed(ask);
        if (quote?.kind !== "exact" || !answer) return;
        const shown = host.detail();
        const pressed = {
          finding,
          quote: index,
          answered_at_unix_ms: answer.at_unix_ms,
          text: quote.text,
          first: quote.first!,
          last: quote.last!,
        };
        // Checked against the words as they are now before the passage opens.
        const found = run((id) => api.askFound(id, pressed));
        const turn = commands;
        if (!(await found)) {
          if (turn !== commands) return;
          const why = ask.error;
          await run(read);
          if (turn !== commands) return;
          ask.error = why;
          return render();
        }
        render();
        if (shown === host.detail()) host.openPassage(pressed.first, pressed.last);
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
      if (what === "hide") {
        const was = Boolean(ask.hideDraft.trim());
        ask.hideDraft = target.value;
        if (was !== Boolean(target.value.trim())) render();
      } else if (what === "own") {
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
      if (!term) return;
      input.value = "";
      ask.hideDraft = "";
      if (ask.hidden.includes(term)) return render();
      ask.hidden = [...ask.hidden, term];
      render();
      void preview();
      // A share made before this still holds the word. The stop is asked even when
      // none is known, since one just sent may not have been heard of yet.
      const on = sharingHere() || sent.has(ask.jobId!);
      if ((await run(api.askStop)) && on) {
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
      const end = box.getBoundingClientRect().bottom;
      if (view && (end > view.bottom + 4 || end < view.top)) return;
      ask.readToEnd = true;
      render();
    },
  };
}
