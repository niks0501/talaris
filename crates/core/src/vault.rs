//! Keys and the sealed file format.
//!
//! One vault master key per Windows user wraps a separate data key for each
//! interview. A job folder holding `interview.key` is sealed: every file
//! Talaris writes into it is encrypted, and readers tell by the file's first
//! bytes, so a plain folder pasted back stays readable until it is migrated.
//!
//! Opening a vault registers its app folder for the whole process, which is why
//! the many readers and writers of job files take only a path.

use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use hkdf::Hkdf;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::error::{Error, IoContext, Result};
use crate::fsutil::{hex, is_link_or_reparse, temp_sibling, write_atomic};

pub const VAULT_FILE: &str = "vault.key";
pub const JOB_KEY_FILE: &str = "interview.key";
/// The sealed files that live outside a job folder.
const SETTINGS_FILE: &str = "settings.json";
const FOLDERS_FILE: &str = crate::folders::FOLDERS_FILE;
const JOBS_DIR: &str = "jobs";

pub(crate) const SEALED_MAGIC: &[u8; 8] = b"TALAENC\x01";
const SALT_LEN: usize = 32;
const TAG_LEN: usize = 16;
const VERSION: u32 = 1;

pub(crate) type Key = Zeroizing<[u8; 32]>;

/// Whether the keys of an app folder could be opened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Ready,
    /// The sealed files are intact but cannot be opened, so nothing is written.
    Locked,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Recovery {
    salt: String,
    wrapped_vmk: String,
}

#[derive(Serialize, Deserialize)]
struct VaultFile {
    version: u32,
    vault_id: String,
    dpapi_vmk: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    recovery: Option<Recovery>,
    /// The recovery key itself, so it can be shown again. Only the vault key
    /// opens it, and it is never copied into interview folders.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    recovery_code: Option<SealedCode>,
}

#[derive(Serialize, Deserialize)]
struct SealedCode {
    salt: String,
    sealed: String,
}

#[derive(Serialize, Deserialize)]
struct JobKeyFile {
    version: u32,
    vault_id: String,
    job_salt: String,
    wrapped_dek: String,
    /// A copy of the vault's, so one copied folder opens with the recovery key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    recovery: Option<Recovery>,
}

struct Vault {
    id: String,
    vmk: Key,
    recovery: Mutex<Option<Recovery>>,
}

/// `None` marks an app folder whose vault is locked.
type Entry = (PathBuf, Option<Arc<Vault>>);

static OPENED: RwLock<Vec<Entry>> = RwLock::new(Vec::new());

/// The same folder can be spelled with another case or a `\\?\` prefix.
fn real(path: &Path) -> PathBuf {
    let mut missing = Vec::new();
    let mut existing = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    loop {
        if let Ok(found) = fs::canonicalize(&existing) {
            return missing
                .iter()
                .rev()
                .fold(found, |whole, part| whole.join(part));
        }
        let Some(name) = existing.file_name().map(ToOwned::to_owned) else {
            return path.to_path_buf();
        };
        missing.push(name);
        existing.pop();
    }
}

fn register(root: &Path, vault: Option<Arc<Vault>>) {
    let root = real(root);
    let mut opened = OPENED.write().unwrap_or_else(|e| e.into_inner());
    opened.retain(|(known, _)| *known != root);
    opened.push((root, vault));
}

/// The registered app folder that holds `path`.
fn entry_over(path: &Path) -> Option<Entry> {
    if OPENED.read().unwrap_or_else(|e| e.into_inner()).is_empty() {
        return None;
    }
    let path = real(path);
    OPENED
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .filter(|(root, _)| path.starts_with(root))
        .max_by_key(|(root, _)| root.as_os_str().len())
        .cloned()
}

fn open_vault(root: &Path) -> Result<Arc<Vault>> {
    entry_over(root)
        .and_then(|(_, vault)| vault)
        .ok_or(Error::Locked)
}

fn vault_by_id(id: &str) -> Result<Arc<Vault>> {
    OPENED
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .filter_map(|(_, vault)| vault.as_ref())
        .find(|vault| vault.id == id)
        .cloned()
        .ok_or(Error::Locked)
}

/// Refuses any change under an app folder whose vault is locked.
pub fn check_writable(path: &Path) -> Result<()> {
    match entry_over(path) {
        Some((_, None)) => Err(Error::Locked),
        _ => Ok(()),
    }
}

#[cfg(windows)]
pub(crate) fn random<const N: usize>() -> Result<[u8; N]> {
    use windows_sys::Win32::Security::Cryptography::{
        BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom,
    };
    let mut bytes = [0u8; N];
    // SAFETY: the pointer and length describe `bytes`.
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            bytes.as_mut_ptr(),
            N as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status < 0 {
        return Err(Error::Invalid("Windows gave no random numbers".into()));
    }
    Ok(bytes)
}

#[cfg(windows)]
mod dpapi {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
    };
    use zeroize::{Zeroize, Zeroizing};

    use crate::error::{Error, Result};

    /// Keeps another program's ordinary DPAPI call from opening the blob.
    const ENTROPY: &[u8] = b"talaris:v1:vault";

    fn blob(bytes: &[u8]) -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB {
            cbData: bytes.len() as u32,
            pbData: bytes.as_ptr().cast_mut(),
        }
    }

    /// Current-user scope. `CRYPTPROTECT_LOCAL_MACHINE` is never passed, which
    /// would let every account on the PC open the key.
    fn call(input: &[u8], protect: bool) -> Result<Zeroizing<Vec<u8>>> {
        let (data, entropy) = (blob(input), blob(ENTROPY));
        let mut out = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        // SAFETY: the input blobs outlive the call and `out` receives a buffer
        // Windows allocates.
        let ok = unsafe {
            if protect {
                CryptProtectData(
                    &data,
                    std::ptr::null(),
                    &entropy,
                    std::ptr::null(),
                    std::ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut out,
                )
            } else {
                CryptUnprotectData(
                    &data,
                    std::ptr::null_mut(),
                    &entropy,
                    std::ptr::null(),
                    std::ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut out,
                )
            }
        };
        if ok == 0 {
            return Err(Error::Locked);
        }
        // SAFETY: a successful call describes `out`, freed once below.
        let bytes = unsafe { std::slice::from_raw_parts_mut(out.pbData, out.cbData as usize) };
        let copy = Zeroizing::new(bytes.to_vec());
        bytes.zeroize();
        // SAFETY: allocated by the call above.
        unsafe { LocalFree(out.pbData.cast()) };
        Ok(copy)
    }

    pub(super) fn protect(plain: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        call(plain, true)
    }

    pub(super) fn unprotect(sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        call(sealed, false)
    }
}

#[cfg(not(windows))]
pub(crate) fn random<const N: usize>() -> Result<[u8; N]> {
    Err(Error::Invalid(
        "Talaris stores interviews only on Windows".into(),
    ))
}

#[cfg(not(windows))]
mod dpapi {
    use zeroize::Zeroizing;

    use crate::error::{Error, Result};

    pub(super) fn protect(_: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        Err(Error::Locked)
    }

    pub(super) fn unprotect(_: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        Err(Error::Locked)
    }
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) || !text.is_ascii() {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok())
        .collect()
}

pub(crate) fn derive(secret: &[u8], salt: &[u8], info: &[u8]) -> Result<Key> {
    let mut key = Key::default();
    Hkdf::<Sha256>::new(Some(salt), secret)
        .expand(info, key.as_mut())
        .map_err(|_| Error::Invalid("cannot derive a key".into()))?;
    Ok(key)
}

pub(crate) fn cipher(key: &Key) -> Aes256Gcm {
    Aes256Gcm::new((&**key).into())
}

/// Encrypts under a key that is used once, so the nonce can be all zeroes.
fn encrypt_once(key: &Key, plain: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    cipher(key)
        .encrypt(&Nonce::from([0u8; 12]), Payload { msg: plain, aad })
        .map_err(|_| Error::Invalid("cannot encrypt".into()))
}

fn decrypt_once(key: &Key, sealed: &[u8], aad: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    cipher(key)
        .decrypt(&Nonce::from([0u8; 12]), Payload { msg: sealed, aad })
        .ok()
        .map(Zeroizing::new)
}

fn key_from(bytes: &[u8]) -> Option<Key> {
    let mut key = Key::default();
    if bytes.len() != key.len() {
        return None;
    }
    key.copy_from_slice(bytes);
    Some(key)
}

/// Wraps one 32-byte key with another, returning the salt and the wrapped key.
fn wrap(with: &[u8], info: &[u8], aad: &str, key: &Key) -> Result<(String, String)> {
    let salt = random::<SALT_LEN>()?;
    let wrapped = encrypt_once(&derive(with, &salt, info)?, key.as_ref(), aad.as_bytes())?;
    Ok((hex(&salt), hex(&wrapped)))
}

fn unwrap(with: &[u8], info: &[u8], aad: &str, salt: &str, wrapped: &str) -> Option<Key> {
    let key = derive(with, &unhex(salt)?, info).ok()?;
    key_from(&decrypt_once(&key, &unhex(wrapped)?, aad.as_bytes())?)
}

const DEK_INFO: &[u8] = b"talaris:v1:dek";
const RECOVERY_INFO: &[u8] = b"talaris:v1:recovery-vmk";
const CODE_INFO: &[u8] = b"talaris:v1:recovery-code";
const JSON_INFO: &str = "talaris:v1:json:";

fn read_key_file<T: DeserializeOwned>(path: &Path) -> Result<T> {
    let bytes = fs::read(path).at(path)?;
    serde_json::from_slice(&bytes).map_err(|source| Error::Json {
        path: path.to_path_buf(),
        source,
    })
}

fn write_key_file<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    write_atomic(path, &key_file_bytes(path, value)?)
}

fn key_file_bytes<T: Serialize>(path: &Path, value: &T) -> Result<Vec<u8>> {
    serde_json::to_vec_pretty(value).map_err(|source| Error::Json {
        path: path.to_path_buf(),
        source,
    })
}

fn job_folders(root: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(root.join(JOBS_DIR)) else {
        return Vec::new();
    };
    entries
        .filter_map(std::result::Result::ok)
        .map(|entry| entry.path())
        .filter(|dir| dir.is_dir() && !is_link_or_reparse(dir).unwrap_or(true))
        .collect()
}

/// True when the file starts as a sealed JSON file or sealed audio does.
pub(crate) fn starts_sealed(path: &Path) -> bool {
    let mut head = [0u8; 8];
    File::open(path)
        .and_then(|mut file| file.read_exact(&mut head))
        .is_ok_and(|()| head == *SEALED_MAGIC || head == *crate::framed::MAGIC)
}

/// Whether anything was sealed here before, which a new vault could not open.
fn holds_sealed_data(root: &Path) -> bool {
    starts_sealed(&root.join(SETTINGS_FILE))
        || starts_sealed(&root.join(FOLDERS_FILE))
        || job_folders(root)
            .iter()
            .any(|dir| dir.join(JOB_KEY_FILE).exists())
}

fn load(file: &VaultFile) -> Result<Vault> {
    if file.version != VERSION {
        return Err(Error::Locked);
    }
    let blob = unhex(&file.dpapi_vmk).ok_or(Error::Locked)?;
    let vmk = key_from(&dpapi::unprotect(&blob)?).ok_or(Error::Locked)?;
    Ok(Vault {
        id: file.vault_id.clone(),
        vmk,
        recovery: Mutex::new(file.recovery.clone()),
    })
}

/// Makes `vault.key` unless another process made it first.
fn create(path: &Path) -> Result<()> {
    let vmk: Key = Zeroizing::new(random()?);
    let file = VaultFile {
        version: VERSION,
        vault_id: hex(&random::<16>()?),
        dpapi_vmk: hex(&dpapi::protect(vmk.as_ref())?),
        recovery: None,
        recovery_code: None,
    };
    let mut temp = temp_sibling(path)?;
    temp.write_all(&key_file_bytes(path, &file)?).at(path)?;
    temp.as_file().sync_all().at(path)?;
    match temp.persist_noclobber(path) {
        Ok(_) => Ok(()),
        Err(e) if e.error.kind() == ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(e.error).at(path),
    }
}

/// Opens, or on first use creates, the vault of the app folder `root`. A vault
/// that cannot be opened is left exactly as it is and reported as locked.
pub fn open(root: &Path) -> Result<Status> {
    fs::create_dir_all(root).at(root)?;
    let path = root.join(VAULT_FILE);
    if !path.exists() {
        if holds_sealed_data(root) {
            register(root, None);
            return Ok(Status::Locked);
        }
        create(&path)?;
    }
    match read_key_file::<VaultFile>(&path).and_then(|file| load(&file)) {
        Ok(vault) => {
            register(root, Some(Arc::new(vault)));
            Ok(Status::Ready)
        }
        Err(_) => {
            register(root, None);
            Ok(Status::Locked)
        }
    }
}

fn write_job_key(vault: &Vault, job_dir: &Path, dek: &Key) -> Result<()> {
    let (job_salt, wrapped_dek) = wrap(vault.vmk.as_ref(), DEK_INFO, &vault.id, dek)?;
    let file = JobKeyFile {
        version: VERSION,
        vault_id: vault.id.clone(),
        job_salt,
        wrapped_dek,
        recovery: vault
            .recovery
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone(),
    };
    write_key_file(&job_dir.join(JOB_KEY_FILE), &file)
}

/// Gives a job folder of an opened vault its own data key, once. A folder
/// outside any vault's `jobs` folder stays plain.
pub(crate) fn protect_job(job_dir: &Path) -> Result<()> {
    let Some((root, vault)) = entry_over(job_dir) else {
        return Ok(());
    };
    if real(job_dir).parent() != Some(&*root.join(JOBS_DIR)) {
        return Ok(());
    }
    let Some(vault) = vault else {
        return Err(Error::Locked);
    };
    if job_dir.join(JOB_KEY_FILE).exists() {
        return Ok(());
    }
    write_job_key(&vault, job_dir, &Zeroizing::new(random()?))
}

fn unwrap_dek(vmk: &Key, file: &JobKeyFile) -> Option<Key> {
    unwrap(
        vmk.as_ref(),
        DEK_INFO,
        &file.vault_id,
        &file.job_salt,
        &file.wrapped_dek,
    )
}

/// The data key of the job folder `job_dir`, or `None` when it is a plain one.
pub(crate) fn job_key(job_dir: &Path) -> Result<Option<Key>> {
    let path = job_dir.join(JOB_KEY_FILE);
    if !path.exists() {
        return Ok(None);
    }
    let file: JobKeyFile = read_key_file(&path)?;
    let vault = vault_by_id(&file.vault_id)?;
    unwrap_dek(&vault.vmk, &file).map(Some).ok_or(Error::Locked)
}

/// The key that seals `path`, and the name the file is bound to: its path inside
/// the job folder, so a copied folder still opens and files cannot be swapped.
fn key_for(path: &Path) -> Result<Option<(Key, String)>> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let mut inside = name.to_string();
    let mut folder = path.parent();
    for _ in 0..2 {
        let Some(dir) = folder else { break };
        if let Some(key) = job_key(dir)? {
            return Ok(Some((key, inside)));
        }
        if let Some(below) = dir.file_name() {
            inside = format!("{}/{inside}", below.to_string_lossy());
        }
        folder = dir.parent();
    }
    if (name == SETTINGS_FILE || name == FOLDERS_FILE)
        && let Some((root, Some(vault))) = entry_over(path)
        && real(path).parent() == Some(&*root)
    {
        return Ok(Some((vault.vmk.clone(), name.to_string())));
    }
    Ok(None)
}

fn aad(salt: &[u8], name: &str) -> Vec<u8> {
    [SEALED_MAGIC.as_slice(), salt, name.as_bytes()].concat()
}

fn json_key(secret: &Key, salt: &[u8], name: &str) -> Result<Key> {
    derive(
        secret.as_ref(),
        salt,
        format!("{JSON_INFO}{name}").as_bytes(),
    )
}

/// What to write at `path` for `plain`: sealed bytes, or `None` where the file
/// stays plain.
pub(crate) fn seal(path: &Path, plain: &[u8]) -> Result<Option<Vec<u8>>> {
    check_writable(path)?;
    let Some((secret, name)) = key_for(path)? else {
        if starts_sealed(path) {
            return Err(Error::Locked);
        }
        return Ok(None);
    };
    let salt = random::<SALT_LEN>()?;
    let sealed = encrypt_once(&json_key(&secret, &salt, &name)?, plain, &aad(&salt, &name))?;
    Ok(Some([SEALED_MAGIC.as_slice(), &salt, &sealed].concat()))
}

/// The plain content of `bytes`, as read from `path`.
pub(crate) fn unseal(path: &Path, bytes: Vec<u8>) -> Result<Vec<u8>> {
    if !bytes.starts_with(SEALED_MAGIC) {
        return Ok(bytes);
    }
    let (secret, name) = key_for(path)?.ok_or(Error::Locked)?;
    let damaged = || Error::Refused(crate::plain::Cause::Missing.words());
    let body = &bytes[SEALED_MAGIC.len()..];
    if body.len() < SALT_LEN + TAG_LEN {
        return Err(damaged());
    }
    let (salt, sealed) = body.split_at(SALT_LEN);
    let plain = decrypt_once(&json_key(&secret, salt, &name)?, sealed, &aad(salt, &name))
        .ok_or_else(damaged)?;
    Ok(plain.to_vec())
}

/// Crockford's Base32 alphabet, which has no I, L, O or U to misread.
const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const SECRET_LEN: usize = 20;

fn checksum(secret: &[u8]) -> [u8; 2] {
    let digest = Sha256::digest(secret);
    let ten = (u16::from(digest[0]) << 2) | u16::from(digest[1] >> 6);
    [
        ALPHABET[usize::from(ten >> 5)],
        ALPHABET[usize::from(ten & 31)],
    ]
}

/// 32 characters of the secret and 2 of checksum, in groups of four.
fn format_key(secret: &[u8; SECRET_LEN]) -> Zeroizing<String> {
    let mut text = Vec::with_capacity(34);
    for block in secret.chunks(5) {
        let bits = block.iter().fold(0u64, |n, &b| (n << 8) | u64::from(b));
        for i in (0..8).rev() {
            text.push(ALPHABET[((bits >> (i * 5)) & 31) as usize]);
        }
    }
    text.extend(checksum(secret));
    let groups: Vec<&str> = text
        .chunks(4)
        .map(|g| std::str::from_utf8(g).unwrap_or_default())
        .collect();
    Zeroizing::new(groups.join("-"))
}

/// The secret typed as a recovery key, however it was spaced or cased.
fn parse_key(code: &str) -> Result<Zeroizing<[u8; SECRET_LEN]>> {
    let wrong = || {
        Error::Refused(crate::plain!(
            "That recovery key is not right. Check it and try again."
        ))
    };
    let typed: Vec<u8> = code
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .map(|c| match c.to_ascii_uppercase() {
            'O' => '0',
            'I' | 'L' => '1',
            c => c,
        })
        .map(|c| u8::try_from(c).unwrap_or(0))
        .collect();
    if typed.len() != 34 {
        return Err(wrong());
    }
    let mut secret = Zeroizing::new([0u8; SECRET_LEN]);
    for (block, out) in typed[..32].chunks(8).zip(secret.chunks_mut(5)) {
        let mut bits = 0u64;
        for c in block {
            let value = ALPHABET.iter().position(|a| a == c).ok_or_else(wrong)?;
            bits = (bits << 5) | value as u64;
        }
        out.copy_from_slice(&bits.to_be_bytes()[3..]);
    }
    if checksum(secret.as_ref()) != typed[32..] {
        return Err(wrong());
    }
    Ok(secret)
}

fn open_recovery(recovery: &Recovery, secret: &[u8], vault_id: &str) -> Option<Key> {
    unwrap(
        secret,
        RECOVERY_INFO,
        vault_id,
        &recovery.salt,
        &recovery.wrapped_vmk,
    )
}

/// True once a recovery key has been made for this vault.
pub fn has_recovery_key(root: &Path) -> bool {
    open_vault(root).is_ok_and(|v| {
        v.recovery
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    })
}

fn seal_code(vmk: &Key, vault_id: &str, code: &str) -> Result<SealedCode> {
    let salt = random::<SALT_LEN>()?;
    let key = derive(vmk.as_ref(), &salt, CODE_INFO)?;
    let sealed = encrypt_once(&key, code.as_bytes(), vault_id.as_bytes())?;
    Ok(SealedCode {
        salt: hex(&salt),
        sealed: hex(&sealed),
    })
}

/// The current recovery key, to show it again. `None` when none was made.
pub fn recovery_code(root: &Path) -> Result<Option<Zeroizing<String>>> {
    let vault = open_vault(root)?;
    let file: VaultFile = read_key_file(&root.join(VAULT_FILE))?;
    Ok(file.recovery_code.and_then(|code| {
        let key = derive(vault.vmk.as_ref(), &unhex(&code.salt)?, CODE_INFO).ok()?;
        let plain = decrypt_once(&key, &unhex(&code.sealed)?, file.vault_id.as_bytes())?;
        Some(Zeroizing::new(std::str::from_utf8(&plain).ok()?.to_owned()))
    }))
}

/// Makes a new recovery key, replacing any earlier one, and returns it.
pub fn create_recovery_key(root: &Path) -> Result<Zeroizing<String>> {
    let vault = open_vault(root)?;
    let secret = Zeroizing::new(random::<SECRET_LEN>()?);
    let code = format_key(&secret);
    let (salt, wrapped_vmk) = wrap(secret.as_ref(), RECOVERY_INFO, &vault.id, &vault.vmk)?;
    let recovery = Recovery { salt, wrapped_vmk };
    let path = root.join(VAULT_FILE);
    let mut file: VaultFile = read_key_file(&path)?;
    file.recovery = Some(recovery.clone());
    file.recovery_code = Some(seal_code(&vault.vmk, &vault.id, &code)?);
    write_key_file(&path, &file)?;
    *vault.recovery.lock().unwrap_or_else(|e| e.into_inner()) = Some(recovery);
    for dir in job_folders(root) {
        let Ok(file) = read_key_file::<JobKeyFile>(&dir.join(JOB_KEY_FILE)) else {
            continue;
        };
        if file.vault_id == vault.id
            && let Some(dek) = unwrap_dek(&vault.vmk, &file)
        {
            write_job_key(&vault, &dir, &dek)?;
        }
    }
    Ok(code)
}

/// The vault key kept under the recovery key, found in `vault.key` or, when
/// that file is gone, in any interview. A `vault.key` that still names its vault
/// is only ever rebuilt as that vault: taking another's would leave this one's
/// settings without a key.
fn recover_vault(root: &Path, secret: &[u8]) -> Option<(String, Key, Recovery)> {
    let own = read_key_file::<VaultFile>(&root.join(VAULT_FILE)).ok();
    let own_id = own.as_ref().map(|f| f.vault_id.clone());
    let from_vault = own.and_then(|f| Some((f.vault_id, f.recovery?)));
    let from_jobs = job_folders(root).into_iter().filter_map(|dir| {
        let f: JobKeyFile = read_key_file(&dir.join(JOB_KEY_FILE)).ok()?;
        if own_id.as_ref().is_some_and(|id| *id != f.vault_id) {
            return None;
        }
        Some((f.vault_id, f.recovery?))
    });
    from_vault
        .into_iter()
        .chain(from_jobs)
        .find_map(|(id, recovery)| {
            let vmk = open_recovery(&recovery, secret, &id)?;
            Some((id, vmk, recovery))
        })
}

/// Opens with the recovery key what Windows can no longer open: the vault after
/// a Windows reset, and interview folders brought from another PC.
pub fn unlock_with_recovery(root: &Path, code: &str) -> Result<()> {
    let secret = parse_key(code)?;
    let wrong = || {
        Error::Refused(crate::plain!(
            "That recovery key does not open these interviews."
        ))
    };
    let mut reopened = false;
    if open_vault(root).is_err() {
        let (vault_id, vmk, recovery) = recover_vault(root, secret.as_ref()).ok_or_else(wrong)?;
        let path = root.join(VAULT_FILE);
        let file = VaultFile {
            version: VERSION,
            vault_id: vault_id.clone(),
            dpapi_vmk: hex(&dpapi::protect(vmk.as_ref())?),
            recovery: Some(recovery.clone()),
            recovery_code: Some(seal_code(&vmk, &vault_id, &format_key(&secret))?),
        };
        write_key_file(&path, &file)?;
        register(
            root,
            Some(Arc::new(Vault {
                id: vault_id,
                vmk,
                recovery: Mutex::new(Some(recovery)),
            })),
        );
        reopened = true;
    }
    let vault = open_vault(root)?;
    let mut adopted = 0;
    for dir in job_folders(root) {
        let Ok(file) = read_key_file::<JobKeyFile>(&dir.join(JOB_KEY_FILE)) else {
            continue;
        };
        if file.vault_id == vault.id {
            continue;
        }
        let dek = file
            .recovery
            .as_ref()
            .and_then(|r| open_recovery(r, secret.as_ref(), &file.vault_id))
            .and_then(|vmk| unwrap_dek(&vmk, &file));
        if let Some(dek) = dek {
            write_job_key(&vault, &dir, &dek)?;
            adopted += 1;
        }
    }
    if !reopened && adopted == 0 {
        return Err(wrong());
    }
    Ok(())
}

/// Start fresh moves what cannot be opened into a folder of this name, so it is
/// still there when the recovery key turns up.
const SET_ASIDE: &str = "set-aside-";

/// Whether a recovery key was ever made for anything saved in `root`, open or
/// locked, set aside or not.
pub fn recovery_possible(root: &Path) -> bool {
    let vault = read_key_file::<VaultFile>(&root.join(VAULT_FILE));
    vault.is_ok_and(|f| f.recovery.is_some())
        || job_folders(root).iter().any(|dir| carries_recovery(dir))
}

fn carries_recovery(job_dir: &Path) -> bool {
    read_key_file::<JobKeyFile>(&job_dir.join(JOB_KEY_FILE)).is_ok_and(|f| f.recovery.is_some())
}

/// Interview folders of an opened vault that its own key cannot open, such as
/// ones copied from another PC.
pub fn locked_jobs(root: &Path) -> Vec<PathBuf> {
    if open_vault(root).is_err() {
        return Vec::new();
    }
    job_folders(root)
        .into_iter()
        .filter(|dir| job_key(dir).is_err())
        .collect()
}

fn set_aside_folders(root: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    entries
        .filter_map(std::result::Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(SET_ASIDE))
        .map(|entry| entry.path())
        .filter(|dir| dir.is_dir() && !is_link_or_reparse(dir).unwrap_or(true))
        .collect()
}

/// Interviews that were set aside and could still come back.
pub fn set_aside_jobs(root: &Path) -> Vec<PathBuf> {
    set_aside_folders(root)
        .iter()
        .flat_map(|aside| job_folders(aside))
        .filter(|dir| dir.join(JOB_KEY_FILE).exists())
        .collect()
}

/// Moves a locked vault's interviews and settings into their own folder and
/// opens a new, empty vault. Nothing is deleted. `label` tells the folders
/// apart, such as today's date.
pub fn set_aside(root: &Path, label: &str) -> Result<PathBuf> {
    set_aside_with(root, label, |from, to| fs::rename(from, to))
}

fn set_aside_with(
    root: &Path,
    label: &str,
    mut rename: impl FnMut(&Path, &Path) -> std::io::Result<()>,
) -> Result<PathBuf> {
    if open_vault(root).is_ok() {
        return Err(Error::Refused(crate::plain!(
            "These interviews are not locked."
        )));
    }
    let aside = (1..)
        .map(|n| match n {
            1 => root.join(format!("{SET_ASIDE}{label}")),
            n => root.join(format!("{SET_ASIDE}{label}-{n}")),
        })
        .find(|dir| !dir.exists())
        .unwrap_or_else(|| root.join(SET_ASIDE));
    fs::create_dir(&aside).at(&aside)?;
    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    for name in [JOBS_DIR, SETTINGS_FILE, FOLDERS_FILE, VAULT_FILE] {
        let from = root.join(name);
        if !from.exists() {
            continue;
        }
        let to = aside.join(name);
        if let Err(e) = rename(&from, &to) {
            for (from, to) in moved {
                // reason: the move's own error is the one returned.
                let _ = rename(&to, &from);
            }
            // reason: a folder that still holds something is rightly left.
            let _ = fs::remove_dir(&aside);
            return Err(e).at(&from);
        }
        moved.push((from, to));
    }
    match open(root)? {
        Status::Ready => Ok(aside),
        Status::Locked => Err(Error::Locked),
    }
}

/// Moves back the set-aside interviews that `code` opens. They stay locked until
/// `unlock_with_recovery` takes them in. Returns how many moved.
pub fn bring_back(root: &Path, code: &str) -> Result<usize> {
    let secret = parse_key(code)?;
    let jobs = root.join(JOBS_DIR);
    let mut moved = 0;
    for dir in set_aside_jobs(root) {
        let opens = read_key_file::<JobKeyFile>(&dir.join(JOB_KEY_FILE))
            .ok()
            .is_some_and(|file| {
                file.recovery
                    .as_ref()
                    .and_then(|r| open_recovery(r, secret.as_ref(), &file.vault_id))
                    .is_some()
            });
        let Some(name) = dir.file_name() else {
            continue;
        };
        let to = jobs.join(name);
        if !opens || to.exists() {
            continue;
        }
        fs::create_dir_all(&jobs).at(&jobs)?;
        fs::rename(&dir, &to).at(&dir)?;
        moved += 1;
    }
    Ok(moved)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Intent: approved comment hygiene plan, a move cut off at any point
    /// leaves the interviews locked, never taken for a new install.
    #[test]
    fn a_move_cut_off_part_way_stays_locked() {
        for survived in 0..3 {
            let root = tempfile::tempdir().unwrap();
            fs::create_dir(root.path().join(JOBS_DIR)).unwrap();
            fs::write(root.path().join(SETTINGS_FILE), "{}").unwrap();
            fs::write(root.path().join(VAULT_FILE), "locked elsewhere").unwrap();

            let mut renames = 0;
            let cut = set_aside_with(root.path(), "today", |from, to| {
                if renames == survived {
                    return Err(std::io::ErrorKind::Interrupted.into());
                }
                renames += 1;
                fs::rename(from, to)
            });

            assert!(cut.is_err());
            assert_eq!(
                open(root.path()).unwrap(),
                Status::Locked,
                "after {survived} moves"
            );
        }
    }
}
