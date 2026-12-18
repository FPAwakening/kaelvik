//! A real terminal behind a shell session: ConPTY on Windows, `openpty` on
//! macOS. It is the only way a single foreground command can be interrupted
//! — the terminal turns the ETX byte into SIGINT / a console Ctrl+C event
//! that reaches the foreground job only, so the interpreter survives — and
//! the same channel carries real interactive programs. Linux sessions stay
//! on pipes: there a confined command is placed by the holder/runner
//! protocol (`linux.rs`), which has no channel for a terminal yet.

// Both terminal backends are operating-system calls: pipes and
// pseudo-consoles on Windows, openpty and termios on macOS.
#![allow(unsafe_code)]

use std::fs::File;
use std::io::Write;
use std::path::Path;

use super::ShellKind;

/// What a terminal hands a session: the end to type on and the end that
/// shows everything the terminal displays.
pub type PtyEnds = (
    Box<dyn std::io::Write + Send>,
    Box<dyn std::io::Read + Send>,
);

/// The host side of the terminal a session's interpreter is attached to.
/// `input` is what is typed on the terminal; `output` is everything the
/// terminal shows. Kept for the session's whole life — dropping it hangs
/// the terminal up.
pub struct Pty {
    input: File,
    output: File,
    /// Windows only: the pseudo-console. Closing it on drop releases every
    /// process still attached.
    #[cfg(windows)]
    console: windows_sys::Win32::System::Console::HPCON,
}

impl Pty {
    /// Fresh ends for the session to hold: writing to the first is typing
    /// on the terminal, reading the second is everything it shows.
    pub fn ends(&self) -> Result<PtyEnds, String> {
        Ok((
            Box::new(self.input.try_clone().map_err(|error| error.to_string())?),
            Box::new(self.output.try_clone().map_err(|error| error.to_string())?),
        ))
    }

    /// The interrupt keypress: a unix line discipline turns ETX into SIGINT
    /// for the foreground job, ConPTY turns it into the console's Ctrl+C
    /// event. The interpreter is not the foreground job, so it survives.
    pub fn interrupt(&self) -> std::io::Result<()> {
        (&self.input).write_all(&[0x03])
    }

    /// Kills the terminal's foreground job, which lives in a process group
    /// of its own and would otherwise outlive the interpreter's group. Used
    /// when the whole session is ended anyway.
    #[cfg(unix)]
    pub fn kill_foreground(&self) {
        use std::os::unix::io::AsRawFd;
        // SAFETY: tcgetpgrp on a live master names the foreground process
        // group; a positive answer is signalled as a group (negative pid).
        // A hung-up terminal or a gone group simply fails the call.
        unsafe {
            let group = libc::tcgetpgrp(self.input.as_raw_fd());
            if group > 0 {
                libc::kill(-group, libc::SIGKILL);
            }
        }
    }
}

#[cfg(windows)]
impl Drop for Pty {
    fn drop(&mut self) {
        // SAFETY: the console handle is owned here and closed exactly once.
        unsafe { windows_sys::Win32::System::Console::ClosePseudoConsole(self.console) }
    }
}

/// A process attached to a ConPTY console: created suspended by a direct
/// `CreateProcessW` call (the pseudo-console attribute needs
/// `STARTUPINFOEXW`, which `std::process::Command` cannot express), confined
/// with the same job and low-integrity label as every command, then resumed.
#[cfg(windows)]
pub struct PtyProcess {
    pid: u32,
    process: std::os::windows::io::OwnedHandle,
    /// The main thread's handle: kept only so it is closed, never waited on.
    _thread: std::os::windows::io::OwnedHandle,
    job: Option<crate::job::Job>,
    contained: bool,
}

#[cfg(windows)]
impl PtyProcess {
    pub fn id(&self) -> u32 {
        self.pid
    }

    /// Blocks until the interpreter ends and returns its exit code.
    pub fn wait_blocking(&self) -> std::io::Result<i32> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::Threading::INFINITE;
        use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
        // SAFETY: the process handle is owned here and valid for the calls.
        unsafe {
            WaitForSingleObject(self.process.as_raw_handle() as _, INFINITE);
            let mut code = 0;
            if GetExitCodeProcess(self.process.as_raw_handle() as _, &mut code) == 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(code as i32)
        }
    }

    /// The interpreter's exit code once it has ended, else None.
    pub fn try_wait(&self) -> std::io::Result<Option<i32>> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
        use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
        // SAFETY: the process handle is owned here and valid for the calls.
        unsafe {
            if WaitForSingleObject(self.process.as_raw_handle() as _, 0) != WAIT_OBJECT_0 {
                return Ok(None);
            }
            let mut code = 0;
            if GetExitCodeProcess(self.process.as_raw_handle() as _, &mut code) == 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(Some(code as i32))
        }
    }

    /// Stops the interpreter and everything it started, and reaps it: the
    /// job's kill-on-close when confined, else a taskkill tree kill plus a
    /// direct terminate on the root.
    pub fn stop(&mut self) {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::Threading::INFINITE;
        use windows_sys::Win32::System::Threading::{TerminateProcess, WaitForSingleObject};
        match &self.job {
            Some(job) if self.contained => job.terminate(),
            _ => {
                super::spawn::kill_pid(self.pid);
                // SAFETY: the handle is owned; terminating an already dead
                // process is a harmless failure.
                unsafe {
                    TerminateProcess(self.process.as_raw_handle() as _, 1);
                }
            }
        }
        // SAFETY: blocks until the kernel reports the process gone.
        unsafe {
            WaitForSingleObject(self.process.as_raw_handle() as _, INFINITE);
        }
    }
}

/// Starts the session's interpreter on a fresh ConPTY console, suspended and
/// not yet confined. Confinement is the caller's job — the same job object,
/// integrity label and resume step `start_plain` performs — so this returns
/// the handles it needs.
#[cfg(windows)]
pub(super) fn open(
    root: &Path,
    kind: ShellKind,
    environment: &[(String, String)],
) -> Result<(Pty, PtyProcess), String> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::Console::{CreatePseudoConsole, COORD, HPCON};
    use windows_sys::Win32::System::Pipes::CreatePipe;
    use windows_sys::Win32::System::Threading::*;

    // SAFETY: every raw handle created below is checked, and is either moved
    // into a File/OwnedHandle that closes it or closed on the error paths.
    // The attribute list points at `console`, which outlives the spawn call
    // on this stack frame; the environment block is a live Vec<u16>.
    unsafe {
        let mut console_in_read: HANDLE = std::ptr::null_mut();
        let mut our_input: HANDLE = std::ptr::null_mut();
        if CreatePipe(&mut console_in_read, &mut our_input, std::ptr::null(), 0) == 0 {
            return Err("the terminal's input pipe could not be opened".into());
        }
        let mut our_output: HANDLE = std::ptr::null_mut();
        let mut console_out_write: HANDLE = std::ptr::null_mut();
        if CreatePipe(&mut our_output, &mut console_out_write, std::ptr::null(), 0) == 0 {
            CloseHandle(console_in_read);
            CloseHandle(our_input);
            return Err("the terminal's output pipe could not be opened".into());
        }
        let mut console: HPCON = 0;
        let size = COORD { X: 120, Y: 40 };
        let created =
            CreatePseudoConsole(size, console_in_read, console_out_write, 0, &mut console);
        // The pseudo-console holds its own copies of the wiring ends.
        CloseHandle(console_in_read);
        CloseHandle(console_out_write);
        if created != 0 {
            CloseHandle(our_input);
            CloseHandle(our_output);
            return Err(format!(
                "a pseudo-console could not be created ({created:#010x})"
            ));
        }
        let clean_up = |console: HPCON| {
            windows_sys::Win32::System::Console::ClosePseudoConsole(console);
            CloseHandle(our_input);
            CloseHandle(our_output);
        };

        let command = match kind {
            ShellKind::Pwsh => "pwsh.exe -NoLogo -NoProfile -",
            _ => "cmd.exe /Q",
        };
        let mut line: Vec<u16> = command.encode_utf16().chain(std::iter::once(0)).collect();
        let cwd: Vec<u16> = root
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut block = environment_block(environment);

        // The pseudo-console is handed to the new process through a
        // proc-thread attribute, which needs an attribute list sized by a
        // first (failing) query.
        let mut size = 0usize;
        let _ = InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut size);
        let mut storage = vec![0u8; size];
        let list = storage.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;
        if InitializeProcThreadAttributeList(list, 1, 0, &mut size) == 0 {
            clean_up(console);
            return Err(format!(
                "the process attributes could not be prepared ({})",
                std::io::Error::last_os_error()
            ));
        }
        let attached = UpdateProcThreadAttribute(
            list,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
            console as *const core::ffi::c_void,
            size_of::<HPCON>(),
            std::ptr::null_mut(),
            std::ptr::null(),
        );
        if attached == 0 {
            DeleteProcThreadAttributeList(list);
            clean_up(console);
            return Err(format!(
                "the pseudo-console could not be attached to the new process ({})",
                std::io::Error::last_os_error()
            ));
        }
        let mut startup: STARTUPINFOEXW = std::mem::zeroed();
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        startup.lpAttributeList = list;
        // The console supplies the child's standard handles; flagging
        // STARTF_USESTDHANDLES with them all null keeps this process's
        // console handles from leaking in.
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        let mut information: PROCESS_INFORMATION = std::mem::zeroed();
        const CREATE_SUSPENDED: u32 = 0x4;
        const CREATE_UNICODE_ENVIRONMENT: u32 = 0x400;
        // The interpreter always starts suspended and confined below: nothing
        // a process environment carries may switch the sandbox off while the
        // approval record still reads confined.
        let spawn_flags =
            EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT;
        let spawned = CreateProcessW(
            std::ptr::null(),
            line.as_mut_ptr(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            0,
            spawn_flags,
            block.as_mut_ptr() as *const core::ffi::c_void,
            cwd.as_ptr(),
            &startup.StartupInfo,
            &mut information,
        );
        DeleteProcThreadAttributeList(list);
        if spawned == 0 {
            let error = std::io::Error::last_os_error();
            clean_up(console);
            return Err(format!(
                "the session's interpreter could not be started ({error})"
            ));
        }
        let pid = information.dwProcessId;
        let process =
            OwnedHandle::from_raw_handle(information.hProcess as std::os::windows::io::RawHandle);
        let thread =
            OwnedHandle::from_raw_handle(information.hThread as std::os::windows::io::RawHandle);

        // Confine exactly like start_plain: label the workspace (and the
        // linked directories) for low-integrity writes, drop the new process
        // to low integrity and put it in the kill-on-close job — all before
        // its first instruction runs.
        let (job, contained) = {
            let job = crate::job::Job::new();
            let contained = job
                .as_ref()
                .is_some_and(|job| job.adopt_process(process.as_raw_handle() as HANDLE));
            let confined = super::spawn::label_low(root)
                && crate::job::lower_integrity_process(process.as_raw_handle() as HANDLE);
            for dir in super::linked(root) {
                let _ = super::spawn::label_low(&dir);
            }
            if !confined {
                TerminateProcess(process.as_raw_handle() as _, 1);
                clean_up(console);
                return Err(
                    "the session could not be confined to the workspace, so it was not started"
                        .into(),
                );
            }
            crate::job::resume_pid(pid);
            (job, contained)
        };
        Ok((
            Pty {
                input: File::from_raw_handle(our_input as std::os::windows::io::RawHandle),
                output: File::from_raw_handle(our_output as std::os::windows::io::RawHandle),
                console,
            },
            PtyProcess {
                pid,
                process,
                _thread: thread,
                job,
                contained,
            },
        ))
    }
}

/// A Windows process's environment block: `NAME=value` wide strings, an
/// extra NUL at the end. The block starts from the confined base — never the
/// core's own environment, which carries the host's keys and tokens — and
/// overrides replace entries case-insensitively, the way the environment behaves.
#[cfg(windows)]
fn environment_block(overrides: &[(String, String)]) -> Vec<u16> {
    let mut merged: std::collections::BTreeMap<String, (String, String)> =
        std::collections::BTreeMap::new();
    for (name, value) in super::base_environment() {
        merged.insert(name.to_uppercase(), (name, value));
    }
    for (name, value) in overrides {
        merged.insert(name.to_uppercase(), (name.clone(), value.clone()));
    }
    let mut block = Vec::new();
    for (name, value) in merged.values() {
        block.extend(format!("{name}={value}").encode_utf16());
        block.push(0);
    }
    block.push(0);
    block
}

/// Starts the session's interpreter attached to a fresh `openpty` pair,
/// under the same seatbelt profile every command gets. The child makes
/// itself a session leader with the slave as its controlling terminal, so
/// job control works and an interrupt reaches only the foreground job.
#[cfg(target_os = "macos")]
pub(super) fn open(
    root: &Path,
    kind: ShellKind,
    isolate_network: bool,
    environment: &[(String, String)],
) -> Result<(Pty, std::process::Child), String> {
    use std::os::unix::io::FromRawFd;
    use std::os::unix::process::CommandExt;
    use std::process::{Child, Command, Stdio};

    let text = match kind {
        ShellKind::Pwsh => "exec pwsh -NoLogo -NoProfile -",
        _ => "exec sh",
    };
    const SANDBOX: &str = "/usr/bin/sandbox-exec";
    let mut command = if Path::new(SANDBOX).exists() {
        let mut command = Command::new(SANDBOX);
        command
            .arg("-p")
            .arg(super::spawn::write_profile(root, isolate_network))
            .arg("/bin/sh");
        command
    } else {
        Command::new("sh")
    };
    // Nothing of the core's own environment: keys and tokens must never reach
    // a session. What the session means to set is applied on top.
    super::scrub_environment(&mut command);
    command.arg("-c").arg(text).current_dir(root);
    for (name, value) in environment {
        command.env(name, value);
    }

    let mut master = -1;
    let mut slave = -1;
    let mut size = libc::winsize {
        ws_col: 120,
        ws_row: 40,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: all pointers name live locals; the winsize is initialized.
    if unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut size,
        )
    } != 0
    {
        return Err(format!(
            "a pseudo-terminal could not be opened: {}",
            std::io::Error::last_os_error()
        ));
    }
    // SAFETY: `slave` is an open fd owned here; the File takes it over.
    let slave = unsafe { File::from_raw_fd(slave) };
    // SAFETY: `master` is still an open raw fd while the slave is set up;
    // it is closed by hand on every failure before the File takes it over.
    let close_master = |_: &String| unsafe {
        libc::close(master);
    };
    let try_clone = || slave.try_clone().map_err(|error| error.to_string());
    let stdin = try_clone().inspect_err(close_master)?;
    let stdout = try_clone().inspect_err(close_master)?;
    command
        .stdin(Stdio::from(stdin))
        .stdout(Stdio::from(stdout))
        .stderr(Stdio::from(slave));
    // SAFETY: runs in the forked child between the stdio dup and exec:
    // becomes a session leader and takes the slave on fd 0 as the
    // controlling terminal. Nothing here touches shared memory.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY as u64, 0) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child: Child = command.spawn().map_err(|error| {
        // SAFETY: `master` is still a raw fd here; the File is only made
        // after a successful spawn.
        unsafe {
            libc::close(master);
        }
        error.to_string()
    })?;
    // SAFETY: `master` is an open fd owned here; the File takes it over.
    let master = unsafe { File::from_raw_fd(master) };
    let output = master.try_clone().map_err(|error| error.to_string())?;
    Ok((
        Pty {
            input: master,
            output,
        },
        child,
    ))
}

/// Linux keeps sessions on pipes: a confined command is placed by the
/// holder/runner protocol (`linux.rs`), which has no channel for a
/// terminal. Falling back to an unconfined `openpty` spawn is not an option.
#[cfg(all(unix, not(target_os = "macos")))]
pub(super) fn open(
    _root: &Path,
    _kind: ShellKind,
    _isolate_network: bool,
    _environment: &[(String, String)],
) -> Result<(Pty, std::process::Child), String> {
    Err("a pseudo-terminal session is not implemented on this platform".into())
}
