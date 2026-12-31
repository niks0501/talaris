use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Instant;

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
    pub estimated_minutes_left: Option<u32>,
    pub queued_job_ids: Vec<String>,
    pub last_error: Option<String>,
    pub last_error_message: Option<String>,
}

/// Maps raw transcription failures to plain-word messages that reassure the
/// student their recording is safe and tell them what to do next.
/// Says which file is wanted and the page that adds it.
fn missing_model_advice(lower: &str) -> String {
    let (what, page) = if lower.contains("model large v3 turbo") {
        ("The More accurate speech file", "Speech files")
    } else if lower.contains("model small") {
        ("The Fast speech file", "Speech files")
    } else if lower.contains("model tiny") {
        ("The Tiny speech model", "Speech model")
    } else if lower.contains("model base") {
        ("The Base speech model", "Speech model")
    } else if lower.contains("model medium") {
        ("The Medium speech model", "Speech model")
    } else {
        ("The speech model", "Speech files")
    };
    format!(
        "{what} is missing or damaged. The recording is safe. Add it under {page} in Settings, then go on."
    )
}

pub fn describe_transcription_error(raw: &str) -> String {
    let lower = raw.to_lowercase();
    if lower.contains("whisper-cli")
        || lower.contains("engine")
        || lower.contains("os error 2")
        || lower.contains("os error 3")
        || (lower.contains("executable") && lower.contains("not found"))
    {
        "The speech engine is missing. The recording is safe. Pick whisper-cli.exe in Settings, then go on."
            .into()
    } else if lower.contains("audio")
        || lower.contains("wav")
        || lower.contains("header")
        || lower.contains("unreadable")
        || lower.contains("hound")
        || lower.contains("cannot decode")
    {
        "The audio file could not be read. The recording is safe on this PC. Try again, or import another copy."
            .into()
    } else if lower.contains("model")
        || lower.contains("checksum")
        || lower.contains("sha256")
        || lower.contains("ggml")
        || lower.contains("corrupt")
    {
        if lower.contains("free memory for more accurate") {
            return "Not enough free memory for More accurate, and the Fast speech file is not added or is damaged. The recording is safe. Close other apps and go on, or add Fast under Speech files in Settings."
                .into();
        }
        missing_model_advice(&lower)
    } else if lower.contains("out of memory")
        || lower.contains("cannot allocate")
        || lower.contains("not enough memory")
        || lower.contains("enomem")
        || lower.contains("0xc0000017")
    {
        "This PC ran out of memory. The recording is safe. Close other apps, then go on.".into()
    } else if lower.contains("disk full")
        || lower.contains("no space")
        || lower.contains("not enough space")
        || lower.contains("enospc")
        || lower.contains("os error 112")
    {
        "This PC ran out of disk space. The recording is safe. Free some space, then go on.".into()
    } else {
        "Turning this interview into text stopped. The recording is safe on this PC. Try again to go on."
            .into()
    }
}

/// Estimates minutes remaining from this PC's measured speed on completed chunks.
/// Returns `None` until at least one chunk has finished.
pub fn estimate_remaining_minutes(
    done_chunks: usize,
    total_chunks: usize,
    elapsed_ms: u64,
) -> Option<u32> {
    if done_chunks == 0 || total_chunks <= done_chunks || elapsed_ms == 0 {
        return None;
    }
    let per_chunk_ms = elapsed_ms as f64 / done_chunks as f64;
    let remaining_ms = per_chunk_ms * (total_chunks - done_chunks) as f64;
    Some((remaining_ms / 60_000.0).ceil().max(1.0) as u32)
}

pub type CompletionCallback = Arc<dyn Fn(&str) + Send + Sync>;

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
    paused_factory: Option<EngineFactory>,
    status: QueueStatus,
    mode: QueueMode,
    done_chunks: usize,
    total_chunks: usize,
    estimated_minutes_left: Option<u32>,
    last_error: Option<String>,
    control: Option<Arc<Control>>,
    on_completed: Option<CompletionCallback>,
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
                paused_factory: None,
                status: QueueStatus::Idle,
                mode: initial_mode,
                done_chunks: 0,
                total_chunks: 0,
                estimated_minutes_left: None,
                last_error: None,
                control: None,
                on_completed: None,
                worker_running: false,
            })),
        }
    }

    pub fn set_on_completed(&self, cb: CompletionCallback) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.on_completed = Some(cb);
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
            estimated_minutes_left: g.estimated_minutes_left,
            queued_job_ids: g.pending.iter().map(|q| q.job_id.clone()).collect(),
            last_error_message: g.last_error.as_deref().map(describe_transcription_error),
            last_error: g.last_error.clone(),
        }
    }

    /// True when `job_id` is currently running or waiting in the queue.
    pub fn is_job_busy(&self, job_id: &str) -> bool {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.active_job_id.as_deref() == Some(job_id) || g.pending.iter().any(|q| q.job_id == job_id)
    }

    /// Non-blocking check for whether the queue has no active worker or running job.
    pub fn try_is_idle(&self) -> bool {
        self.inner.try_lock().is_ok_and(|g| {
            !g.worker_running && g.active_job_id.is_none() && g.status != QueueStatus::Running
        })
    }

    pub fn set_mode(&self, mode: QueueMode) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.mode = mode;
        if let Some(control) = &g.control {
            control.set_mode(mode.into());
        }
    }

    /// Removes a deleted job from pending or paused ownership and restarts
    /// remaining pending work so deleting a paused/failed owner never strands it.
    pub fn detach_deleted(
        &self,
        job_id: &str,
        jobs_root: PathBuf,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) {
        let should_spawn = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.pending.retain(|q| q.job_id != job_id);
            if g.paused_job_id.as_deref() == Some(job_id) {
                g.paused_job_id = None;
                g.paused_factory = None;
                g.last_error = None;
                if g.pending.is_empty() {
                    if g.status == QueueStatus::Paused || g.status == QueueStatus::Failed {
                        g.status = QueueStatus::Idle;
                    }
                    false
                } else if !g.worker_running {
                    g.status = QueueStatus::Queued;
                    g.worker_running = true;
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };
        if should_spawn {
            on_change();
            self.spawn_worker(jobs_root, on_change);
        }
    }

    pub fn enqueue(
        &self,
        jobs_root: PathBuf,
        job_id: String,
        factory: EngineFactory,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<(), String> {
        let should_spawn = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if g.paused_job_id.as_deref() == Some(job_id.as_str()) {
                return Err("this job is paused or stopped; use Resume instead".into());
            }
            if g.active_job_id.as_deref() == Some(job_id.as_str())
                || g.pending.iter().any(|q| q.job_id == job_id)
            {
                return Ok(());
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
        Ok(())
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
            g.paused_factory = None;
            g.active_job_id = None;
            g.active_interview_id = None;
            g.status = QueueStatus::Cancelled;
        }
    }

    /// Resumes the paused or failed job at the front of the queue ahead of
    /// pending jobs. Normal pauses keep their original engine configuration;
    /// failed retries accept `fallback_factory` so corrected settings apply.
    pub fn resume(
        &self,
        jobs_root: PathBuf,
        fallback_factory: EngineFactory,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) -> bool {
        let should_spawn = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let Some(paused_id) = g.paused_job_id.take() else {
                return false;
            };
            let saved_factory = g.paused_factory.take();
            let factory = saved_factory.unwrap_or(fallback_factory);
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
                    g.estimated_minutes_left = None;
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
                        g.paused_factory = None;
                        g.active_job_id = None;
                        g.control = None;
                        g.worker_running = false;
                        break;
                    }
                };
                let (display_name, baseline) = Manifest::load(&job_dir)
                    .map(|m| {
                        let done = m
                            .transcription
                            .as_ref()
                            .map_or(0, |t| t.chunks.iter().filter(|c| c.done).count());
                        (m.name().to_string(), done)
                    })
                    .unwrap_or_else(|_| (queued.job_id.clone(), 0));
                {
                    let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                    g.active_interview_id = Some(display_name.clone());
                }
                on_change();

                let factory_for_pause = queued.factory.clone();
                let started_at = Instant::now();
                let result = (queued.factory)(&job_dir).and_then(|engine| {
                    let inner_prog = inner.clone();
                    let notify = on_change.clone();
                    let out = transcribe_job(&job_dir, engine.as_ref(), &control, |done, total| {
                        let done_this_run = done.saturating_sub(baseline);
                        let elapsed_ms = started_at.elapsed().as_millis() as u64;
                        let eta = if done_this_run > 0 {
                            estimate_remaining_minutes(
                                done_this_run,
                                total.saturating_sub(baseline),
                                elapsed_ms,
                            )
                        } else {
                            None
                        };
                        {
                            let mut g = inner_prog.lock().unwrap_or_else(|e| e.into_inner());
                            g.done_chunks = done;
                            g.total_chunks = total;
                            g.estimated_minutes_left = eta;
                        }
                        notify();
                    })
                    .map_err(|e| e.to_string());
                    drop(engine);
                    out
                });

                let (stop_worker, completed) = {
                    let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                    g.control = None;
                    g.estimated_minutes_left = None;
                    match result {
                        Ok(Outcome::Completed(_)) => {
                            g.active_job_id = None;
                            g.active_interview_id = None;
                            (false, g.on_completed.clone().map(|cb| (cb, queued.job_id)))
                        }
                        Ok(Outcome::Paused) => {
                            g.paused_job_id = Some(queued.job_id);
                            g.paused_factory = Some(factory_for_pause);
                            g.active_job_id = None;
                            g.status = QueueStatus::Paused;
                            g.worker_running = false;
                            (true, None)
                        }
                        Ok(Outcome::Cancelled) => {
                            g.active_job_id = None;
                            g.active_interview_id = None;
                            g.paused_job_id = None;
                            g.paused_factory = None;
                            g.pending.clear();
                            g.status = QueueStatus::Cancelled;
                            g.worker_running = false;
                            (true, None)
                        }
                        Err(err) => {
                            g.paused_job_id = Some(queued.job_id);
                            g.paused_factory = None;
                            g.active_job_id = None;
                            g.last_error = Some(err);
                            g.status = QueueStatus::Failed;
                            g.worker_running = false;
                            (true, None)
                        }
                    }
                };
                if let Some((cb, job_id)) = completed {
                    cb(&job_id);
                }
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
    use std::sync::Condvar;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::time::Duration;
    use talaris_core::audio::write_wav;
    use talaris_core::engine::{Segment, TimedWord};
    use talaris_core::transcript::Review;

    struct PauseGate {
        released: Mutex<bool>,
        cvar: Condvar,
    }

    impl PauseGate {
        fn new() -> Self {
            Self {
                released: Mutex::new(false),
                cvar: Condvar::new(),
            }
        }

        fn release(&self) {
            let mut released = self.released.lock().unwrap();
            *released = true;
            self.cvar.notify_all();
        }

        fn wait(&self, timeout: Duration) -> bool {
            let guard = self.released.lock().unwrap();
            let (guard, _) = self
                .cvar
                .wait_timeout_while(guard, timeout, |released| !*released)
                .unwrap();
            *guard
        }
    }

    fn wait_for_status(
        rx: &mpsc::Receiver<QueueStatus>,
        queue: &TranscriptionQueue,
        want: QueueStatus,
        timeout: Duration,
    ) {
        let deadline = Instant::now() + timeout;
        loop {
            if queue.snapshot().status == want {
                return;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                panic!(
                    "timed out waiting for status {want:?}, last status {:?}",
                    queue.snapshot().status
                );
            }
            match rx.recv_timeout(remaining) {
                Ok(status) if status == want => return,
                Ok(_) => continue,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if queue.snapshot().status == want {
                        return;
                    }
                    panic!(
                        "timed out waiting for status {want:?}, last status {:?}",
                        queue.snapshot().status
                    );
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    panic!("queue change channel disconnected while waiting for {want:?}");
                }
            }
        }
    }

    struct ControlledFakeEngine {
        id: &'static str,
        order: Arc<Mutex<Vec<&'static str>>>,
        active: Arc<AtomicUsize>,
        max_active: Arc<AtomicUsize>,
        pause_once: Option<(Arc<AtomicBool>, mpsc::Sender<()>, Arc<PauseGate>)>,
    }

    impl TranscriptionEngine for ControlledFakeEngine {
        fn model(&self) -> String {
            format!("model-{}", self.id)
        }
        fn language(&self) -> String {
            "auto".into()
        }
        fn transcribe(
            &self,
            _chunk_wav: &[u8],
            control: &Control,
        ) -> talaris_core::Result<Option<Vec<Segment>>> {
            let cur = self.active.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_active.fetch_max(cur, Ordering::SeqCst);
            if let Some((flag, tx, gate)) = &self.pause_once
                && flag.swap(false, Ordering::SeqCst)
            {
                let _ = tx.send(());
                assert!(
                    gate.wait(Duration::from_secs(2)),
                    "timed out waiting for pause handshake"
                );
                if control.stop_requested().is_some() {
                    self.active.fetch_sub(1, Ordering::SeqCst);
                    return Ok(None);
                }
            }
            let res = if control.stop_requested().is_some() {
                Ok(None)
            } else {
                self.order.lock().unwrap().push(self.id);
                Ok(Some(vec![Segment {
                    words: vec![TimedWord {
                        text: self.id.into(),
                        start_ms: 0,
                        end_ms: 400,
                        p: None,
                    }],
                }]))
            };
            self.active.fetch_sub(1, Ordering::SeqCst);
            res
        }
    }

    /// Intent: mode toggling, real controlled Pause retaining original engine
    /// configuration, duplicate requeue rejection, and sequential resume of A
    /// ahead of queued B with verified transcript outputs.
    #[test]
    fn queue_pauses_retains_config_and_resumes_sequentially() {
        let tmp = tempfile::tempdir().unwrap();
        let (job_a, dir_a, _) = create_job_dir(tmp.path(), None).unwrap();
        let (job_b, dir_b, _) = create_job_dir(tmp.path(), None).unwrap();
        write_wav(&dir_a.join("audio.wav"), &vec![0i16; 16_000]).unwrap();
        write_wav(&dir_b.join("audio.wav"), &vec![0i16; 16_000]).unwrap();

        let order = Arc::new(Mutex::new(Vec::new()));
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let pause_flag = Arc::new(AtomicBool::new(true));
        let (entered_tx, entered_rx) = mpsc::channel();
        let pause_gate = Arc::new(PauseGate::new());

        let mk =
            |id: &'static str,
             pause_once: Option<(Arc<AtomicBool>, mpsc::Sender<()>, Arc<PauseGate>)>| {
                let order = order.clone();
                let active = active.clone();
                let max_active = max_active.clone();
                Arc::new(move |_: &Path| {
                    Ok(Box::new(ControlledFakeEngine {
                        id,
                        order: order.clone(),
                        active: active.clone(),
                        max_active: max_active.clone(),
                        pause_once: pause_once.clone(),
                    }) as Box<dyn TranscriptionEngine>)
                }) as EngineFactory
            };

        let queue = TranscriptionQueue::new(QueueMode::Quiet);
        assert_eq!(queue.snapshot().mode, QueueMode::Quiet);
        queue.set_mode(QueueMode::Fast);
        assert_eq!(queue.snapshot().mode, QueueMode::Fast);
        queue.set_mode(QueueMode::Quiet);
        assert_eq!(queue.snapshot().mode, QueueMode::Quiet);

        let (status_tx, status_rx) = mpsc::channel();
        let notify_queue = queue.clone();
        let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            let _ = status_tx.send(notify_queue.snapshot().status);
        });
        queue
            .enqueue(
                tmp.path().to_path_buf(),
                job_a.clone(),
                mk("A", Some((pause_flag, entered_tx, pause_gate.clone()))),
                on_change.clone(),
            )
            .unwrap();
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        queue.pause();
        pause_gate.release();

        wait_for_status(
            &status_rx,
            &queue,
            QueueStatus::Paused,
            Duration::from_secs(2),
        );
        assert_eq!(queue.snapshot().status, QueueStatus::Paused);
        assert_eq!(
            queue.snapshot().paused_job_id.as_deref(),
            Some(job_a.as_str())
        );

        // Reject duplicate enqueue of paused A and keep paused ownership when B arrives.
        assert!(
            queue
                .enqueue(
                    tmp.path().to_path_buf(),
                    job_a.clone(),
                    mk("WRONG", None),
                    on_change.clone()
                )
                .is_err()
        );
        queue
            .enqueue(
                tmp.path().to_path_buf(),
                job_b.clone(),
                mk("B", None),
                on_change.clone(),
            )
            .unwrap();
        assert_eq!(queue.snapshot().status, QueueStatus::Paused);

        // Resume with a different fallback factory; paused A must still run with "A".
        assert!(queue.resume(tmp.path().to_path_buf(), mk("WRONG", None), on_change));
        wait_for_status(
            &status_rx,
            &queue,
            QueueStatus::Idle,
            Duration::from_secs(4),
        );

        assert_eq!(queue.snapshot().status, QueueStatus::Idle);
        assert_eq!(max_active.load(Ordering::SeqCst), 1);
        assert_eq!(*order.lock().unwrap(), vec!["A", "B"]);
        assert_eq!(Review::load(&dir_a).unwrap().words[0].text, "A");
        assert_eq!(Review::load(&dir_b).unwrap().words[0].text, "B");
    }

    #[test]
    fn try_is_idle_reflects_worker_and_lock_state() {
        let queue = TranscriptionQueue::new(QueueMode::Quiet);
        assert!(queue.try_is_idle());

        {
            let mut g = queue.inner.lock().unwrap();
            g.worker_running = true;
            drop(g);
            assert!(!queue.try_is_idle());
        }
        {
            let mut g = queue.inner.lock().unwrap();
            g.worker_running = false;
            g.active_job_id = Some("job-1".into());
            drop(g);
            assert!(!queue.try_is_idle());
        }
        {
            let mut g = queue.inner.lock().unwrap();
            g.active_job_id = None;
            g.status = QueueStatus::Running;
            drop(g);
            assert!(!queue.try_is_idle());
        }
        {
            let mut g = queue.inner.lock().unwrap();
            g.status = QueueStatus::Idle;
            // Contended lock must report not idle rather than blocking.
            assert!(!queue.try_is_idle());
            drop(g);
        }
        assert!(queue.try_is_idle());
    }

    /// Intent: failed transcriptions map to plain-word reasons that reassure the student the sound is safe.
    #[test]
    fn transcription_errors_map_to_plain_reasons_with_sound_safe() {
        let cases = [
            (
                "Set the path to local whisper-cli.exe in Settings",
                "speech engine is missing",
            ),
            (
                "Model Small is not installed.",
                "The Fast speech file is missing",
            ),
            (
                "Model Large v3 Turbo is not installed.",
                "The More accurate speech file is missing",
            ),
            (
                "Model Base is not installed.",
                "Add it under Speech model in Settings",
            ),
            (
                "Not enough free memory for More accurate. Model Small is not installed.",
                "Close other apps and go on, or add Fast",
            ),
            ("failed: out of memory allocating buffer", "out of memory"),
            ("write error: no space left on device", "disk space"),
            ("corrupt audio.wav header", "audio file could not be read"),
            ("unexpected xyz", "Turning this interview into text stopped"),
        ];
        for (raw, expected) in cases {
            let msg = describe_transcription_error(raw);
            assert!(msg.contains(expected), "raw={raw} got={msg}");
            assert!(
                msg.contains("recording is safe"),
                "must say sound is safe: {msg}"
            );
        }
    }

    /// Intent: minutes left are withheld until at least one chunk finishes.
    #[test]
    fn minutes_left_waits_for_first_chunk() {
        assert_eq!(estimate_remaining_minutes(0, 5, 120_000), None);
        assert_eq!(estimate_remaining_minutes(5, 5, 120_000), None);
        assert_eq!(estimate_remaining_minutes(1, 4, 180_000), Some(9));
        assert_eq!(estimate_remaining_minutes(2, 3, 20_000), Some(1));
    }
}
