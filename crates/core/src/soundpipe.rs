//! Hands a sealed recording to a program that only takes a path, without a plain
//! copy on disk: the path names a pipe and the sound is opened into it from
//! memory. However Talaris ends, nothing of it is left behind.

use std::fs::File;
use std::io::{self, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use windows_sys::Win32::Foundation::{ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_OUTBOUND,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE,
    PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
};

use crate::audio::{copy_samples, wav_header, wav_len};
use crate::error::{IoContext, Result};
use crate::fsutil::hex;
use crate::scratch::with_owner_only;

/// One sealed recording readable as a WAV file at [`SoundPipe::path`], by its
/// owner on this computer, until dropped. Drop it only after the program that
/// reads it has ended, or the drop waits for that program to read.
pub(crate) struct SoundPipe {
    path: PathBuf,
    done: Arc<AtomicBool>,
    servers: Vec<JoinHandle<()>>,
}

fn instance(path: &Path, first: bool) -> io::Result<OwnedHandle> {
    let name: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let first = if first {
        FILE_FLAG_FIRST_PIPE_INSTANCE
    } else {
        0
    };
    with_owner_only(|attributes| {
        // SAFETY: the name is terminated and `attributes` outlives the call.
        let handle = unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                PIPE_ACCESS_OUTBOUND | first,
                PIPE_TYPE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                64 * 1024,
                0,
                0,
                attributes,
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: just created and owned by no one else.
        Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
    })?
}

/// Answers one reader after another on `waiting` until `done`.
fn serve(mut waiting: OwnedHandle, path: &Path, done: &AtomicBool, header: &[u8], audio: &Path) {
    loop {
        // SAFETY: the handle is open and no overlapped I/O is asked for.
        let connected = unsafe { ConnectNamedPipe(waiting.as_raw_handle(), std::ptr::null_mut()) }
            != 0
            || io::Error::last_os_error().raw_os_error() == Some(ERROR_PIPE_CONNECTED as i32);
        if done.load(Ordering::SeqCst) {
            return;
        }
        let Ok(next) = instance(path, false) else {
            return;
        };
        let mut pipe = File::from(std::mem::replace(&mut waiting, next));
        if connected {
            // A reader may only look that the path opens and leave, so a failed
            // write ends this connection alone. One that gets too few samples
            // for its header fails by itself.
            let _ = pipe.write_all(header).at(audio).and_then(|()| {
                copy_samples(audio, &mut |samples| {
                    let bytes: Vec<u8> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();
                    pipe.write_all(&bytes).at(audio)
                })
            });
        }
    }
}

impl SoundPipe {
    /// Fails, before any program is started, when the recording cannot be opened.
    pub(crate) fn open(audio: &Path) -> Result<Self> {
        let header = wav_header(wav_len(audio)?)?;
        let path = PathBuf::from(format!(
            r"\\.\pipe\talaris-sound-{}",
            hex(&crate::vault::random::<16>()?)
        ));
        let mut pipe = Self {
            path,
            done: Arc::default(),
            servers: Vec::new(),
        };
        // Two, so that a path opened again straight after a first look finds an
        // instance listening while the first is still being dealt with.
        for first in [true, false] {
            let waiting = instance(&pipe.path, first).at(&pipe.path)?;
            let (path, done) = (pipe.path.clone(), pipe.done.clone());
            let (header, audio) = (header.clone(), audio.to_path_buf());
            pipe.servers.push(thread::spawn(move || {
                serve(waiting, &path, &done, &header, &audio)
            }));
        }
        Ok(pipe)
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for SoundPipe {
    fn drop(&mut self) {
        self.done.store(true, Ordering::SeqCst);
        // Opening the path wakes a server that waits for a reader. Waiting for
        // both frees the recording's file before the caller goes on.
        while !self.servers.iter().all(JoinHandle::is_finished) {
            let _ = File::open(&self.path);
            thread::sleep(Duration::from_millis(1));
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io::Read;

    use super::*;
    use crate::audio::{export_wav, import_audio, write_wav};
    use crate::recording::new_audio_path;
    use crate::vault;

    /// Intent: the speaker program, which looks that a path opens and then reads
    /// it, gets the whole sealed recording as the WAV a person would export, and
    /// no plain copy of it is made beside the recording.
    #[test]
    fn a_sealed_recording_is_read_from_memory_as_a_wav_file() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        assert_eq!(vault::open(&root).unwrap(), vault::Status::Ready);
        let job = root.join("jobs").join("one");
        fs::create_dir_all(&job).unwrap();
        // Over a minute, so it is served in more than one block.
        let sound: Vec<i16> = (0..16_000 * 61).map(|i| (i % 30_011) as i16).collect();
        let source = tmp.path().join("in.wav");
        write_wav(&source, &sound).unwrap();
        let sealed = new_audio_path(&job);
        import_audio(&source, &sealed).unwrap();
        let exported = tmp.path().join("out.wav");
        export_wav(&sealed, &exported).unwrap();
        let listed = || {
            let mut names: Vec<_> = fs::read_dir(&job)
                .unwrap()
                .map(|e| e.unwrap().file_name())
                .collect();
            names.sort();
            names
        };
        let before = listed();

        let pipe = SoundPipe::open(&sealed).unwrap();
        drop(File::open(pipe.path()).unwrap());
        let mut read = Vec::new();
        File::open(pipe.path())
            .unwrap()
            .read_to_end(&mut read)
            .unwrap();

        assert!(read == fs::read(&exported).unwrap());
        assert_eq!(listed(), before);
        let path = pipe.path().to_path_buf();
        drop(pipe);
        assert!(File::open(path).is_err());
    }
}
