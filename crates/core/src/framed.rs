//! Sealed audio: a 64-byte header, then one authenticated frame per second of
//! 16 kHz mono 16-bit sound. Every full frame has the same size, so any second
//! is reached directly, and a recording cut off by a power loss loses only the
//! frame being written.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use zeroize::{Zeroize, Zeroizing};

use crate::audio::SAMPLE_RATE;
use crate::error::{Error, IoContext, Result};
use crate::vault::{Key, cipher, derive, random};

pub(crate) const MAGIC: &[u8; 8] = b"TALAAUD\x01";
const HEADER_LEN: usize = 64;
const FRAME_SAMPLES: usize = SAMPLE_RATE as usize;
const PREFIX_LEN: usize = 4;
const TAG_LEN: usize = 16;
pub(crate) const FRAME_LEN: u64 = (PREFIX_LEN + FRAME_SAMPLES * 2 + TAG_LEN) as u64;
const AUDIO_INFO: &[u8] = b"talaris:v1:audio";

type Header = [u8; HEADER_LEN];

fn header(salt: &[u8; 32]) -> Header {
    let mut bytes = [0u8; HEADER_LEN];
    bytes[..8].copy_from_slice(MAGIC);
    bytes[8..12].copy_from_slice(&SAMPLE_RATE.to_le_bytes());
    bytes[12..14].copy_from_slice(&1u16.to_le_bytes());
    bytes[14..16].copy_from_slice(&16u16.to_le_bytes());
    bytes[16..20].copy_from_slice(&(FRAME_SAMPLES as u32).to_le_bytes());
    bytes[20..52].copy_from_slice(salt);
    bytes
}

fn nonce(index: u64) -> [u8; 12] {
    let mut bytes = [0u8; 12];
    bytes[4..].copy_from_slice(&index.to_be_bytes());
    bytes
}

/// Binds a frame to its file and place, so none can be moved or swapped.
fn aad(header: &Header, index: u64, plain_len: u32) -> Vec<u8> {
    [
        header.as_slice(),
        &index.to_be_bytes(),
        &plain_len.to_le_bytes(),
    ]
    .concat()
}

pub(crate) struct FrameWriter {
    file: File,
    cipher: Aes256Gcm,
    header: Header,
    index: u64,
    pending: Zeroizing<Vec<u8>>,
    /// A live recording syncs each frame; a bulk copy syncs once, at the end.
    sync_each: bool,
}

impl FrameWriter {
    /// Writes the header of a new sealed file into the empty `file`.
    pub(crate) fn new(mut file: File, dek: &Key, sync_each: bool, path: &Path) -> Result<Self> {
        let salt = random::<32>()?;
        let header = header(&salt);
        file.write_all(&header).at(path)?;
        file.sync_all().at(path)?;
        Ok(Self {
            file,
            cipher: cipher(&derive(dek.as_ref(), &salt, AUDIO_INFO)?),
            header,
            index: 0,
            // Never grows, so no copy of the sound is left in freed memory.
            pending: Zeroizing::new(Vec::with_capacity(FRAME_SAMPLES * 2)),
            sync_each,
        })
    }

    pub(crate) fn push(&mut self, samples: &[i16], path: &Path) -> Result<()> {
        for sample in samples {
            self.pending.extend_from_slice(&sample.to_le_bytes());
            if self.pending.len() == FRAME_SAMPLES * 2 {
                self.write_frame(path)?;
            }
        }
        Ok(())
    }

    fn write_frame(&mut self, path: &Path) -> Result<()> {
        let len = self.pending.len() as u32;
        let sealed = self
            .cipher
            .encrypt(
                &Nonce::from(nonce(self.index)),
                Payload {
                    msg: &self.pending,
                    aad: &aad(&self.header, self.index, len),
                },
            )
            .map_err(|_| Error::Audio("cannot encrypt the recording".into()))?;
        // One write, so an interrupted frame is a short tail.
        let frame = [len.to_le_bytes().as_slice(), &sealed].concat();
        self.file.write_all(&frame).at(path)?;
        if self.sync_each {
            self.file.sync_data().at(path)?;
        }
        self.pending.zeroize();
        self.index += 1;
        Ok(())
    }

    /// Writes the last, shorter second.
    pub(crate) fn finish(&mut self, path: &Path) -> Result<()> {
        if !self.pending.is_empty() {
            self.write_frame(path)?;
        }
        self.file.sync_all().at(path)
    }
}

pub(crate) struct FrameReader {
    file: File,
    cipher: Aes256Gcm,
    header: Header,
    samples: u64,
}

/// Samples in the frame that would fill `bytes`, if a whole frame could.
fn tail_samples(bytes: u64) -> Option<u64> {
    let around = (PREFIX_LEN + TAG_LEN) as u64;
    (bytes > around && bytes < FRAME_LEN && (bytes - around).is_multiple_of(2))
        .then(|| (bytes - around) / 2)
}

fn damaged(path: &Path) -> Error {
    Error::Audio(format!("{}: the recording is damaged", path.display()))
}

impl FrameReader {
    /// Reads the header of `path`. Its key comes from the job folder around it.
    fn header_of(mut file: File, path: &Path) -> Result<Self> {
        let mut bytes = [0u8; HEADER_LEN];
        file.read_exact(&mut bytes).map_err(|_| damaged(path))?;
        let mut salt = [0u8; 32];
        salt.copy_from_slice(&bytes[20..52]);
        if bytes != header(&salt) {
            return Err(damaged(path));
        }
        let dek = path
            .parent()
            .map(crate::vault::job_key)
            .transpose()?
            .flatten()
            .ok_or(Error::Locked)?;
        Ok(Self {
            file,
            cipher: cipher(&derive(dek.as_ref(), &salt, AUDIO_INFO)?),
            header: bytes,
            samples: 0,
        })
    }

    pub(crate) fn open(path: &Path) -> Result<Self> {
        let file = File::open(path).at(path)?;
        let body = file
            .metadata()
            .at(path)?
            .len()
            .saturating_sub(HEADER_LEN as u64);
        let mut reader = Self::header_of(file, path)?;
        let rest = body % FRAME_LEN;
        let last = if rest == 0 {
            0
        } else {
            tail_samples(rest).ok_or_else(|| damaged(path))?
        };
        reader.samples = body / FRAME_LEN * FRAME_SAMPLES as u64 + last;
        Ok(reader)
    }

    pub(crate) fn samples(&self) -> u64 {
        self.samples
    }

    /// The sound of frame `index`, which holds `len` samples.
    fn frame(&mut self, index: u64, len: u64, path: &Path) -> Result<Zeroizing<Vec<u8>>> {
        self.file
            .seek(SeekFrom::Start(HEADER_LEN as u64 + index * FRAME_LEN))
            .at(path)?;
        let plain_len = (len * 2) as u32;
        let mut bytes = vec![0u8; PREFIX_LEN + plain_len as usize + TAG_LEN];
        self.file
            .read_exact(&mut bytes)
            .map_err(|_| damaged(path))?;
        if bytes[..PREFIX_LEN] != plain_len.to_le_bytes() {
            return Err(damaged(path));
        }
        self.cipher
            .decrypt(
                &Nonce::from(nonce(index)),
                Payload {
                    msg: &bytes[PREFIX_LEN..],
                    aad: &aad(&self.header, index, plain_len),
                },
            )
            .map(Zeroizing::new)
            .map_err(|_| damaged(path))
    }

    /// Reads `[start, end)` in samples, clipped to the file.
    pub(crate) fn read(&mut self, start: u64, end: u64, path: &Path) -> Result<Vec<i16>> {
        let start = start.min(self.samples);
        let end = end.clamp(start, self.samples);
        let mut out = Vec::with_capacity((end - start) as usize);
        let size = FRAME_SAMPLES as u64;
        for index in start / size..end.div_ceil(size) {
            let first = index * size;
            let bytes = self.frame(index, size.min(self.samples - first), path)?;
            let from = start.saturating_sub(first) as usize;
            let to = (end - first).min(size) as usize;
            out.extend(
                bytes[from * 2..to * 2]
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|b| i16::from_le_bytes(*b)),
            );
        }
        Ok(out)
    }
}

/// Cuts off what an interrupted recording left half written and returns the
/// sample count. At most the frame being written is dropped: a file damaged
/// further back is left exactly as it is.
pub(crate) fn recover(path: &Path) -> Result<u64> {
    let mut file = File::options().read(true).write(true).open(path).at(path)?;
    let len = file.metadata().at(path)?.len();
    if len == 0 {
        // The process died before the header was written, so no sound exists.
        let dek = path
            .parent()
            .map(crate::vault::job_key)
            .transpose()?
            .flatten()
            .ok_or(Error::Locked)?;
        FrameWriter::new(file, &dek, false, path)?;
        return Ok(0);
    }
    if len < HEADER_LEN as u64 {
        return Err(damaged(path));
    }
    file.seek(SeekFrom::Start(0)).at(path)?;
    let mut reader = FrameReader::header_of(file.try_clone().at(path)?, path)?;
    let body = len - HEADER_LEN as u64;
    let mut full = body / FRAME_LEN;
    let mut tail = tail_samples(body % FRAME_LEN).unwrap_or(0);
    if tail > 0 && reader.frame(full, tail, path).is_err() {
        tail = 0;
    }
    // With a good last second already in hand, nothing before it is in doubt.
    if tail == 0 && full > 0 {
        let size = FRAME_SAMPLES as u64;
        if reader.frame(full - 1, size, path).is_err() {
            // A torn tail shorter than a frame already was the loss.
            if !body.is_multiple_of(FRAME_LEN) {
                return Err(damaged(path));
            }
            full -= 1;
            if full > 0 {
                reader.frame(full - 1, size, path)?;
            }
        }
    }
    let kept = HEADER_LEN as u64
        + full * FRAME_LEN
        + if tail > 0 {
            (PREFIX_LEN + TAG_LEN) as u64 + tail * 2
        } else {
            0
        };
    if kept != len {
        file.set_len(kept).at(path)?;
        file.sync_all().at(path)?;
    }
    Ok(full * FRAME_SAMPLES as u64 + tail)
}
