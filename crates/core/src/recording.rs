//! Crash-safe recording: audio reaches disk about once a second, and a job left
//! in the `recording` state is repaired on the next start.

use crate::plain::Plain;
use std::fs::{self, File};
use std::io::{Cursor, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{ErrorKind, FromSample, SampleFormat, SizedSample};
use serde::{Deserialize, Serialize};

use crate::audio::{AudioWriter, Resampler16k, WAV_SPEC, downmix, samples_to_ms, to_i16};
use crate::error::{Error, IoContext, Result};
use crate::fsutil::{FileLock, read_json, unix_ms, write_json};
use crate::{framed, vault};

pub const AUDIO_FILE: &str = "audio.wav";
pub const SEALED_AUDIO_FILE: &str = "audio.enc";
pub const STATE_FILE: &str = "recording.state.json";
pub const MIC_TEST_VOICE_THRESHOLD: f32 = 0.03;
pub(crate) const RECORDING_LOCK: &str = "recording.lock";
const FLUSH_EVERY: Duration = Duration::from_secs(1);
/// A working microphone delivers sound, silence included, many times a second.
/// The gap allowed is long enough for a Bluetooth headset to switch on.
const STALLED_AFTER: Duration = Duration::from_secs(3);

/// The job's recording: the sealed one once there is one.
pub fn audio_path(job_dir: &Path) -> PathBuf {
    let sealed = job_dir.join(SEALED_AUDIO_FILE);
    if sealed.exists() {
        sealed
    } else {
        job_dir.join(AUDIO_FILE)
    }
}

/// Where a job without a recording yet gets one: sealed when the folder has a key.
pub fn new_audio_path(job_dir: &Path) -> PathBuf {
    job_dir.join(if job_dir.join(vault::JOB_KEY_FILE).exists() {
        SEALED_AUDIO_FILE
    } else {
        AUDIO_FILE
    })
}

#[cfg_attr(
    feature = "typescript",
    derive(ts_rs::TS),
    ts(rename = "InputDeviceInfoDto")
)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InputDeviceInfo {
    pub name: String,
    pub is_default: bool,
}

#[cfg_attr(
    feature = "typescript",
    derive(ts_rs::TS),
    ts(rename = "MicTestResultDto")
)]
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MicTestResult {
    /// Loudest sample since the last reading, in `0.0..=1.0`.
    pub level: f32,
    /// A voice level was reached at some point in this test.
    pub heard: bool,
    /// Why the microphone can no longer be tested.
    pub failure: Option<Plain>,
}

/// True when a microphone peak amplitude counts as a spoken voice during Test.
pub fn mic_test_heard(peak: f32) -> bool {
    peak >= MIC_TEST_VOICE_THRESHOLD
}

/// Builds the continuation name when a microphone stops mid-recording.
pub fn next_part_name(base: &str) -> String {
    let trimmed = base.trim();
    if let Some((prefix, tail)) = trimmed.rsplit_once(", part ")
        && let Ok(n) = tail.trim().parse::<u32>()
        && !prefix.trim().is_empty()
    {
        return format!("{}, part {}", prefix.trim(), n.saturating_add(1));
    }
    if trimmed.is_empty() {
        "Interview, part 2".into()
    } else {
        format!("{trimmed}, part 2")
    }
}

fn device_display_name(device: &cpal::Device) -> String {
    device
        .description()
        .map_or_else(|_| "microphone".into(), |d| d.name().to_string())
}

/// Lists available input devices, marking the Windows default when known.
pub fn list_input_devices() -> Vec<InputDeviceInfo> {
    let host = cpal::default_host();
    let default_name = host.default_input_device().map(|d| device_display_name(&d));
    let Ok(devices) = host.input_devices() else {
        return default_name
            .into_iter()
            .map(|name| InputDeviceInfo {
                name,
                is_default: true,
            })
            .collect();
    };
    let mut out = Vec::new();
    for device in devices {
        let name = device_display_name(&device);
        let is_default = default_name.as_deref() == Some(name.as_str());
        if !out.iter().any(|d: &InputDeviceInfo| d.name == name) {
            out.push(InputDeviceInfo { name, is_default });
        }
    }
    out
}

/// Picks the named microphone when present, otherwise falls back to the system default.
fn select_input_device(host: &cpal::Host, preferred: Option<&str>) -> Option<cpal::Device> {
    if let Some(wanted) = preferred.map(str::trim).filter(|s| !s.is_empty())
        && let Ok(devices) = host.input_devices()
    {
        for device in devices {
            if device_display_name(&device).eq_ignore_ascii_case(wanted) {
                return Some(device);
            }
        }
    }
    host.default_input_device()
}

/// After the Windows audio service restarts, Windows can refuse its "default
/// microphone" handle until the app is closed, while the microphone behind it
/// still opens when asked for itself. The handle stays the first choice because
/// only it follows a change of default microphone during a recording.
fn open_or_direct<D, T>(
    device: D,
    direct: impl FnOnce(&D) -> Option<D>,
    mut open: impl FnMut(&D) -> Result<T>,
) -> Result<(D, T)> {
    match open(&device) {
        Ok(opened) => Ok((device, opened)),
        Err(refused) => direct(&device)
            .and_then(|other| open(&other).ok().map(|opened| (other, opened)))
            .ok_or(refused),
    }
}

/// Windows refuses a microphone turned off in its privacy settings with this
/// HRESULT, which cpal files under `BackendError` and keeps only in the message.
const ACCESS_DENIED: &str = "(os error -2147024891)";

/// Windows lists an installed package under its own name on the Microphone
/// privacy page, with its own switch. Any other build falls under the one switch
/// for desktop apps.
const BLOCKED_PACKAGE: Plain = crate::plain!(
    "The microphone did not start. Windows is blocking it. In Windows Settings, open Privacy & security, then Microphone, let apps use it and turn on Talaris, then try again."
);
const BLOCKED_DESKTOP: Plain = crate::plain!(
    "The microphone did not start. Windows is blocking it. In Windows Settings, open Privacy & security, then Microphone, let desktop apps use it, then try again."
);

#[cfg(windows)]
fn in_package() -> bool {
    use windows_sys::Win32::Foundation::APPMODEL_ERROR_NO_PACKAGE;
    use windows_sys::Win32::Storage::Packaging::Appx::GetCurrentPackageFullName;
    let mut length = 0;
    let result = unsafe { GetCurrentPackageFullName(&mut length, std::ptr::null_mut()) };
    result != APPMODEL_ERROR_NO_PACKAGE
}

#[cfg(not(windows))]
fn in_package() -> bool {
    false
}

const UNSUPPORTED: Plain = crate::plain!(
    "The microphone did not start. Talaris cannot record from this one. Choose another microphone, then try again."
);
const NO_MICROPHONE: Plain = crate::plain!("No microphone was found. Plug one in, then try again.");

/// Puts the audio library's refusal into words. The panel takes the first
/// sentence as the notice's heading (`problemHeading`).
fn start_failure(error: &cpal::Error) -> Error {
    start_failure_for(error, in_package())
}

fn start_failure_for(error: &cpal::Error, packaged: bool) -> Error {
    let denied = error.kind() == ErrorKind::PermissionDenied
        || error.message().is_some_and(|m| m.contains(ACCESS_DENIED));
    Error::Microphone(match error.kind() {
        _ if denied && packaged => BLOCKED_PACKAGE,
        _ if denied => BLOCKED_DESKTOP,
        ErrorKind::DeviceBusy => {
            crate::plain!(
                "The microphone did not start. Another app is using it. Close that app, then try again."
            )
        }
        ErrorKind::DeviceNotAvailable => {
            crate::plain!(
                "The microphone did not start. It is not connected or is turned off. Plug it in or choose another microphone, then try again."
            )
        }
        ErrorKind::HostUnavailable => {
            crate::plain!(
                "The microphone did not start. Windows sound is not running. Restart this PC, then try again."
            )
        }
        ErrorKind::UnsupportedConfig => UNSUPPORTED,
        _ => {
            crate::plain!(
                "The microphone did not start. Unplug it and plug it back in, or choose another microphone. If it still fails, restart this PC."
            )
        }
    })
}

/// A microphone that is delivering sound.
struct OpenMic {
    stream: cpal::Stream,
    peak_bits: Arc<AtomicU32>,
    stream_error: Arc<Mutex<Option<cpal::Error>>>,
    heartbeat: Arc<Heartbeat>,
    input_rate: u32,
    input_channels: u16,
}

/// Starts the named (or default) microphone and returns its name with it.
fn open_microphone(
    preferred: Option<&str>,
    send: Option<mpsc::Sender<Vec<f32>>>,
) -> Result<(String, OpenMic)> {
    let host = cpal::default_host();
    let device = select_input_device(&host, preferred).ok_or(Error::Microphone(NO_MICROPHONE))?;
    let (device, mic) = open_or_direct(
        device,
        |refused| host.device_by_id(&refused.id().ok()?),
        |device| start_stream(device, send.clone()),
    )?;
    Ok((device_display_name(&device), mic))
}

/// `send` is where a recording takes the sound. Without it no sound is queued,
/// and the level is the loudest since it was last taken.
fn start_stream(device: &cpal::Device, send: Option<mpsc::Sender<Vec<f32>>>) -> Result<OpenMic> {
    let supported = device
        .default_input_config()
        .map_err(|e| start_failure(&e))?;
    let format = supported.sample_format();
    let config: cpal::StreamConfig = supported.into();
    let (input_rate, input_channels) = (config.sample_rate, config.channels);
    let peak_bits = Arc::new(AtomicU32::new(0.0f32.to_bits()));
    let stream_error = Arc::new(Mutex::new(None));
    let build = match format {
        SampleFormat::F32 => input_stream::<f32>,
        SampleFormat::I16 => input_stream::<i16>,
        SampleFormat::I32 => input_stream::<i32>,
        SampleFormat::U16 => input_stream::<u16>,
        _ => return Err(Error::Microphone(UNSUPPORTED)),
    };
    let heartbeat = Heartbeat::new();
    let stream = build(
        device,
        config,
        send,
        peak_bits.clone(),
        stream_error.clone(),
        heartbeat.clone(),
    )?;
    stream.play().map_err(|e| start_failure(&e))?;
    Ok(OpenMic {
        stream,
        peak_bits,
        stream_error,
        heartbeat,
        input_rate,
        input_channels,
    })
}

const TEST_STALLED: Plain = crate::plain!(
    "The microphone stopped. Check the cable or choose another microphone, then test again."
);

/// An open microphone being tried out. Nothing is kept; dropping it closes the
/// microphone.
pub struct MicTest {
    _stream: cpal::Stream,
    meter: TestMeter,
    stream_error: Arc<Mutex<Option<cpal::Error>>>,
    heartbeat: Arc<Heartbeat>,
}

impl MicTest {
    /// Opens the named (or default) microphone.
    pub fn open(preferred: Option<&str>) -> Result<Self> {
        let (_, mic) = open_microphone(preferred, None)?;
        Ok(Self {
            _stream: mic.stream,
            meter: TestMeter {
                peak_bits: mic.peak_bits,
                heard: false,
            },
            stream_error: mic.stream_error,
            heartbeat: mic.heartbeat,
        })
    }

    pub fn read(&mut self) -> MicTestResult {
        // WHY: WASAPI starts on its own thread, so a refused start arrives here.
        let refused = self
            .stream_error
            .lock()
            .ok()
            .and_then(|slot| slot.as_ref().map(|e| Plain::from(start_failure(e))));
        self.meter.read(refused, self.heartbeat.silent_for())
    }
}

struct TestMeter {
    peak_bits: Arc<AtomicU32>,
    heard: bool,
}

impl TestMeter {
    fn read(&mut self, refused: Option<Plain>, silent_for: Duration) -> MicTestResult {
        let level = f32::from_bits(self.peak_bits.swap(0, Ordering::Relaxed));
        self.heard |= mic_test_heard(level);
        let stalled = || (silent_for > STALLED_AFTER).then_some(TEST_STALLED);
        MicTestResult {
            level,
            heard: self.heard,
            failure: refused.or_else(stalled),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordingStatus {
    Recording,
    Finished,
    Recovered,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordingState {
    pub status: RecordingStatus,
    pub started_unix_ms: u64,
    /// Zero until the recording is finished or recovered.
    pub duration_ms: u64,
}

/// Why a running recording is no longer keeping sound.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordingProblem {
    MicrophoneLost,
    NotSaved,
}

impl std::fmt::Display for RecordingProblem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::MicrophoneLost => "the microphone stopped",
            Self::NotSaved => "the audio could not be saved",
        })
    }
}

/// A disk error comes first: it ends the writer, and the microphone may be fine.
fn diagnose(
    write_failed: bool,
    stream_ended: bool,
    silent_for: Duration,
) -> Option<RecordingProblem> {
    if write_failed {
        Some(RecordingProblem::NotSaved)
    } else if stream_ended || silent_for > STALLED_AFTER {
        Some(RecordingProblem::MicrophoneLost)
    } else {
        None
    }
}

/// When the microphone last delivered sound. Windows can stop delivering it
/// without reporting an error.
struct Heartbeat {
    since: Instant,
    last_ms: AtomicU64,
}

impl Heartbeat {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            since: Instant::now(),
            last_ms: AtomicU64::new(0),
        })
    }

    fn beat(&self) {
        let now = self.since.elapsed().as_millis() as u64;
        self.last_ms.store(now, Ordering::Relaxed);
    }

    fn silent_for(&self) -> Duration {
        let last = Duration::from_millis(self.last_ms.load(Ordering::Relaxed));
        self.since.elapsed().saturating_sub(last)
    }
}

/// One recording being written. Feed it mono audio at the rate given to `create`.
pub struct RecordingSession {
    dir: PathBuf,
    writer: AudioWriter,
    resampler: Resampler16k,
    scratch: Vec<f32>,
    samples: Arc<AtomicU64>,
    state: RecordingState,
    last_flush: Instant,
    _lock: FileLock,
}

impl RecordingSession {
    /// Refuses a folder that already holds audio, so no interview is overwritten.
    pub fn create(dir: &Path, input_rate: u32) -> Result<Self> {
        fs::create_dir_all(dir).at(dir)?;
        let resampler = Resampler16k::new(input_rate)?;
        vault::protect_job(dir)?;
        let lock = FileLock::try_acquire(&dir.join(RECORDING_LOCK))?
            .ok_or_else(|| Error::Invalid("this folder is already being recorded".into()))?;
        if audio_path(dir).exists() {
            return Err(Error::Invalid(format!(
                "{} already holds audio",
                dir.display()
            )));
        }
        let path = new_audio_path(dir);
        let file = File::create_new(&path).at(&path)?;
        let state = RecordingState {
            status: RecordingStatus::Recording,
            started_unix_ms: unix_ms(),
            duration_ms: 0,
        };
        write_json(&dir.join(STATE_FILE), &state)?;
        let writer = AudioWriter::create(file, &path, true)?;
        Ok(Self {
            dir: dir.to_path_buf(),
            writer,
            resampler,
            scratch: Vec::new(),
            samples: Arc::new(AtomicU64::new(0)),
            state,
            last_flush: Instant::now(),
            _lock: lock,
        })
    }

    pub fn duration_ms(&self) -> u64 {
        samples_to_ms(self.samples.load(Ordering::Relaxed))
    }

    pub fn feed(&mut self, mono: &[f32]) -> Result<()> {
        self.scratch.clear();
        self.resampler.push(mono, &mut self.scratch)?;
        self.write_scratch()?;
        if self.last_flush.elapsed() >= FLUSH_EVERY {
            self.flush()?;
        }
        Ok(())
    }

    fn write_scratch(&mut self) -> Result<()> {
        let samples: Vec<i16> = self.scratch.iter().map(|&s| to_i16(s)).collect();
        self.writer.push(&samples)?;
        self.samples
            .fetch_add(self.scratch.len() as u64, Ordering::Relaxed);
        Ok(())
    }

    fn flush(&mut self) -> Result<()> {
        self.writer.flush()?;
        self.last_flush = Instant::now();
        Ok(())
    }

    pub fn finish(mut self) -> Result<RecordingState> {
        self.scratch.clear();
        self.resampler.finish(&mut self.scratch)?;
        self.write_scratch()?;
        self.writer.finish()?;
        self.state.status = RecordingStatus::Finished;
        self.state.duration_ms = samples_to_ms(self.samples.load(Ordering::Relaxed));
        write_json(&self.dir.join(STATE_FILE), &self.state)?;
        Ok(self.state)
    }
}

/// Records the default microphone into a job folder.
pub struct MicRecorder {
    stream: cpal::Stream,
    writer: JoinHandle<Result<RecordingState>>,
    samples: Arc<AtomicU64>,
    peak_bits: Arc<AtomicU32>,
    stream_error: Arc<Mutex<Option<cpal::Error>>>,
    heartbeat: Arc<Heartbeat>,
    write_failed: Arc<AtomicBool>,
    pub device_name: String,
    pub input_rate: u32,
    pub input_channels: u16,
}

impl MicRecorder {
    pub fn start(dir: &Path) -> Result<Self> {
        Self::start_with_device(dir, None)
    }

    pub fn start_with_device(dir: &Path, preferred_device: Option<&str>) -> Result<Self> {
        // WHY: The session is created only once the stream is running, so a refused microphone
        // leaves no empty recording behind. Audio heard before the writer starts waits in the
        // channel.
        let (send, receive) = mpsc::channel::<Vec<f32>>();
        let (device_name, mic) = open_microphone(preferred_device, Some(send))?;
        let OpenMic {
            stream,
            peak_bits,
            stream_error,
            heartbeat,
            input_rate,
            input_channels,
        } = mic;
        let mut session = RecordingSession::create(dir, input_rate)?;
        let samples = session.samples.clone();
        let write_failed = Arc::new(AtomicBool::new(false));
        let failed = write_failed.clone();
        let writer = std::thread::spawn(move || {
            let mut mono = Vec::new();
            let write = || {
                for block in receive {
                    mono.clear();
                    downmix(&block, usize::from(input_channels), &mut mono);
                    session.feed(&mono)?;
                }
                session.finish()
            };
            write().inspect_err(|_| failed.store(true, Ordering::Relaxed))
        });
        Ok(Self {
            stream,
            writer,
            samples,
            peak_bits,
            stream_error,
            heartbeat,
            write_failed,
            device_name,
            input_rate,
            input_channels,
        })
    }

    /// Length recorded so far; the offset to give a new mark.
    pub fn duration_ms(&self) -> u64 {
        samples_to_ms(self.samples.load(Ordering::Relaxed))
    }

    /// Most recent microphone block peak amplitude in `0.0..=1.0`.
    pub fn input_level(&self) -> f32 {
        if self.problem().is_some() {
            return 0.0;
        }
        f32::from_bits(self.peak_bits.load(Ordering::Relaxed)).clamp(0.0, 1.0)
    }

    /// What the user should hear about now, while there is still an interview to save.
    pub fn problem(&self) -> Option<RecordingProblem> {
        let stream_ended =
            self.writer.is_finished() || self.stream_error.lock().is_ok_and(|e| e.is_some());
        diagnose(
            self.write_failed.load(Ordering::Relaxed),
            stream_ended,
            self.heartbeat.silent_for(),
        )
    }

    /// An error when the microphone failed, even though the audio that did
    /// arrive is saved, so a cut-off interview is never reported as complete.
    pub fn stop(self) -> Result<RecordingState> {
        // WHY: Read while the stream still runs: once dropped it is silent by design.
        let stalled = self.heartbeat.silent_for() > STALLED_AFTER;
        drop(self.stream);
        let state = self
            .writer
            .join()
            .map_err(|_| Error::Audio("the recording writer crashed".into()))??;
        let fault = self
            .stream_error
            .lock()
            .ok()
            .and_then(|e| e.as_ref().map(ToString::to_string));
        let fault = fault.or_else(|| stalled.then(|| "the microphone stopped".into()));
        stopped(state, fault)
    }
}

fn stopped(state: RecordingState, fault: Option<String>) -> Result<RecordingState> {
    match fault {
        Some(fault) => Err(Error::Device(format!(
            "{fault}; the {} ms recorded are saved",
            state.duration_ms
        ))),
        None => Ok(state),
    }
}

fn input_stream<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    send: Option<mpsc::Sender<Vec<f32>>>,
    peak_bits: Arc<AtomicU32>,
    stream_error: Arc<Mutex<Option<cpal::Error>>>,
    heartbeat: Arc<Heartbeat>,
) -> Result<cpal::Stream>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    device
        .build_input_stream(
            config,
            move |data: &[T], _: &_| {
                heartbeat.beat();
                let samples = data.iter().map(|&s| s.to_sample::<f32>());
                take_block(samples, send.as_ref(), &peak_bits);
            },
            move |e| {
                // WHY: These leave the stream recording.
                if matches!(
                    e.kind(),
                    ErrorKind::Xrun | ErrorKind::RealtimeDenied | ErrorKind::DeviceChanged
                ) {
                    return;
                }
                if let Ok(mut slot) = stream_error.lock() {
                    *slot = Some(e);
                }
            },
            None,
        )
        .map_err(|e| start_failure(&e))
}

/// A recording keeps the block and shows its peak. A test keeps nothing but the
/// loudest sample until it is read.
fn take_block(
    samples: impl Iterator<Item = f32>,
    send: Option<&mpsc::Sender<Vec<f32>>>,
    peak_bits: &AtomicU32,
) {
    let mut peak = 0.0f32;
    let samples = samples.inspect(|v| peak = peak.max(v.abs()));
    match send {
        Some(send) => {
            let block: Vec<f32> = samples.collect();
            peak_bits.store(peak.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
            // reason: The writer is gone only after a save failed, which `problem` reports.
            let _ = send.send(block);
        }
        None => {
            samples.for_each(drop);
            // WHY: Bits of floats from 0 up order as the numbers do.
            peak_bits.fetch_max(peak.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
        }
    }
}

#[derive(Debug)]
pub struct Recovered {
    pub dir: PathBuf,
    /// The recovered length, or why this job's recording could not be repaired.
    pub duration_ms: Result<u64>,
}

/// Repairs every job under `jobs_root` whose recording never finished. Jobs still
/// being recorded are skipped. Unfinished transcriptions are not touched here.
pub fn recover_unfinished(jobs_root: &Path) -> Result<Vec<Recovered>> {
    let mut recovered = Vec::new();
    if !jobs_root.exists() {
        return Ok(recovered);
    }
    for entry in fs::read_dir(jobs_root).at(jobs_root)? {
        let dir = entry.at(jobs_root)?.path();
        if let Some(duration_ms) = recover_job(&dir).transpose() {
            recovered.push(Recovered { dir, duration_ms });
        }
    }
    Ok(recovered)
}

/// `None` when the job needs no recovery.
pub fn recover_job(dir: &Path) -> Result<Option<u64>> {
    let state_path = dir.join(STATE_FILE);
    if !state_path.exists() {
        return Ok(None);
    }
    vault::check_writable(dir)?;
    let Some(_lock) = FileLock::try_acquire(&dir.join(RECORDING_LOCK))? else {
        return Ok(None);
    };
    let mut state: RecordingState = read_json(&state_path)?;
    if state.status != RecordingStatus::Recording {
        return Ok(None);
    }
    let audio = audio_path(dir);
    let samples = if audio.ends_with(SEALED_AUDIO_FILE) {
        framed::recover(&audio)?
    } else {
        repair_wav_header(&audio)?
    };
    state.status = RecordingStatus::Recovered;
    state.duration_ms = samples_to_ms(samples);
    write_json(&state_path, &state)?;
    Ok(Some(state.duration_ms))
}

/// Makes the header match the audio actually on disk and returns the sample
/// count. A file that does not start as Talaris writes it is left untouched.
fn repair_wav_header(path: &Path) -> Result<u64> {
    let mut blank = Cursor::new(Vec::new());
    hound::WavWriter::new(&mut blank, WAV_SPEC)
        .and_then(hound::WavWriter::finalize)
        .at(path)?;
    let blank = blank.into_inner();
    let data_start = blank.len() as u64;

    let mut file = File::options().read(true).write(true).open(path).at(path)?;
    let len = file.metadata().at(path)?.len();
    if len == 0 {
        // WHY: The process died before the header was written, so no audio exists.
        drop(file);
        crate::audio::write_wav(path, &[])?;
        return Ok(0);
    }
    let mut header = Vec::new();
    Read::by_ref(&mut file)
        .take(data_start)
        .read_to_end(&mut header)
        .at(path)?;
    // WHY: Everything but the two lengths, the RIFF size and the data size.
    let fixed = |bytes: &[u8]| [&bytes[..4], &bytes[8..bytes.len() - 4]].concat();
    if header.len() < blank.len() || fixed(&header) != fixed(&blank) {
        return Err(Error::Audio(format!(
            "{}: the header is damaged; the file is left as it is",
            path.display()
        )));
    }
    let data_len = (len - data_start) / 2 * 2;
    file.set_len(data_start + data_len).at(path)?;
    file.seek(SeekFrom::Start(4)).at(path)?;
    file.write_all(&((data_start + data_len - 8) as u32).to_le_bytes())
        .at(path)?;
    file.seek(SeekFrom::Start(data_start - 4)).at(path)?;
    file.write_all(&(data_len as u32).to_le_bytes()).at(path)?;
    file.sync_all().at(path)?;
    Ok(data_len / 2)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stream_fault_is_reported_with_what_was_saved() {
        let state = RecordingState {
            status: RecordingStatus::Finished,
            started_unix_ms: 0,
            duration_ms: 4_200,
        };
        assert_eq!(stopped(state.clone(), None).unwrap().duration_ms, 4_200);
        let error = stopped(state, Some("device unplugged".into())).unwrap_err();
        assert_eq!(
            error.to_string(),
            "microphone or speaker: device unplugged; the 4200 ms recorded are saved"
        );
    }

    /// Intent: a lost microphone is reported while recording, with or without an
    /// error from Windows, and is not mistaken for a disk that cannot be written.
    #[test]
    fn a_lost_microphone_is_told_apart_from_a_failed_save() {
        let now = Duration::from_millis(20);
        let silent = STALLED_AFTER + Duration::from_millis(1);
        assert_eq!(diagnose(false, false, now), None);
        assert_eq!(diagnose(false, false, STALLED_AFTER), None);
        for (ended, gap) in [(true, now), (false, silent)] {
            assert_eq!(
                diagnose(false, ended, gap),
                Some(RecordingProblem::MicrophoneLost)
            );
        }
        assert_eq!(
            diagnose(true, true, silent),
            Some(RecordingProblem::NotSaved)
        );
    }

    #[test]
    fn a_block_of_sound_ends_the_silence() {
        let heartbeat = Heartbeat {
            since: Instant::now() - Duration::from_secs(10),
            last_ms: AtomicU64::new(0),
        };
        assert!(heartbeat.silent_for() > STALLED_AFTER);
        heartbeat.beat();
        assert!(heartbeat.silent_for() < STALLED_AFTER);
    }

    /// Intent: Record works at once when Windows refuses its default handle, and
    /// a microphone that cannot be opened either way reports the first refusal.
    #[test]
    fn a_refused_default_handle_falls_back_to_the_microphone_itself() {
        let open = |usable: &'static str| {
            move |device: &&'static str| {
                if *device == usable {
                    Ok(*device)
                } else {
                    Err(Error::Device(format!("{device} refused")))
                }
            }
        };
        let (device, _) = open_or_direct("default", |_| Some("mic"), open("mic")).unwrap();
        assert_eq!(device, "mic");
        let (device, _) = open_or_direct(
            "default",
            |_| panic!("a working handle is kept"),
            open("default"),
        )
        .unwrap();
        assert_eq!(device, "default");
        for direct in [Some("mic"), None] {
            let error = open_or_direct("default", |_| direct, open("neither")).unwrap_err();
            assert_eq!(error.to_string(), "microphone or speaker: default refused");
        }
    }

    /// Intent: a microphone that cannot start says what happened and what to
    /// do, never the text Windows or the audio library answered with.
    #[test]
    fn a_microphone_that_cannot_start_is_explained_in_plain_words() {
        let said = |kind, code: u32| {
            let windows = std::io::Error::from_raw_os_error(code as i32);
            let message = format!("Failed to get audio client: {windows}");
            start_failure(&cpal::Error::with_message(kind, message)).to_string()
        };
        for (kind, code, expected) in [
            (
                ErrorKind::BackendError,
                0x8007_0005,
                "Windows is blocking it.",
            ),
            (ErrorKind::PermissionDenied, 0, "Windows is blocking it."),
            (
                ErrorKind::DeviceBusy,
                0x8889_000A,
                "Another app is using it.",
            ),
            (ErrorKind::DeviceNotAvailable, 0x8889_0004, "not connected"),
            (
                ErrorKind::HostUnavailable,
                0x8889_0010,
                "Windows sound is not running.",
            ),
            (
                ErrorKind::UnsupportedConfig,
                0x8889_0008,
                "cannot record from this one",
            ),
            (
                ErrorKind::BackendError,
                0x8001_0106,
                "If it still fails, restart this PC.",
            ),
        ] {
            let message = said(kind, code);
            assert!(
                message.starts_with("The microphone did not start. "),
                "{message}"
            );
            assert!(message.contains(expected), "{message}");
            assert!(!message.contains("os error"), "{message}");
            assert!(!message.contains("audio client"), "{message}");
        }
    }

    /// Intent: a blocked microphone names the switch that this kind of install
    /// has on the Windows privacy page.
    #[test]
    fn a_blocked_microphone_names_the_switch_this_install_has() {
        let denied = cpal::Error::new(ErrorKind::PermissionDenied);
        let package = start_failure_for(&denied, true).to_string();
        assert!(package.contains("turn on Talaris"), "{package}");
        assert!(!package.contains("desktop apps"), "{package}");
        let desktop = start_failure_for(&denied, false).to_string();
        assert!(desktop.contains("let desktop apps use it"), "{desktop}");
        assert_eq!(start_failure(&denied).to_string(), desktop);
    }

    /// Intent: a test reads the loudest moment since it was last read, keeps
    /// "heard" through silence, and fails only for a microphone that stopped.
    #[test]
    fn a_test_reading_is_the_loudest_since_the_last_one() {
        let peak_bits = Arc::new(AtomicU32::new(0));
        let mut meter = TestMeter {
            peak_bits: peak_bits.clone(),
            heard: false,
        };
        for v in [0.2, 0.5, 0.01] {
            take_block([0.0, -v].into_iter(), None, &peak_bits);
        }
        let first = meter.read(None, Duration::ZERO);
        assert_eq!((first.level, first.heard, first.failure), (0.5, true, None));
        let quiet = meter.read(None, STALLED_AFTER);
        assert_eq!((quiet.level, quiet.heard, quiet.failure), (0.0, true, None));
        let lost = meter.read(None, STALLED_AFTER + Duration::from_millis(1));
        assert_eq!(lost.failure, Some(TEST_STALLED));
        let refused = meter.read(Some(crate::plain!("Refused.")), Duration::ZERO);
        assert_eq!(refused.failure, Some(crate::plain!("Refused.")));
    }

    /// Intent: the 4-second microphone test distinguishes silence from a spoken level.
    #[test]
    fn mic_test_heard_rejects_silence_and_accepts_voice_level() {
        assert!(!mic_test_heard(0.0));
        assert!(!mic_test_heard(0.01));
        assert!(!mic_test_heard(MIC_TEST_VOICE_THRESHOLD - 0.001));
        assert!(mic_test_heard(MIC_TEST_VOICE_THRESHOLD));
        assert!(mic_test_heard(0.45));
    }

    /// Intent: a microphone stopping mid-recording names the continuation as part 2, 3, etc.
    #[test]
    fn next_part_name_appends_and_increments_part_number() {
        assert_eq!(next_part_name("Interview 02"), "Interview 02, part 2");
        assert_eq!(
            next_part_name("Interview 02, part 2"),
            "Interview 02, part 3"
        );
        assert_eq!(next_part_name("   "), "Interview, part 2");
    }
}
