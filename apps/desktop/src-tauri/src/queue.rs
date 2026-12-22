use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;

use serde::Serialize;
use talaris_core::engine::{Control, Stop, TranscriptionEngine};
use talaris_core::job::{Outcome, transcribe_job};
use talaris_core::manifest::Manifest;

use crate::settings::QueueMode;
use crate::storage::resolve_job_dir;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum QueueStatus {
    Idle,
    Queued,
    Running,
    Paused,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, Serialize)]
pub struct QueueSnapshotDto {
    pub active_job_id: Option<String>,
    pub active_interview_id: Option<String>,
    pub status: QueueStatus,
    pub mode: QueueMode,
    pub done_chunks: usize,
    pub total_chunks: usize,
    pub queued_job_ids: Vec<String>,
    pub last_error: Option<String>,
}

struct QueueInner {
    pending: VecDeque<String>,
    active_job_id: Option<String>,
    active_interview_id: Option<String>,
    paused_job_id: Option<String>,
    status: QueueStatus,
    mode: QueueMode,
    done_chunks: usize,
    total_chunks: usize,
    last_error: Option<String>,
    control: Option<Arc<Control>>,
    worker_running: bool,
}

pub type EngineFactory =
    Arc<dyn Fn(&Path) -> Result<Box<dyn TranscriptionEngine>, String> + Send + Sync>;

/// Single background transcription queue. Only one recognizer runs at a time,
/// and its `TranscriptionEngine` is dropped immediately after each job ends so
/// Whisper model memory is released right away.
#[derive(Clone)]
pub struct TranscriptionQueue {
    inner: Arc<Mutex<QueueInner>>,
}

impl TranscriptionQueue {
    pub fn new(initial_mode: QueueMode) -> Self {
        Self {
            inner: Arc::new(Mutex::new(QueueInner {
                pending: VecDeque::new(),
                active_job_id: None,
                active_interview_id: None,
                paused_job_id: None,
                status: QueueStatus::Idle,
                mode: initial_mode,
                done_chunks: 0,
                total_chunks: 0,
                last_error: None,
                control: None,
                worker_running: false,
            })),
        }
    }

    pub fn snapshot(&self) -> QueueSnapshotDto {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        QueueSnapshotDto {
            active_job_id: g.active_job_id.clone().or_else(|| g.paused_job_id.clone()),
            active_interview_id: g.active_interview_id.clone(),
            status: g.status,
            mode: g.mode,
            done_chunks: g.done_chunks,
            total_chunks: g.total_chunks,
            queued_job_ids: g.pending.iter().cloned().collect(),
            last_error: g.last_error.clone(),
        }
    }

    pub fn set_mode(&self, mode: QueueMode) {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut guard = g;
        guard.mode = mode;
        if let Some(control) = &guard.control {
            control.set_mode(mode.into());
        }
    }

    pub fn enqueue(
        &self,
        jobs_root: PathBuf,
        job_id: String,
        factory: EngineFactory,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) {
        let should_spawn = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if g.active_job_id.as_deref() == Some(job_id.as_str())
                || g.pending.iter().any(|id| id == &job_id)
            {
                return;
            }
            if g.paused_job_id.as_deref() == Some(job_id.as_str()) {
                g.paused_job_id = None;
            }
            g.pending.push_back(job_id);
            if !g.worker_running {
                g.status = QueueStatus::Queued;
                g.last_error = None;
                g.worker_running = true;
                true
            } else {
                false
            }
        };
        on_change();
        if should_spawn {
            self.spawn_worker(jobs_root, factory, on_change);
        }
    }

    pub fn pause(&self) {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(control) = &g.control {
            control.request(Stop::Pause);
        }
    }

    pub fn cancel(&self) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(control) = &g.control {
            control.request(Stop::Cancel);
        } else {
            g.pending.clear();
            g.paused_job_id = None;
            g.active_job_id = None;
            g.active_interview_id = None;
            g.status = QueueStatus::Cancelled;
        }
    }

    pub fn resume(
        &self,
        jobs_root: PathBuf,
        factory: EngineFactory,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) -> bool {
        let resumed = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.paused_job_id.take()
        };
        if let Some(job_id) = resumed {
            self.enqueue(jobs_root, job_id, factory, on_change);
            true
        } else {
            false
        }
    }

    fn spawn_worker(
        &self,
        jobs_root: PathBuf,
        factory: EngineFactory,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) {
        let inner = self.inner.clone();
        thread::spawn(move || {
            loop {
                let (job_id, mode) = {
                    let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(next) = g.pending.pop_front() else {
                        g.worker_running = false;
                        g.active_job_id = None;
                        g.control = None;
                        if g.status == QueueStatus::Running || g.status == QueueStatus::Queued {
                            g.status = QueueStatus::Idle;
                        }
                        break;
                    };
                    g.active_job_id = Some(next.clone());
                    g.status = QueueStatus::Running;
                    g.done_chunks = 0;
                    g.total_chunks = 0;
                    g.last_error = None;
                    (next, g.mode)
                };

                let job_dir = match resolve_job_dir(&jobs_root, &job_id) {
                    Ok(d) => d,
                    Err(e) => {
                        let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                        g.last_error = Some(e);
                        g.status = QueueStatus::Failed;
                        g.paused_job_id = Some(job_id);
                        g.active_job_id = None;
                        g.control = None;
                        g.worker_running = false;
                        break;
                    }
                };
                if let Ok(m) = Manifest::load(&job_dir) {
                    let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                    g.active_interview_id = Some(m.interview_id);
                }

                let control = Arc::new(Control::new(mode.into()));
                {
                    let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                    g.control = Some(control.clone());
                }
                on_change();

                let result = factory(&job_dir).and_then(|engine| {
                    let inner_prog = inner.clone();
                    let notify = on_change.clone();
                    let out = transcribe_job(&job_dir, engine.as_ref(), &control, |done, total| {
                        {
                            let mut g = inner_prog.lock().unwrap_or_else(|e| e.into_inner());
                            g.done_chunks = done;
                            g.total_chunks = total;
                        }
                        notify();
                    })
                    .map_err(|e| e.to_string());
                    // Explicitly drop the engine so any sidecar/model state is freed at once.
                    drop(engine);
                    out
                });

                let stop_worker = {
                    let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                    g.control = None;
                    match result {
                        Ok(Outcome::Completed(_)) => {
                            g.active_job_id = None;
                            g.active_interview_id = None;
                            g.paused_job_id = None;
                            false
                        }
                        Ok(Outcome::Paused) => {
                            g.paused_job_id = Some(job_id);
                            g.active_job_id = None;
                            g.status = QueueStatus::Paused;
                            g.worker_running = false;
                            true
                        }
                        Ok(Outcome::Cancelled) => {
                            g.active_job_id = None;
                            g.active_interview_id = None;
                            g.paused_job_id = None;
                            g.pending.clear();
                            g.status = QueueStatus::Cancelled;
                            g.worker_running = false;
                            true
                        }
                        Err(err) => {
                            g.paused_job_id = Some(job_id);
                            g.active_job_id = None;
                            g.last_error = Some(err);
                            g.status = QueueStatus::Failed;
                            g.worker_running = false;
                            true
                        }
                    }
                };
                on_change();
                if stop_worker {
                    return;
                }
            }
            on_change();
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::create_job_dir;
    use std::time::Duration;
    use talaris_core::audio::write_wav;
    use talaris_core::engine::{Segment, TimedWord};
    use talaris_core::transcript::RAW_FILE;

    struct FakeEngine;

    impl TranscriptionEngine for FakeEngine {
        fn model(&self) -> String {
            "fake-sha".into()
        }
        fn language(&self) -> String {
            "auto".into()
        }
        fn transcribe(
            &self,
            _chunk_wav: &Path,
            control: &Control,
        ) -> talaris_core::Result<Option<Vec<Segment>>> {
            if control.stop_requested().is_some() {
                return Ok(None);
            }
            Ok(Some(vec![Segment {
                words: vec![TimedWord {
                    text: "hello".into(),
                    start_ms: 0,
                    end_ms: 400,
                }],
            }]))
        }
    }

    /// Intent: single background queue runs jobs sequentially, supports mode
    /// toggle, and leaves a completed raw transcript.
    #[test]
    fn queue_processes_job_and_toggles_mode() {
        let tmp = tempfile::tempdir().unwrap();
        let (job_id, dir, _) = create_job_dir(tmp.path(), "Interview 01").unwrap();
        write_wav(&dir.join("audio.wav"), &vec![0i16; 16_000]).unwrap();

        let queue = TranscriptionQueue::new(QueueMode::Quiet);
        assert_eq!(queue.snapshot().mode, QueueMode::Quiet);
        queue.set_mode(QueueMode::Fast);
        assert_eq!(queue.snapshot().mode, QueueMode::Fast);

        let factory: EngineFactory = Arc::new(|_| Ok(Box::new(FakeEngine)));
        let noop: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});
        queue.enqueue(tmp.path().to_path_buf(), job_id, factory, noop);

        for _ in 0..100 {
            if queue.snapshot().status == QueueStatus::Idle && dir.join(RAW_FILE).is_file() {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(queue.snapshot().status, QueueStatus::Idle);
        assert!(dir.join(RAW_FILE).is_file());
    }
}
