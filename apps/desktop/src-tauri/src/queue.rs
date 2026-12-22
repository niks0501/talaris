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
    pub paused_job_id: Option<String>,
    pub status: QueueStatus,
    pub mode: QueueMode,
    pub done_chunks: usize,
    pub total_chunks: usize,
    pub queued_job_ids: Vec<String>,
    pub last_error: Option<String>,
}

pub type EngineFactory =
    Arc<dyn Fn(&Path) -> Result<Box<dyn TranscriptionEngine>, String> + Send + Sync>;

struct QueuedJob {
    job_id: String,
    factory: EngineFactory,
}

struct QueueInner {
    pending: VecDeque<QueuedJob>,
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

/// Single background transcription queue. Only one recognizer runs at a time,
/// each queued job keeps the engine configuration captured when queued, and the
/// engine instance is dropped immediately when a job stops or completes.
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
            active_job_id: g.active_job_id.clone(),
            active_interview_id: g.active_interview_id.clone(),
            paused_job_id: g.paused_job_id.clone(),
            status: g.status,
            mode: g.mode,
            done_chunks: g.done_chunks,
            total_chunks: g.total_chunks,
            queued_job_ids: g.pending.iter().map(|q| q.job_id.clone()).collect(),
            last_error: g.last_error.clone(),
        }
    }

    /// True when `job_id` is currently running or waiting in the queue.
    pub fn is_job_busy(&self, job_id: &str) -> bool {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.active_job_id.as_deref() == Some(job_id) || g.pending.iter().any(|q| q.job_id == job_id)
    }

    pub fn set_mode(&self, mode: QueueMode) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.mode = mode;
        if let Some(control) = &g.control {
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
                || g.pending.iter().any(|q| q.job_id == job_id)
            {
                return;
            }
            // Preserve paused/failed ownership when a different job is added;
            // only clear paused state if that same job is explicitly re-queued.
            if g.paused_job_id.as_deref() == Some(job_id.as_str()) {
                g.paused_job_id = None;
            }
            g.pending.push_back(QueuedJob { job_id, factory });
            if g.status == QueueStatus::Paused || g.status == QueueStatus::Failed {
                false
            } else if !g.worker_running {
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
            self.spawn_worker(jobs_root, on_change);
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

    /// Resumes the paused or failed job at the front of the queue ahead of
    /// any jobs queued while paused.
    pub fn resume(
        &self,
        jobs_root: PathBuf,
        factory: EngineFactory,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) -> bool {
        let should_spawn = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let Some(paused_id) = g.paused_job_id.take() else {
                return false;
            };
            g.pending.retain(|q| q.job_id != paused_id);
            g.pending.push_front(QueuedJob {
                job_id: paused_id,
                factory,
            });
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
            self.spawn_worker(jobs_root, on_change);
        }
        true
    }

    fn spawn_worker(&self, jobs_root: PathBuf, on_change: Arc<dyn Fn() + Send + Sync>) {
        let inner = self.inner.clone();
        thread::spawn(move || {
            loop {
                // Pop the job and install its Control atomically with Running
                // so Pause/Cancel cannot race a job transition.
                let (queued, control) = {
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
                    let control = Arc::new(Control::new(g.mode.into()));
                    g.active_job_id = Some(next.job_id.clone());
                    g.control = Some(control.clone());
                    g.status = QueueStatus::Running;
                    g.done_chunks = 0;
                    g.total_chunks = 0;
                    g.last_error = None;
                    (next, control)
                };

                let job_dir = match resolve_job_dir(&jobs_root, &queued.job_id) {
                    Ok(d) => d,
                    Err(e) => {
                        let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                        g.last_error = Some(e);
                        g.status = QueueStatus::Failed;
                        g.paused_job_id = Some(queued.job_id);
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
                on_change();

                let result = (queued.factory)(&job_dir).and_then(|engine| {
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
                            false
                        }
                        Ok(Outcome::Paused) => {
                            g.paused_job_id = Some(queued.job_id);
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
                            g.paused_job_id = Some(queued.job_id);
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
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;
    use talaris_core::audio::write_wav;
    use talaris_core::engine::{Segment, TimedWord};
    use talaris_core::transcript::RAW_FILE;

    struct RecordingFakeEngine {
        id: &'static str,
        order: Arc<Mutex<Vec<&'static str>>>,
        active: Arc<AtomicUsize>,
        max_active: Arc<AtomicUsize>,
    }

    impl TranscriptionEngine for RecordingFakeEngine {
        fn model(&self) -> String {
            format!("model-{}", self.id)
        }
        fn language(&self) -> String {
            "auto".into()
        }
        fn transcribe(
            &self,
            _chunk_wav: &Path,
            control: &Control,
        ) -> talaris_core::Result<Option<Vec<Segment>>> {
            let cur = self.active.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_active.fetch_max(cur, Ordering::SeqCst);
            thread::sleep(Duration::from_millis(25));
            let res = if control.stop_requested().is_some() {
                Ok(None)
            } else {
                self.order.lock().unwrap().push(self.id);
                Ok(Some(vec![Segment {
                    words: vec![TimedWord {
                        text: self.id.into(),
                        start_ms: 0,
                        end_ms: 400,
                    }],
                }]))
            };
            self.active.fetch_sub(1, Ordering::SeqCst);
            res
        }
    }

    /// Intent: two jobs execute sequentially with per-job engine config, never
    /// overlapping, and resume keeps paused job A ahead of queued job B.
    #[test]
    fn queue_runs_two_jobs_sequentially_and_resumes_paused_first() {
        let tmp = tempfile::tempdir().unwrap();
        let (job_a, dir_a, _) = create_job_dir(tmp.path(), None).unwrap();
        let (job_b, dir_b, _) = create_job_dir(tmp.path(), None).unwrap();
        write_wav(&dir_a.join("audio.wav"), &vec![0i16; 16_000]).unwrap();
        write_wav(&dir_b.join("audio.wav"), &vec![0i16; 16_000]).unwrap();

        let order = Arc::new(Mutex::new(Vec::new()));
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let mk = |id: &'static str| -> EngineFactory {
            let order = order.clone();
            let active = active.clone();
            let max_active = max_active.clone();
            Arc::new(move |_| {
                Ok(Box::new(RecordingFakeEngine {
                    id,
                    order: order.clone(),
                    active: active.clone(),
                    max_active: max_active.clone(),
                }))
            })
        };

        let queue = TranscriptionQueue::new(QueueMode::Quiet);
        let noop: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});

        // Seed paused ownership for A, enqueue B while paused, confirm B does
        // not erase A or start early, then resume and verify A runs before B.
        {
            let mut g = queue.inner.lock().unwrap();
            g.paused_job_id = Some(job_a.clone());
            g.status = QueueStatus::Paused;
        }
        queue.enqueue(
            tmp.path().to_path_buf(),
            job_b.clone(),
            mk("B"),
            noop.clone(),
        );
        assert_eq!(queue.snapshot().status, QueueStatus::Paused);
        assert_eq!(
            queue.snapshot().paused_job_id.as_deref(),
            Some(job_a.as_str())
        );
        assert!(queue.is_job_busy(&job_b));

        assert!(queue.resume(tmp.path().to_path_buf(), mk("A"), noop));
        for _ in 0..200 {
            if queue.snapshot().status == QueueStatus::Idle
                && dir_a.join(RAW_FILE).is_file()
                && dir_b.join(RAW_FILE).is_file()
            {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }

        assert_eq!(queue.snapshot().status, QueueStatus::Idle);
        assert_eq!(max_active.load(Ordering::SeqCst), 1);
        assert_eq!(*order.lock().unwrap(), vec!["A", "B"]);
    }
}
