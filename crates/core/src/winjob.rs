//! Starts the recognition process inside a Windows Job Object, so that it dies
//! with Talaris and runs at the chosen priority. The process is created already
//! in the job: there is no moment at which a crash of ours could leave it
//! behind, which assigning it after `std::process::Command` spawned it would.

use std::ffi::OsStr;
use std::fs::File;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::time::Duration;

use windows_sys::Win32::Foundation::{
    HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation, WAIT_FAILED, WAIT_OBJECT_0,
};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_PRIORITY_CLASS,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject,
};
use windows_sys::Win32::System::Threading::{
    CREATE_NO_WINDOW, CreateProcessW, DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT,
    GetExitCodeProcess, InitializeProcThreadAttributeList, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOEXW,
    UpdateProcThreadAttribute, WaitForSingleObject,
};

fn checked(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn owned(handle: HANDLE) -> OwnedHandle {
    // SAFETY: every caller passes a handle it was just given and owns.
    unsafe { OwnedHandle::from_raw_handle(handle) }
}

fn new_job(priority_class: u32) -> io::Result<OwnedHandle> {
    // SAFETY: null attributes and name are valid; the handle is checked.
    let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if handle.is_null() {
        return Err(io::Error::last_os_error());
    }
    let job = owned(handle);
    // SAFETY: the structure is plain data for which all zeroes is valid.
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    limits.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_PRIORITY_CLASS;
    limits.BasicLimitInformation.PriorityClass = priority_class;
    // SAFETY: the pointer and size describe `limits`, which outlives the call.
    checked(unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        )
    })?;
    Ok(job)
}

/// Quotes one argument the way the Microsoft C runtime splits a command line.
fn quote(argument: &OsStr, line: &mut Vec<u16>) {
    let (slash, mark) = (u16::from(b'\\'), u16::from(b'"'));
    line.push(mark);
    let mut slashes = 0;
    for unit in argument.encode_wide() {
        if unit == slash {
            slashes += 1;
        } else {
            // Backslashes are literal unless a quotation mark follows them.
            if unit == mark {
                line.extend(std::iter::repeat_n(slash, slashes + 1));
            }
            slashes = 0;
        }
        line.push(unit);
    }
    line.extend(std::iter::repeat_n(slash, slashes));
    line.push(mark);
}

fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain([0]).collect()
}

/// A process and the job that holds it. Dropping it ends the process.
pub(crate) struct Process {
    process: OwnedHandle,
    job: OwnedHandle,
}

impl Process {
    /// Runs `exe` in `dir` with no window. It reads `input`, or nothing; its
    /// standard output goes to `output`, or nowhere, and its error output to
    /// `errors`.
    pub(crate) fn spawn(
        exe: &crate::speech::LocalFile,
        arguments: &[&OsStr],
        dir: &Path,
        input: Option<&io::PipeReader>,
        output: Option<&File>,
        errors: &impl AsRawHandle,
        priority_class: u32,
    ) -> io::Result<Self> {
        if !exe.current() || crate::speech::local_directory(dir).is_err() {
            return Err(io::Error::other("speech program or folder changed"));
        }
        let exe = exe.path();
        let job = new_job(priority_class)?;
        let nul = File::options().read(true).write(true).open("NUL")?;
        // A handle may appear once in the list, so no input gets its own NUL.
        let no_input = File::open("NUL")?;
        let input = input.map_or_else(|| no_input.as_raw_handle(), AsRawHandle::as_raw_handle);
        // Only these are inherited, whatever else is inheritable.
        let mut inherited: Vec<HANDLE> = vec![nul.as_raw_handle(), errors.as_raw_handle(), input];
        inherited.extend(output.map(AsRawHandle::as_raw_handle));
        for &handle in &inherited {
            // SAFETY: the handle is open for the duration of the call.
            checked(unsafe {
                SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)
            })?;
        }

        let mut line = Vec::new();
        quote(exe.as_os_str(), &mut line);
        for argument in arguments {
            line.push(u16::from(b' '));
            quote(argument, &mut line);
        }
        line.push(0);
        let application = wide(exe.as_os_str());
        let folder = wide(dir.as_os_str());

        let mut size = 0;
        // SAFETY: a null list asks only for the size the list needs.
        unsafe { InitializeProcThreadAttributeList(std::ptr::null_mut(), 2, 0, &mut size) };
        // Pointer-sized elements keep the list aligned.
        let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
        let list = storage.as_mut_ptr().cast();
        // SAFETY: `storage` holds at least `size` bytes.
        checked(unsafe { InitializeProcThreadAttributeList(list, 2, 0, &mut size) })?;
        let jobs: [HANDLE; 1] = [job.as_raw_handle()];
        let started = (|| {
            let attributes = [
                (PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs[..]),
                (PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &inherited[..]),
            ];
            for (attribute, handles) in attributes {
                // SAFETY: `handles` outlives the list, which is deleted below.
                checked(unsafe {
                    UpdateProcThreadAttribute(
                        list,
                        0,
                        attribute as usize,
                        handles.as_ptr().cast(),
                        size_of_val(handles),
                        std::ptr::null_mut(),
                        std::ptr::null(),
                    )
                })?;
            }
            // SAFETY: both structures are plain data for which zeroes are valid.
            let (mut startup, mut created): (STARTUPINFOEXW, PROCESS_INFORMATION) =
                unsafe { (std::mem::zeroed(), std::mem::zeroed()) };
            startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            startup.StartupInfo.hStdInput = input;
            startup.StartupInfo.hStdOutput =
                output.map_or(inherited[0], AsRawHandle::as_raw_handle);
            startup.StartupInfo.hStdError = inherited[1];
            startup.lpAttributeList = list;
            // SAFETY: the strings are terminated, `line` is writable as the call
            // requires, and `startup` and its list live across the call.
            checked(unsafe {
                CreateProcessW(
                    application.as_ptr(),
                    line.as_mut_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    1,
                    CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT | priority_class,
                    std::ptr::null(),
                    folder.as_ptr(),
                    (&raw const startup).cast(),
                    &mut created,
                )
            })?;
            drop(owned(created.hThread));
            Ok::<_, io::Error>(owned(created.hProcess))
        })();
        // SAFETY: the list was initialized above and is not used again.
        unsafe { DeleteProcThreadAttributeList(list) };
        Ok(Self {
            process: started?,
            job,
        })
    }

    /// The exit code, once the process has ended within `timeout`.
    pub(crate) fn wait(&self, timeout: Duration) -> io::Result<Option<u32>> {
        let milliseconds = u32::try_from(timeout.as_millis()).unwrap_or(u32::MAX - 1);
        // SAFETY: the handle is open for the duration of both calls.
        match unsafe { WaitForSingleObject(self.process.as_raw_handle(), milliseconds) } {
            WAIT_OBJECT_0 => {
                let mut code = 0;
                checked(unsafe { GetExitCodeProcess(self.process.as_raw_handle(), &mut code) })?;
                Ok(Some(code))
            }
            WAIT_FAILED => Err(io::Error::last_os_error()),
            _ => Ok(None),
        }
    }

    /// Ends the process now. An error means it may still be running until
    /// this value is dropped, which closes the job.
    pub(crate) fn terminate(&self) -> io::Result<()> {
        // SAFETY: the handle is open.
        let ended = checked(unsafe { TerminateJobObject(self.job.as_raw_handle(), 1) });
        if self.wait(Duration::from_secs(5))?.is_some() {
            return Ok(());
        }
        ended?;
        Err(io::Error::other("the recognition process did not end"))
    }
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;

    use super::*;

    /// Intent: the worker gets its paths whole, spaces and all. The expected
    /// forms follow Microsoft's published command-line parsing rules.
    #[test]
    fn arguments_are_quoted_for_the_c_runtime() {
        let quoted = |argument: &str| {
            let mut line = Vec::new();
            quote(OsStr::new(argument), &mut line);
            OsString::from(String::from_utf16(&line).unwrap())
        };
        assert_eq!(
            quoted(r"C:\Users\Ana Cruz\m.bin"),
            r#""C:\Users\Ana Cruz\m.bin""#
        );
        assert_eq!(quoted(r"D:\models\"), r#""D:\models\\""#);
        assert_eq!(quoted(r#"say "hi""#), r#""say \"hi\"""#);
        assert_eq!(quoted(r#"a\"b"#), r#""a\\\"b""#);
    }
}
