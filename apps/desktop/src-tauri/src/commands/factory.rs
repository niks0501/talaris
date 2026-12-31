use super::*;
use crate::queue::Failure;

impl AppState {
    pub fn engine_factory(&self) -> EngineFactory {
        self.engine_factory_with(storage::available_memory_bytes())
    }

    pub(super) fn engine_factory_with(&self, free_bytes: Option<u64>) -> EngineFactory {
        let settings = self
            .settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let m_root = models_root(&self.app_root);
        let damaged = self
            .bundled_check
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|c| c.damaged_files.clone())
            .unwrap_or_default();
        let accurate_damaged = damaged
            .iter()
            .any(|f| f == models::LARGE_V3_TURBO_Q5_0.file);
        let resolved_spec = select_model_for_settings(&settings, accurate_damaged, free_bytes);
        // More accurate was picked and is sound, so only memory chose Fast.
        let short_of_memory = !accurate_damaged
            && settings.listening_choice == ListeningChoice::Accurate
            && resolved_spec.1.is_some();
        let check = self.bundled_check.clone();
        if resolved_spec.1.is_some() {
            *self
                .listening_notice
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = resolved_spec.1.clone();
        }
        Arc::new(move |job_dir| {
            #[cfg(windows)]
            {
                let bundled = storage::bundled_speech_dir();
                let exe =
                    storage::resolve_engine_path(&settings.whisper_cli_path, bundled.as_deref())
                        .ok_or_else(Failure::missing_engine)?;
                let spec = resolved_spec.0;
                let unusable = |what| Failure::model(what, spec.name, short_of_memory);
                let model_path = storage::resolve_model_path(&m_root, bundled.as_deref(), spec)
                    .ok_or_else(|| unusable(format!("Model {} is not installed.", spec.name)))?;
                // Reuse the prompt recorded on this job when resuming so a
                // mid-job edit to My words never mixes prompts across chunks.
                let recorded_prompt = Manifest::load(job_dir)
                    .ok()
                    .and_then(|m| m.transcription)
                    .and_then(|t| t.prompt);
                let prompt = recorded_prompt
                    .or_else(|| talaris_core::my_words::build_whisper_prompt(&settings.my_words));
                let engine =
                    talaris_core::engine::WhisperCli::new(&exe, &model_path, &settings.language)?
                        .with_prompt(prompt);
                if engine.model() != spec.sha256 {
                    reject(&check, spec);
                    let what = format!("Model {} did not pass verification.", spec.name);
                    return Err(unusable(what));
                }
                Ok(Box::new(engine) as Box<dyn TranscriptionEngine>)
            }
            #[cfg(not(windows))]
            {
                let _ = (
                    &settings,
                    &m_root,
                    &resolved_spec,
                    &check,
                    short_of_memory,
                    job_dir,
                );
                Err(Failure::other(
                    "local whisper-cli.exe transcription is only supported on Windows".into(),
                ))
            }
        })
    }
}
