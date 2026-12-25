//! The one door an AI app's reader comes through: a Windows named pipe that only
//! this sign-in session can open and no other computer can reach.
//!
//! A connection takes two lines and answers each: the reader first has Talaris
//! prove it knows the share, then asks on that same connection.

use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::windows::io::FromRawHandle;
use std::sync::Arc;

use windows::Win32::Foundation::{CloseHandle, ERROR_PIPE_CONNECTED, HANDLE, HLOCAL, LocalFree};
use windows::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows::Win32::Security::{
    GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_GROUPS, TOKEN_QUERY,
    TokenLogonSid,
};
use windows::Win32::Storage::FileSystem::{
    FILE_FLAG_FIRST_PIPE_INSTANCE, FlushFileBuffers, PIPE_ACCESS_DUPLEX,
};
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
    PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows::core::{HSTRING, PWSTR};

/// The longest request: findings and their quotes, well within this.
const MAX_REQUEST: u64 = 1 << 20;

/// The reader builds the same name from the Windows user name.
pub fn pipe_name() -> String {
    let user: String = std::env::var("USERNAME")
        .unwrap_or_default()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect();
    format!(r"\\.\pipe\talaris-share-{user}")
}

/// The logon session's own identity. Other accounts, and the same account
/// signed in again elsewhere, do not carry it.
fn logon_sid() -> windows::core::Result<String> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)?;
        let mut length = 0;
        let _ = GetTokenInformation(token, TokenLogonSid, None, 0, &mut length);
        // u64 storage keeps the struct aligned.
        let mut buffer = vec![0u64; (length as usize).div_ceil(8)];
        let read = GetTokenInformation(
            token,
            TokenLogonSid,
            Some(buffer.as_mut_ptr().cast()),
            length,
            &mut length,
        );
        let _ = CloseHandle(token);
        read?;
        let groups = &*buffer.as_ptr().cast::<TOKEN_GROUPS>();
        let mut text = PWSTR::null();
        ConvertSidToStringSidW(groups.Groups[0].Sid, &mut text)?;
        let sid = text.to_string().unwrap_or_default();
        LocalFree(Some(HLOCAL(text.0.cast())));
        Ok(sid)
    }
}

struct Instance(HANDLE);

// A pipe handle belongs to whichever thread holds it.
unsafe impl Send for Instance {}

fn instance(
    name: &HSTRING,
    security: PSECURITY_DESCRIPTOR,
    first: bool,
) -> windows::core::Result<Instance> {
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: security.0,
        bInheritHandle: false.into(),
    };
    let mode = if first {
        PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE
    } else {
        PIPE_ACCESS_DUPLEX
    };
    let handle = unsafe {
        CreateNamedPipeW(
            name,
            mode,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_UNLIMITED_INSTANCES,
            64 * 1024,
            64 * 1024,
            0,
            Some(&attributes),
        )
    };
    if handle.is_invalid() {
        return Err(windows::core::Error::from_win32());
    }
    Ok(Instance(handle))
}

fn serve_one(pipe: Instance, answer: &dyn Fn(&str) -> String) {
    let handle = pipe.0;
    // The File owns the handle from here and closes it.
    let file = unsafe { File::from_raw_handle(handle.0) };
    let mut lines = BufReader::new((&file).take(MAX_REQUEST));
    for _ in 0..2 {
        let mut line = String::new();
        if lines.read_line(&mut line).is_err() || !line.ends_with('\n') {
            break;
        }
        let mut reply = answer(line.trim_end());
        reply.push('\n');
        if (&file).write_all(reply.as_bytes()).is_err() {
            break;
        }
        // So the reply is read before the disconnect drops it.
        let _ = unsafe { FlushFileBuffers(handle) };
    }
    let _ = unsafe { DisconnectNamedPipe(handle) };
}

/// Holds `name` for as long as Talaris runs. Fails when another program already
/// holds it, so nothing is shared through a pipe Talaris did not make.
pub fn serve(
    name: &str,
    answer: impl Fn(&str) -> String + Send + Sync + 'static,
) -> Result<(), String> {
    let sid = logon_sid().map_err(|e| e.to_string())?;
    let mut security = PSECURITY_DESCRIPTOR::default();
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            &HSTRING::from(format!("D:P(A;;GA;;;{sid})")),
            SDDL_REVISION_1,
            &mut security,
            None,
        )
    }
    .map_err(|e| e.to_string())?;
    let name = HSTRING::from(name);
    let first = instance(&name, security, true).map_err(|e| e.to_string())?;
    // Never freed: every later instance needs it.
    let security = security.0 as usize;
    let answer = Arc::new(answer);
    std::thread::spawn(move || {
        let security = PSECURITY_DESCRIPTOR(security as *mut _);
        let mut waiting = first;
        loop {
            let connected = match unsafe { ConnectNamedPipe(waiting.0, None) } {
                Ok(()) => true,
                Err(e) => e.code() == ERROR_PIPE_CONNECTED.to_hresult(),
            };
            // The next instance exists before this one is served, so the name
            // is never free for another program to take.
            let Ok(next) = instance(&name, security, false) else {
                return;
            };
            let ready = std::mem::replace(&mut waiting, next);
            if connected {
                let answer = answer.clone();
                std::thread::spawn(move || serve_one(ready, answer.as_ref()));
            } else {
                let _ = unsafe { CloseHandle(ready.0) };
            }
        }
    });
    Ok(())
}
