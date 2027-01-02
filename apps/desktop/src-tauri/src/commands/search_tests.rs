use super::*;
use std::collections::BTreeMap;
use talaris_core::search::{MatchField, SearchHit, SearchResults};
use talaris_core::transcript::{Transcript, Word};
use ts_rs::{Config, TS, TypeVisitor};

fn seed_job(app_root: &Path, name: &str, words: &[&str]) -> (String, PathBuf) {
    let j_root = ensure_safe_jobs_root(app_root).unwrap();
    let (job_id, dir, mut manifest) = create_job_dir(&j_root, Some(name)).unwrap();
    manifest.participant_codes.insert("S1".into(), "P01".into());
    manifest.save(&dir).unwrap();
    let transcript = Transcript {
        words: words
            .iter()
            .enumerate()
            .map(|(i, text)| Word {
                text: (*text).to_string(),
                start_ms: u64::try_from(i).unwrap_or(0) * 500,
                end_ms: u64::try_from(i).unwrap_or(0) * 500 + 400,
                segment: 0,
                speaker: Some("S1".into()),
                p: Some(0.95),
                speaker_source: None,
                speaker_unsure: false,
            })
            .collect(),
    };
    write_json(&dir.join(RAW_FILE), &transcript).unwrap();
    (job_id, dir)
}

#[test]
fn search_index_tracks_startup_refresh_delete_my_words_and_skips_unreadable() {
    let tmp = tempfile::tempdir().unwrap();
    let (j1, dir1) = seed_job(
        tmp.path(),
        "Clinic visit",
        &["Discuss", "Maria", "Santos", "budget", "today"],
    );
    let (_j2, dir2) = seed_job(tmp.path(), "Broken note", &["unreadable"]);
    fs::write(dir2.join(RAW_FILE), b"{\"words\":[").unwrap();

    let state = AppState::new(tmp.path().to_path_buf());
    let hits = state.search_index("budget", None, None);
    assert_eq!(hits.total, 1);
    assert_eq!(hits.hits[0].job_id, j1);
    assert_eq!(hits.hits[0].first_word, Some(3));
    assert_eq!(hits.hits[0].start_ms, Some(1500));
    assert_eq!(state.search_index("unreadable", None, None).total, 0);

    let entries: Vec<String> = fs::read_dir(tmp.path())
        .unwrap()
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().to_lowercase())
        .collect();
    assert!(
        entries
            .iter()
            .all(|name| !name.contains("search") && !name.contains("index")),
        "search index must never write files to disk: {entries:?}"
    );

    Manifest::update(&dir1, |m| {
        m.display_name = Some("Dental follow up".into());
    })
    .unwrap();
    state.refresh_row(&j1, None);
    assert_eq!(state.search_index("dental", None, None).total, 1);
    assert_eq!(state.search_index("clinic", None, None).total, 0);

    {
        let mut settings = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        settings.my_words = vec![MyWordEntry {
            text: "Maria Santos".into(),
            hidden: true,
        }];
    }
    state.rescan();
    assert_eq!(state.search_index("maria", None, None).total, 0);
    assert_eq!(state.search_index("santos", None, None).total, 0);
    assert_eq!(
        state.search_index("\"discuss budget\"", None, None).total,
        0
    );
    assert_eq!(state.search_index("budget", None, None).total, 1);

    state.remove_row(&j1);
    assert_eq!(state.search_index("budget", None, None).total, 0);
    assert_eq!(state.search_index("dental", None, None).total, 0);
}

#[derive(Default)]
struct SearchBindings(BTreeMap<String, String>);

impl TypeVisitor for SearchBindings {
    fn visit<T: TS + 'static + ?Sized>(&mut self) {
        if T::output_path().is_none() {
            return;
        }
        let config = Config::default().with_large_int("number");
        let name = T::ident(&config);
        let decl = format!("export {}", T::decl(&config));
        self.0.entry(name).or_insert(decl);
        T::visit_dependencies(self);
    }
}

#[test]
fn search_bindings_match_rust() -> std::io::Result<()> {
    let mut types = SearchBindings::default();
    types.visit::<MatchField>();
    types.visit::<SearchHit>();
    types.visit::<SearchResults>();
    let mut expected = String::new();
    for decl in types.0.values() {
        for line in decl.lines() {
            expected.push_str(line.trim_end());
            expected.push('\n');
        }
    }
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/search-types.ts");
    let actual = fs::read_to_string(&path)?.replace("\r\n", "\n");
    assert_eq!(actual, expected);
    Ok(())
}
