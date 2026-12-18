//! A Windows job object: a container the operating system uses to track a
//! process and everything it starts, so the whole group can be ended at once
//! and is ended automatically if this program exits.
#![allow(unsafe_code)]

use std::os::windows::io::AsRawHandle;
use std::process::Child;

use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE};
use windows_sys::Win32::Security::Authorization::ConvertStringSidToSidW;
use windows_sys::Win32::Security::{
    SetTokenInformation, TokenIntegrityLevel, SID_AND_ATTRIBUTES, TOKEN_ADJUST_DEFAULT,
    TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicUIRestrictions,
    JobObjectExtendedLimitInformation, SetInformationJobObject, TerminateJobObject,
    JOBOBJECT_BASIC_UI_RESTRICTIONS, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_UILIMIT_DESKTOP,
    JOB_OBJECT_UILIMIT_DISPLAYSETTINGS, JOB_OBJECT_UILIMIT_EXITWINDOWS,
    JOB_OBJECT_UILIMIT_GLOBALATOMS, JOB_OBJECT_UILIMIT_HANDLES, JOB_OBJECT_UILIMIT_READCLIPBOARD,
    JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS, JOB_OBJECT_UILIMIT_WRITECLIPBOARD,
};
use windows_sys::Win32::System::Threading::{
    OpenProcessToken, OpenThread, ResumeThread, THREAD_SUSPEND_RESUME,
};

pub struct Job(HANDLE);

// SAFETY: a job object handle is a kernel handle usable from any thread; the
// value only closes it, once, when dropped. Language servers are kept by a
// manager whose idle reaper runs on its own thread.
unsafe impl Send for Job {}

impl Job {
    /// `None` when the system refuses; the caller then falls back to ending the process tree by id.
    pub fn new() -> Option<Self> {
        // SAFETY: null arguments ask for an unnamed job with default security; the result is checked.
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return None;
        }
        let job = Self(handle);

        // SAFETY: the structure is plain data for which all-zero is a valid value.
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: the pointer and size describe `limits`, which outlives the call.
        let applied = unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                std::ptr::from_ref(&limits).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if applied == 0 {
            return None;
        }

        // Keeps a command away from the clipboard, the desktop, display and system settings, and logging the user out.
        let ui = JOBOBJECT_BASIC_UI_RESTRICTIONS {
            UIRestrictionsClass: JOB_OBJECT_UILIMIT_DESKTOP
                | JOB_OBJECT_UILIMIT_DISPLAYSETTINGS
                | JOB_OBJECT_UILIMIT_EXITWINDOWS
                | JOB_OBJECT_UILIMIT_GLOBALATOMS
                | JOB_OBJECT_UILIMIT_HANDLES
                | JOB_OBJECT_UILIMIT_READCLIPBOARD
                | JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS
                | JOB_OBJECT_UILIMIT_WRITECLIPBOARD,
        };
        // SAFETY: as above. A refusal here only loses the extra restriction, so the result is not checked.
        unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectBasicUIRestrictions,
                std::ptr::from_ref(&ui).cast(),
                size_of::<JOBOBJECT_BASIC_UI_RESTRICTIONS>() as u32,
            );
        }
        Some(job)
    }

    /// Puts the process, and whatever it starts from now on, into the job.
    pub fn adopt(&self, child: &Child) -> bool {
        self.adopt_process(child.as_raw_handle() as HANDLE)
    }

    /// As `adopt`, for a process whose handle is not a `std` `Child` (the
    /// pseudo-console spawn is hand-rolled).
    pub fn adopt_process(&self, process: HANDLE) -> bool {
        // SAFETY: both handles are open and owned for the duration of the call.
        unsafe { AssignProcessToJobObject(self.0, process) != 0 }
    }

    /// Ends every process in the job.
    pub fn terminate(&self) {
        // SAFETY: the handle is open; ending an already empty job is harmless.
        unsafe {
            TerminateJobObject(self.0, 1);
        }
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        // SAFETY: the handle was created by this value and is closed exactly once. Closing it ends any process still inside.
        unsafe {
            CloseHandle(self.0);
        }
    }
}

const SE_GROUP_INTEGRITY: u32 = 0x20;

/// Drops a process that has not started running yet to low integrity. From
/// then on it, and everything it starts, cannot write to ordinary files,
/// which carry medium integrity; only places labelled low accept its writes.
pub fn lower_integrity(child: &Child) -> bool {
    lower_integrity_process(child.as_raw_handle() as HANDLE)
}

/// As `lower_integrity`, for a process whose handle is not a `std` `Child`.
pub fn lower_integrity_process(process: HANDLE) -> bool {
    let sid_text: Vec<u16> = "S-1-16-4096\0".encode_utf16().collect();
    let mut sid = std::ptr::null_mut();
    let mut token: HANDLE = std::ptr::null_mut();
    // SAFETY: every pointer refers to a live local; each handle and allocation obtained is released below.
    unsafe {
        if ConvertStringSidToSidW(sid_text.as_ptr(), &mut sid) == 0 {
            return false;
        }
        let opened = OpenProcessToken(process, TOKEN_ADJUST_DEFAULT | TOKEN_QUERY, &mut token);
        let mut lowered = false;
        if opened != 0 {
            let label = TOKEN_MANDATORY_LABEL {
                Label: SID_AND_ATTRIBUTES {
                    Sid: sid,
                    Attributes: SE_GROUP_INTEGRITY,
                },
            };
            lowered = SetTokenInformation(
                token,
                TokenIntegrityLevel,
                std::ptr::from_ref(&label).cast(),
                size_of::<TOKEN_MANDATORY_LABEL>() as u32,
            ) != 0;
            CloseHandle(token);
        }
        LocalFree(sid);
        lowered
    }
}

/// Lets a process created suspended start running.
pub fn resume(child: &Child) {
    resume_pid(child.id());
}

/// As `resume`, for a process identified only by id (the pseudo-console spawn
/// is hand-rolled and keeps no `std` `Child`).
pub fn resume_pid(pid: u32) {
    // SAFETY: the snapshot and thread handles are checked before use and closed; the entry is plain data sized as required.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if snapshot.is_null() || snapshot as isize == -1 {
            return;
        }
        let mut entry: THREADENTRY32 = std::mem::zeroed();
        entry.dwSize = size_of::<THREADENTRY32>() as u32;
        let mut more = Thread32First(snapshot, &mut entry) != 0;
        while more {
            if entry.th32OwnerProcessID == pid {
                let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                if !thread.is_null() {
                    ResumeThread(thread);
                    CloseHandle(thread);
                }
            }
            more = Thread32Next(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
    }
}
