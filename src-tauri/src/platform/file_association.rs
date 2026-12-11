use std::{
    ffi::c_void,
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    ptr,
};

type CfObject = *const c_void;

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFURLCreateFromFileSystemRepresentation(
        allocator: CfObject,
        bytes: *const u8,
        length: isize,
        is_directory: u8,
    ) -> CfObject;
    fn CFURLGetFileSystemRepresentation(
        url: CfObject,
        resolve: u8,
        buffer: *mut u8,
        max_length: isize,
    ) -> u8;
    fn CFBundleCreate(allocator: CfObject, url: CfObject) -> CfObject;
    fn CFBundleGetIdentifier(bundle: CfObject) -> CfObject;
    fn CFStringGetCString(
        string: CfObject,
        buffer: *mut u8,
        max_length: isize,
        encoding: u32,
    ) -> u8;
    fn CFRelease(object: CfObject);
}

#[link(name = "CoreServices", kind = "framework")]
extern "C" {
    fn LSCopyDefaultApplicationURLForURL(
        url: CfObject,
        roles: u32,
        error: *mut CfObject,
    ) -> CfObject;
}

struct Owned(CfObject);

impl Owned {
    fn present(value: CfObject) -> Option<Self> {
        if value.is_null() {
            None
        } else {
            Some(Self(value))
        }
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        // Each object here was returned by a Create or Copy function.
        unsafe { CFRelease(self.0) }
    }
}

fn accepts_file_handler(identifier: &str) -> bool {
    // Avoid recursive opens and applications whose primary action launches,
    // installs, unpacks, or runs a file instead of viewing it.
    let identifier = identifier.to_ascii_lowercase();
    !identifier.starts_with("io.myersguo.typo")
        && !matches!(
            identifier.as_str(),
            "com.apple.terminal"
                | "com.googlecode.iterm2"
                | "com.apple.automator"
                | "com.apple.shortcuts"
                | "com.apple.scripteditor2"
                | "com.apple.installer"
                | "com.apple.diskimagemounter"
                | "com.apple.archiveutility"
        )
}

pub(super) fn default_file_app(path: &Path) -> Option<PathBuf> {
    let bytes = path.as_os_str().as_bytes();
    let mut bundle_id = [0; 256];
    let mut target_path = [0; 4096];
    // The inputs are length-checked bytes and writable fixed-size buffers.
    // CoreFoundation owns borrowed identifiers until their bundle drops.
    unsafe {
        let url = Owned::present(CFURLCreateFromFileSystemRepresentation(
            ptr::null(),
            bytes.as_ptr(),
            bytes.len().try_into().ok()?,
            0,
        ))?;
        const VIEWER_OR_EDITOR: u32 = 0x0000_0002 | 0x0000_0004;
        let target = Owned::present(LSCopyDefaultApplicationURLForURL(
            url.0,
            VIEWER_OR_EDITOR,
            ptr::null_mut(),
        ))?;
        let bundle = Owned::present(CFBundleCreate(ptr::null(), target.0))?;
        let identifier = CFBundleGetIdentifier(bundle.0);
        const UTF8: u32 = 0x0800_0100;
        if identifier.is_null()
            || CFStringGetCString(
                identifier,
                bundle_id.as_mut_ptr(),
                bundle_id.len() as isize,
                UTF8,
            ) == 0
            || CFURLGetFileSystemRepresentation(
                target.0,
                1,
                target_path.as_mut_ptr(),
                target_path.len() as isize,
            ) == 0
        {
            return None;
        }
    }
    let end = bundle_id.iter().position(|&byte| byte == 0)?;
    let identifier = std::str::from_utf8(&bundle_id[..end]).ok()?;
    let end = target_path.iter().position(|&byte| byte == 0)?;
    let target = PathBuf::from(std::ffi::OsStr::from_bytes(&target_path[..end]));
    if !target.is_absolute() || !accepts_file_handler(identifier) {
        return None;
    }
    if std::env::current_exe().is_ok_and(|executable| executable.starts_with(&target)) {
        return None;
    }
    Some(target)
}
