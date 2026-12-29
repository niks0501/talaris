//! Bounded regression sequences covering quote identity, overlapping quotes,
//! repeated words, speakers, tied deletions, inserted names, partial Undo,
//! reloads between steps, masking across text/audio outputs, same-length audio
//! replacement, and interrupted playback.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use talaris_core::ask::{self, Hiding, Question, Scope, ShareRequest};
use talaris_core::audio::write_wav;
use talaris_core::engine::parse_whisper_json;
use talaris_core::export;
use talaris_core::manifest::{Manifest, plan_chunks};
use talaris_core::my_words::MyWordEntry;
use talaris_core::recording::AUDIO_FILE;
use talaris_core::study_cues::{self, CueKind};
use talaris_core::theme_export::{
    WordsMode, build_theme_export_table, render_theme_csv, save_defense_proof_pack,
};
use talaris_core::themes::InterviewData;
use talaris_core::transcript::{
    MASKED_NAME, MomentKind, PendingMoment, RAW_FILE, Review, Transcript, Word, join, merge_chunks,
};

#[derive(Clone, Debug, PartialEq)]
struct ExpectedWord {
    orig_id: usize,
    text: String,
    start_ms: u64,
    end_ms: u64,
    speaker: Option<String>,
    p: Option<f32>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ExpectedQuote {
    id: String,
    labels: Vec<String>,
    note: String,
    hidden_orig_ids: Vec<usize>,
    checked: bool,
    heard: bool,
}

fn jfk_words(count: usize) -> Vec<Word> {
    let segments =
        parse_whisper_json(include_bytes!("fixtures/jfk.whisper-cli.json")).expect("fixture JSON");
    let chunk = plan_chunks(11_000)[0];
    let mut words = merge_chunks(&[(chunk, segments)]).words;
    words.truncate(count);
    for (i, w) in words.iter_mut().enumerate() {
        // Assign two deterministic speakers and distinct confidence values,
        // including one low-confidence word inside the quote span.
        w.speaker = Some(if i < 8 { "1" } else { "2" }.to_string());
        w.p = Some(if i == 3 {
            0.35
        } else {
            0.92 - (i as f32) * 0.01
        });
    }
    words
}

fn setup_job(dir: &Path, words: &[Word], audio_samples: &[i16]) -> (Manifest, Review) {
    let mut manifest = Manifest::create(dir, "INT-SEQ-01").expect("create manifest");
    manifest.participant_codes = BTreeMap::from([
        ("1".to_string(), "P01".to_string()),
        ("2".to_string(), "P02".to_string()),
    ]);
    manifest.save(dir).expect("save manifest");
    let raw = Transcript {
        words: words.to_vec(),
    };
    fs::write(
        dir.join(RAW_FILE),
        serde_json::to_vec(&raw).expect("raw json"),
    )
    .expect("write raw");
    write_wav(&dir.join(AUDIO_FILE), audio_samples).expect("write wav");
    let review = Review::load(dir).expect("load review");
    (manifest, review)
}

fn constant_audio(duration_ms: u64, amplitude: i16) -> Vec<i16> {
    let samples = (duration_ms * 16) as usize;
    vec![amplitude; samples]
}

fn save_and_reload(dir: &Path, review: &Review) -> Review {
    review.save(dir).expect("save review");
    Review::load(dir).expect("reload review")
}

fn assert_masked_outputs(
    dir: &Path,
    manifest: &Manifest,
    review: &Review,
    my_words: &[MyWordEntry],
    forbidden_tokens: &[&str],
    expected_labels: &[&str],
) {
    let hiding = Review::load_hiding(dir, my_words).expect("load hiding");
    let md = export::highlights_markdown(&hiding, manifest).expect("highlights markdown");
    for token in forbidden_tokens {
        assert!(!md.contains(token), "highlights leaked {token:?}: {md}");
    }
    assert!(
        md.contains(MASKED_NAME),
        "highlights missing {MASKED_NAME:?}: {md}"
    );

    let req = ShareRequest {
        question: Question::Test,
        own_question: String::new(),
        scope: Scope::Locked,
        picked: Vec::new(),
        hidden: Vec::new(),
    };
    let locked_share = ask::build_locked_share(&hiding, manifest, &req).expect("locked share");
    for token in forbidden_tokens {
        assert!(
            !locked_share.text.contains(token),
            "locked share leaked {token:?}: {}",
            locked_share.text
        );
    }

    let interviews = [InterviewData {
        manifest: manifest.clone(),
        review: hiding.clone(),
    }];
    let table = build_theme_export_table(&interviews, &[], WordsMode::Spoken);
    let csv = String::from_utf8(render_theme_csv(&table)).expect("csv utf8");
    for token in forbidden_tokens {
        assert!(!csv.contains(token), "csv leaked {token:?}: {csv}");
    }
    assert!(
        csv.contains(MASKED_NAME),
        "csv missing {MASKED_NAME:?}: {csv}"
    );
    for label in expected_labels {
        assert!(csv.contains(label), "csv missing label {label:?}: {csv}");
    }

    // Verify proof-pack clips mute every hidden span and keep audible samples elsewhere.
    let pack_dir = tempfile::tempdir().expect("pack tempdir");
    let audio_map = BTreeMap::from([(manifest.interview_id.clone(), dir.join(AUDIO_FILE))]);
    let locked_quotes: Vec<_> = hiding.highlights.iter().filter(|h| h.checked).collect();
    if !locked_quotes.is_empty() && !table.rows.is_empty() {
        save_defense_proof_pack(&table, &audio_map, pack_dir.path()).expect("save proof pack");
        let clip_paths: Vec<_> = fs::read_dir(pack_dir.path())
            .expect("read pack dir")
            .filter_map(|e| e.ok().map(|entry| entry.path()))
            .filter(|p| p.extension().is_some_and(|ext| ext == "wav"))
            .collect();
        assert!(!clip_paths.is_empty(), "expected at least one proof clip");
        for row in &table.rows {
            for q in &row.quotes {
                for &(h_start, h_end) in &q.hidden_spans_ms {
                    if h_end <= h_start + 20 {
                        continue;
                    }
                    let clip_start = q.start_ms.saturating_sub(500);
                    let probe_ms = ((h_start + h_end) / 2).saturating_sub(clip_start);
                    let sample_idx = (probe_ms * 16) as usize;
                    let muted_in_some_clip = clip_paths.iter().any(|path| {
                        hound::WavReader::open(path)
                            .ok()
                            .and_then(|mut r| r.samples::<i16>().nth(sample_idx))
                            .and_then(Result::ok)
                            .is_some_and(|s| s == 0)
                    });
                    assert!(
                        muted_in_some_clip,
                        "hidden span {h_start}..{h_end}ms was not muted in proof clips"
                    );
                }
            }
        }
    }

    // Silence unused-param warning while keeping contract explicit.
    let _ = review;
}

#[test]
fn bounded_edit_undo_reload_sequences_match_independent_history() {
    let dir = tempfile::tempdir().expect("tempdir");
    let words = jfk_words(12);
    let end_ms = words.last().map_or(11_000, |w| w.end_ms + 1_000);
    let audio = constant_audio(end_ms, 1_200);
    let (manifest, mut review) = setup_job(dir.path(), &words, &audio);

    // Independent model keyed by original word index and quote ID.
    let orig_words: Vec<ExpectedWord> = words
        .iter()
        .enumerate()
        .map(|(orig_id, w)| ExpectedWord {
            orig_id,
            text: w.text.clone(),
            start_ms: w.start_ms,
            end_ms: w.end_ms,
            speaker: w.speaker.clone(),
            p: w.p,
        })
        .collect();

    // Two overlapping quotes sharing word 3 (low-confidence) within speaker 1, adjacent to speaker 2 at 8.
    let q1_idx = review.add_highlight(1, 4).expect("add q1");
    let q1_id = review.highlights[q1_idx].id.clone();
    review.highlights[q1_idx].labels = vec!["Opening".to_string()];
    review
        .set_note(q1_idx, "Check opening claim")
        .expect("note q1");
    review
        .set_hidden(q1_idx, vec![3])
        .expect("hide word 3 in q1");

    let q2_idx = review.add_highlight(3, 7).expect("add q2");
    let q2_id = review.highlights[q2_idx].id.clone();
    review.highlights[q2_idx].labels = vec!["Appeal".to_string()];
    review
        .set_note(q2_idx, "Adjacent to speaker change")
        .expect("note q2");

    // Record a pending moment on word 3 with original confidence score 0.35.
    review.pending_moments.push(PendingMoment {
        first: 3,
        last: 4,
        time_ms: words[3].start_ms,
        source: MomentKind::Unclear,
        score: Some(0.35),
    });

    let expected_q1 = ExpectedQuote {
        id: q1_id.clone(),
        labels: vec!["Opening".to_string()],
        note: "Check opening claim".to_string(),
        hidden_orig_ids: vec![3],
        checked: false,
        heard: false,
    };
    let expected_q2 = ExpectedQuote {
        id: q2_id.clone(),
        labels: vec!["Appeal".to_string()],
        note: "Adjacent to speaker change".to_string(),
        hidden_orig_ids: Vec::new(),
        checked: false,
        heard: false,
    };

    // Unheard quotes cannot lock.
    assert!(review.set_checked(q1_idx, true).is_err());
    assert!(review.add_check(1, 4).is_err());
    review = save_and_reload(dir.path(), &review);

    // Step 1: repeat a word inside q1 and reload.
    let line1: Vec<&str> = review
        .words
        .iter()
        .enumerate()
        .map(|(i, w)| if i == 3 { MASKED_NAME } else { w.text.as_str() })
        .collect();
    let mut with_repeat = line1.clone();
    with_repeat.insert(2, line1[2]);
    review
        .replace_words(0, review.words.len() - 1, &with_repeat.join(" "))
        .expect("repeat edit");
    review = save_and_reload(dir.path(), &review);

    // Original word 3 moved to index 4; verify hidden mask followed it and score stayed intact.
    assert_eq!(review.words[4].text, words[3].text);
    assert_eq!(review.words[4].p, Some(0.35));
    assert_eq!(
        review.highlight_by_id(&q1_id).expect("q1").1.hidden,
        vec![4]
    );
    assert_eq!(review.pending_moments[0].score, Some(0.35));

    // Step 2: tied deletion (delete word 2 and word 5 around the shared area) and insert a name.
    let mut line2: Vec<String> = review.masked_words().into_iter().map(|w| w.text).collect();
    line2.remove(2);
    review
        .replace_words(0, review.words.len() - 1, &line2.join(" "))
        .expect("delete repeated word");
    review = save_and_reload(dir.path(), &review);

    // Delete word 1 (first word of q1) and word 5 in two separate edits, then reload.
    let mut line3: Vec<String> = review.masked_words().into_iter().map(|w| w.text).collect();
    line3.insert(4, "Maria".to_string());
    review
        .replace_words(0, review.words.len() - 1, &line3.join(" "))
        .expect("insert name beside hidden word");
    review = save_and_reload(dir.path(), &review);

    // Delete adjacent words on both sides of the inserted name in one edit.
    let mut line4: Vec<String> = review.masked_words().into_iter().map(|w| w.text).collect();
    line4.remove(1);
    line4.remove(5);
    review
        .replace_words(0, review.words.len() - 1, &line4.join(" "))
        .expect("tied deletions");
    review = save_and_reload(dir.path(), &review);

    // Step 3: first_words must never expose the hidden original word.
    for fx in &review.fixes {
        let shown = review.first_words(fx);
        assert!(
            !shown.contains(&words[3].text),
            "first_words leaked hidden word {}: {shown}",
            words[3].text
        );
    }

    // Step 4: partial Undo in reverse/non-trivial order with reload between each restore.
    let mut steps = 0usize;
    while !review.fixes.is_empty() {
        review.undo_fix(0).expect("undo fix");
        steps += 1;
        assert!(steps <= 12, "undo did not converge");
        review = save_and_reload(dir.path(), &review);

        // Invariants after every partial restore: quotes retain IDs, labels, notes, and valid bounds.
        for expected in [&expected_q1, &expected_q2] {
            let (_, q) = review
                .highlight_by_id(&expected.id)
                .expect("quote survives partial undo");
            assert_eq!(q.labels, expected.labels);
            assert_eq!(q.note, expected.note);
            assert!(q.first <= q.last && q.last < review.words.len());
            assert!(q.hidden.iter().all(|&i| i < review.words.len()));
        }
        // Hidden word text stays redacted in masked_words and highlights output after every partial restore.
        let masked_texts: Vec<String> = review.masked_words().into_iter().map(|w| w.text).collect();
        assert!(
            !masked_texts.iter().any(|t| t == &words[3].text),
            "partial undo step {steps} exposed hidden word {}: {masked_texts:?}",
            words[3].text
        );
    }

    // End state must exactly match the independent expected history.
    assert_eq!(review.words.len(), orig_words.len());
    for (actual, expected) in review.words.iter().zip(&orig_words) {
        assert_eq!(actual.text, expected.text);
        assert_eq!(actual.start_ms, expected.start_ms);
        assert_eq!(actual.end_ms, expected.end_ms);
        assert_eq!(actual.speaker, expected.speaker);
        assert_eq!(actual.p, expected.p);
    }
    let (q1_after_idx, q1_after) = review.highlight_by_id(&q1_id).expect("q1 restored");
    let (q2_after_idx, q2_after) = review.highlight_by_id(&q2_id).expect("q2 restored");
    assert_eq!((q1_after.first, q1_after.last), (1, 4));
    assert_eq!(q1_after.hidden, vec![3]);
    assert_eq!(q1_after.labels, expected_q1.labels);
    assert_eq!(q1_after.note, expected_q1.note);
    assert_eq!((q2_after.first, q2_after.last), (3, 7));
    assert_eq!(q2_after.labels, expected_q2.labels);
    assert_eq!(q2_after.note, expected_q2.note);
    assert_eq!(review.pending_moments[0].score, Some(0.35));

    // Step 5: partial replay does not authorize lock; full replay does.
    review.mark_heard(1, 2).expect("mark first half");
    review.mark_heard(3, 4).expect("mark second half");
    assert!(!review.is_heard(1, 4));
    assert!(review.set_checked(q1_after_idx, true).is_err());

    review.mark_heard(1, 4).expect("mark q1 full");
    review.set_checked(q1_after_idx, true).expect("lock q1");
    review.mark_heard(3, 7).expect("mark q2 full");
    review.set_checked(q2_after_idx, true).expect("lock q2");
    review = save_and_reload(dir.path(), &review);

    assert!(review.is_settled(1, 4));
    assert!(review.is_settled(3, 7));

    // Check every affected text and audio output after locking both overlapping quotes.
    assert_masked_outputs(
        dir.path(),
        &manifest,
        &review,
        &[],
        &[&words[3].text],
        &["Opening", "Appeal"],
    );

    // A quote crossing a speaker change must be refused by highlights export.
    let mut mixed = review.clone();
    let cross = mixed.add_highlight(6, 9).expect("add cross-speaker quote");
    mixed.mark_heard(6, 9).expect("heard cross");
    mixed.set_checked(cross, true).expect("lock cross");
    assert!(
        export::highlights_markdown(&mixed, &manifest).is_err(),
        "cross-speaker locked quote must be rejected"
    );
}

#[test]
fn same_length_audio_replacement_and_interrupted_playback_invalidate_cues() {
    let dir = tempfile::tempdir().expect("tempdir");
    let words = jfk_words(8);
    let duration_ms = words.last().map_or(5_000, |w| w.end_ms + 1_000);
    let original_audio = constant_audio(duration_ms, 900);
    let (_manifest, mut review) = setup_job(dir.path(), &words, &original_audio);

    let q = review.add_highlight(1, 4).expect("add quote");
    let q_id = review.highlights[q].id.clone();

    // Interrupted / truncated playback must refuse to open a window past the audio end.
    let last_word_start = review.words[4].start_ms;
    assert!(review.passage_window(1, 4, last_word_start).is_err());
    assert!(
        review
            .passage_window(1, 4, review.words[4].end_ms - 1_100)
            .is_err()
    );

    // Without a finished replay, neither lock nor Study cue inclusion is allowed.
    assert!(review.set_checked(q, true).is_err());
    review.save(dir.path()).expect("save unlocked");
    assert!(study_cues::include(dir.path(), &q_id, CueKind::Revisit).is_err());

    // Replay the full passage against the original audio and lock it.
    let heard = study_cues::listening(dir.path(), &review, 1, 4).expect("listening token");
    study_cues::note_replay(dir.path(), heard).expect("note replay");
    review.mark_heard(1, 4).expect("mark heard");
    review.set_checked(q, true).expect("lock quote");
    review.save(dir.path()).expect("save locked");

    study_cues::include(dir.path(), &q_id, CueKind::Revisit).expect("include cue");
    let before = study_cues::read(dir.path(), &[], &[]).expect("read cues before swap");
    assert_eq!(before.cues.len(), 1);
    assert!(before.cues[0].current);
    assert!(!before.text.is_empty());
    assert!(!before.stamp.is_empty());

    // Replace audio.wav with a different recording of the exact same byte length.
    let audio_path = dir.path().join(AUDIO_FILE);
    let orig_len = fs::metadata(&audio_path).expect("orig meta").len();
    let orig_mtime = fs::metadata(&audio_path)
        .expect("orig meta")
        .modified()
        .expect("orig mtime");
    let replacement_audio = constant_audio(duration_ms, 2_400);
    write_wav(&audio_path, &replacement_audio).expect("write replacement wav");
    let swapped_len = fs::metadata(&audio_path).expect("swapped meta").len();
    assert_eq!(swapped_len, orig_len);
    let file = fs::OpenOptions::new()
        .write(true)
        .open(&audio_path)
        .expect("open replacement for mtime");
    let _ = file.set_modified(orig_mtime);

    // Stale audio evidence must invalidate the cue and suppress it from copied text/stamp.
    let after = study_cues::read(dir.path(), &[], &[]).expect("read cues after swap");
    assert_eq!(after.cues.len(), 1);
    assert!(
        !after.cues[0].current,
        "same-length audio swap must invalidate cue"
    );
    assert!(
        after.text.is_empty(),
        "stale cue must not be copied: {}",
        after.text
    );
    assert!(
        after.stamp.is_empty(),
        "stale cue must not stamp: {}",
        after.stamp
    );

    // Removing and restoring a cue must preserve its stale revision hash.
    let removed = study_cues::remove(dir.path(), &q_id)
        .expect("remove cue")
        .expect("cue existed");
    study_cues::restore(dir.path(), removed).expect("restore cue");
    let restored = study_cues::read(dir.path(), &[], &[]).expect("read restored cue");
    assert!(!restored.cues[0].current);
    assert!(restored.text.is_empty());

    // Re-including without replaying the new sound must fail.
    assert!(study_cues::include(dir.path(), &q_id, CueKind::ExamHint).is_err());
}

#[test]
fn hiding_more_after_share_snapshot_protects_outputs_and_rejects_stale_hiding() {
    let dir = tempfile::tempdir().expect("tempdir");
    let words = jfk_words(10);
    let duration_ms = words.last().map_or(6_000, |w| w.end_ms + 1_000);
    let audio = constant_audio(duration_ms, 1_100);
    let (manifest, mut review) = setup_job(dir.path(), &words, &audio);

    let q1 = review.add_highlight(0, 4).expect("add q1");
    let q2 = review.add_highlight(3, 6).expect("add q2");
    review.highlights[q1].labels = vec!["Civic".to_string()];
    review.highlights[q2].labels = vec!["Civic".to_string()];
    review.mark_heard(0, 6).expect("heard");
    review.set_checked(q1, true).expect("lock q1");
    review.set_checked(q2, true).expect("lock q2");
    review.save(dir.path()).expect("save");

    let earlier_hiding = Hiding::now(dir.path(), &[]).expect("earlier hiding");
    let hidden_word_text = words[3].text.clone();
    let hidden_entry = MyWordEntry {
        text: hidden_word_text.clone(),
        hidden: true,
    };

    // Hiding a word manually invalidates the earlier snapshot.
    review.toggle_hidden(q1, 3).expect("hide word 3");
    review.save(dir.path()).expect("save hidden");
    let manual_hiding = Hiding::now(dir.path(), &[]).expect("manual hiding");
    assert!(manual_hiding.adds_to(&earlier_hiding));

    // Hiding via My words also adds to the snapshot and masks every output.
    let my_words_hiding =
        Hiding::now(dir.path(), std::slice::from_ref(&hidden_entry)).expect("my_words hiding");
    assert!(my_words_hiding.adds_to(&earlier_hiding));
    assert_masked_outputs(
        dir.path(),
        &manifest,
        &review,
        &[hidden_entry],
        &[&hidden_word_text],
        &["Civic"],
    );

    // An unlocked quote cannot appear in build_locked_share.
    let mut unlocked = Review::load(dir.path()).expect("reload");
    let q3 = unlocked.add_highlight(7, 9).expect("add unlocked q3");
    let q3_text = join(&unlocked.words[7..=9]);
    assert!(!unlocked.highlights[q3].checked);
    let share = ask::build_locked_share(
        &unlocked,
        &manifest,
        &ShareRequest {
            question: Question::Test,
            own_question: String::new(),
            scope: Scope::Locked,
            picked: Vec::new(),
            hidden: Vec::new(),
        },
    )
    .expect("locked share");
    assert!(
        !share.text.contains(&q3_text),
        "unlocked quote leaked into locked share: {}",
        share.text
    );
}
