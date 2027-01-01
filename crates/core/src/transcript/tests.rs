use super::*;
use crate::engine::parse_whisper_json;
use crate::manifest::plan_chunks;

mod metadata;
mod movement;
mod persistence;
mod quote_mapping;
mod undo_composition;

fn jfk() -> Review {
    let segments =
        parse_whisper_json(include_bytes!("../../tests/fixtures/jfk.whisper-cli.json")).unwrap();
    let chunk = plan_chunks(11_000)[0];
    Review {
        words: merge_chunks(&[(chunk, segments)]).words,
        highlights: Vec::new(),
        fixes: Vec::new(),
        next_highlight_id: 1,
        last_word: None,
        ..Review::default()
    }
}

fn shown(review: &Review) -> Vec<(Option<&str>, String)> {
    review
        .turns()
        .iter()
        .map(|t| (t.speaker, t.text()))
        .collect()
}

fn review_assert_text(review: &Review, expected: &[&str]) {
    let actual: Vec<&str> = review.words.iter().map(|w| w.text.as_str()).collect();
    assert_eq!(actual, expected);
}
