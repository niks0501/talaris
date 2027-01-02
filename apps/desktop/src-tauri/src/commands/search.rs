use super::*;
use talaris_core::search::SearchResults;

/// Runs a privacy-redacted, in-memory BM25 search without touching disk,
/// `Lane::Edit`, or Whisper.
#[tauri::command(async)]
pub fn search_recordings(
    state: State<'_, AppState>,
    query: String,
    folder_id: Option<String>,
    limit: Option<usize>,
) -> Result<SearchResults, Plain> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(SearchResults::default());
    }
    if storage::check_jobs_root_sync(&state.app_root).is_some() {
        return Ok(SearchResults::default());
    }
    Ok(state.search_index(trimmed, folder_id.as_deref(), limit))
}

#[cfg(test)]
#[path = "search_folder_tests.rs"]
mod folder_tests;

#[cfg(test)]
#[path = "search_tests.rs"]
mod tests;
