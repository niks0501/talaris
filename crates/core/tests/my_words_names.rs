//! Intent: a name My words marks hidden never reaches a saved file or a proof
//! clip, though nobody pressed it in Review.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use talaris_core::ask::{self, Question, Scope, ShareRequest};
use talaris_core::audio::write_wav;
use talaris_core::export::{self, ExportFormat};
use talaris_core::manifest::Manifest;
use talaris_core::my_words::MyWordEntry;
use talaris_core::recording::AUDIO_FILE;
use talaris_core::theme_export::{
    WordsMode, build_theme_export_table, render_theme_csv, save_defense_proof_pack,
};
use talaris_core::themes::InterviewData;
use talaris_core::transcript::{RAW_FILE, Review, Transcript, Word};

/// One second to a word, so a clip's samples can be read by word number.
fn words(texts: &str) -> Vec<Word> {
    texts
        .split(' ')
        .zip(0u64..)
        .map(|(text, i)| Word {
            text: text.into(),
            start_ms: i * 1_000,
            end_ms: (i + 1) * 1_000,
            segment: 0,
            speaker: Some("1".into()),
            speaker_source: None,
            speaker_unsure: false,
            p: Some(0.95),
        })
        .collect()
}

fn entry(text: &str, hidden: bool) -> MyWordEntry {
    MyWordEntry {
        text: text.into(),
        hidden,
    }
}

fn job(dir: &Path, spoken: &str, name: Option<&str>) -> Review {
    let mut manifest = Manifest::create(dir, "Interview 04").unwrap();
    manifest.display_name = name.map(str::to_string);
    manifest.participant_codes.insert("1".into(), "P03".into());
    manifest.save(dir).unwrap();
    let words = words(spoken);
    fs::write(
        dir.join(RAW_FILE),
        serde_json::to_vec(&Transcript {
            words: words.clone(),
        })
        .unwrap(),
    )
    .unwrap();
    write_wav(
        &dir.join(AUDIO_FILE),
        &vec![1_000; 16_000 * (words.len() + 1)],
    )
    .unwrap();
    Review::load(dir).unwrap()
}

fn quote_all(review: &mut Review, label: &str, note: &str) {
    let index = review.add_highlight(0, review.words.len() - 1).unwrap();
    let quote = &mut review.highlights[index];
    quote.labels = vec![label.into()];
    quote.note = note.into();
    quote.heard = true;
    quote.checked = true;
}

#[test]
fn every_saved_file_hides_the_names_my_words_marks_hidden() {
    let dir = tempfile::tempdir().unwrap();
    let mut review = job(
        dir.path(),
        "Kay Aling Rosa, at kay Maria's anak. Marianne Rosa Jun",
        Some("Aling Rosa 1"),
    );
    quote_all(&mut review, "Utang kay Maria", "Ask ALING ROSA again.");
    review.save(dir.path()).unwrap();
    let my_words = [
        entry("Aling Rosa", true),
        entry("maria", true),
        entry("Jun", false),
    ];
    let spoken = "Kay [name] [name] at kay [name] anak. Marianne Rosa Jun";

    let out = tempfile::tempdir().unwrap();
    for format in ExportFormat::ALL {
        let dest = out.path().join(format!("export.{}", format.extension()));
        export::save(dir.path(), format, &dest, &my_words).unwrap();
        if format != ExportFormat::Docx {
            let text = fs::read_to_string(&dest).unwrap();
            assert!(
                !text.contains("Aling") && !text.contains("Maria'"),
                "{text}"
            );
            assert!(text.contains("Marianne") && text.contains("Jun"), "{text}");
        }
    }
    let highlights = out.path().join("highlights.md");
    export::save_highlights(dir.path(), &highlights, &my_words).unwrap();
    assert!(fs::read_to_string(&highlights).unwrap().contains(spoken));

    let manifest = Manifest::load(dir.path()).unwrap();
    let loaded = Review::load_hiding(dir.path(), &my_words).unwrap();
    assert!(
        export::coded_quote(&loaded, &manifest, 0)
            .unwrap()
            .contains(spoken)
    );
    assert!(
        ask::build_share(
            &loaded,
            &manifest,
            &ShareRequest {
                question: Question::Test,
                own_question: String::new(),
                scope: Scope::Locked,
                picked: Vec::new(),
                hidden: Vec::new(),
            }
        )
        .unwrap()
        .text
        .contains(spoken)
    );

    let interviews = [InterviewData {
        manifest,
        review: loaded.into_review(),
    }];
    let table = build_theme_export_table(&interviews, &[], WordsMode::Spoken);
    let csv = String::from_utf8(render_theme_csv(&table)).unwrap();
    assert!(csv.contains("Utang kay [name]"), "{csv}");
    assert!(csv.contains("[name] 1"), "{csv}");
    assert!(csv.contains("Ask [name] again."), "{csv}");
    assert!(!csv.contains("ALING") && !csv.contains("Maria,"), "{csv}");

    let pack = out.path().join("pack");
    let audio = BTreeMap::from([("Interview 04".to_string(), dir.path().join(AUDIO_FILE))]);
    save_defense_proof_pack(&table, &audio, &pack).unwrap();
    let clip = fs::read_dir(&pack)
        .unwrap()
        .map(|file| file.unwrap().path())
        .find(|path| path.extension().is_some_and(|x| x == "wav"))
        .unwrap();
    assert!(!clip.to_string_lossy().contains("Maria"), "{clip:?}");
    let samples: Vec<i16> = hound::WavReader::open(&clip)
        .unwrap()
        .samples()
        .map(|s| s.unwrap())
        .collect();
    let silent: Vec<bool> = (0..10)
        .map(|word| samples[word * 16_000 + 8_000] == 0)
        .collect();
    assert_eq!(
        silent,
        [
            false, true, true, false, false, true, false, false, false, false
        ]
    );

    // Nothing is stored: unmarking the entry shows the name again.
    let shown = Review::load_hiding(dir.path(), &[entry("Aling Rosa", false)]).unwrap();
    assert_eq!(shown.masked_words()[1].text, "Aling");
}

#[test]
fn a_name_a_fix_wrote_over_stays_silent_and_unspelled() {
    let dir = tempfile::tempdir().unwrap();
    let mut review = job(dir.path(), "utang ni Maria talaga", None);
    review.replace_words(2, 2, "kapitbahay").unwrap();
    quote_all(&mut review, "Utang", "");
    review.save(dir.path()).unwrap();

    let loaded = Review::load_hiding(dir.path(), &[entry("Maria", true)]).unwrap();
    assert_eq!(loaded.first_words(&loaded.fixes[0]), "[name]");
    let interviews = [InterviewData {
        manifest: Manifest::load(dir.path()).unwrap(),
        review: loaded.into_review(),
    }];
    let table = build_theme_export_table(&interviews, &[], WordsMode::Spoken);
    assert_eq!(table.rows[0].quotes[0].hidden_spans_ms, [(2_000, 3_000)]);
    assert_eq!(table.rows[0].quotes[0].first_words, "[name]");
}
