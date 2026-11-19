//! Workflow exits: the commands that hand assets OFF to the rest of the
//! pipeline — dropping folders in to become roots, copying decoded pixels to
//! the clipboard, and launching a user-registered external editor. (Drag-OUT
//! itself lives in `tauri-plugin-drag`; only its registration is in lib.rs.)

use std::path::Path;

/// Keep only the paths that are directories — the gate behind
/// drop-to-add-root. A drop can mix files and folders (or be a stray file
/// drag); only real directories may become library roots, and the frontend
/// silently ignores the rest.
///
/// `async` for the same reason as `show_in_explorer`: `is_dir()` is a
/// blocking stat that can hang on an offline network share, and a sync
/// command would freeze the UI for the duration.
#[tauri::command]
pub async fn filter_dirs(paths: Vec<String>) -> Vec<String> {
    paths
        .into_iter()
        .filter(|p| Path::new(p).is_dir())
        .collect()
}

/// Decode `path` to full-resolution RGBA8 and put it on the OS clipboard, so
/// a DDS/TGA/EXR pastes straight into any editor without an export step.
///
/// Reuses the preview pipeline's decode (`thumbs::decode_image` +
/// `thumbs::to_ldr`): HDR/EXR arrive tone-mapped exactly like the preview
/// panel shows them — a float image cannot go on the clipboard anyway, and
/// matching what the user is looking at is the point. Same consent gate as
/// `preview://`: only files inside a scanned root are read.
///
/// `async` keeps the multi-hundred-ms decode of a 4K source off the main
/// thread (repo convention for disk/CPU-heavy commands).
#[tauri::command]
pub async fn copy_image_to_clipboard(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let p = std::path::PathBuf::from(&path);
    if !crate::scanner::is_within_roots(&app, &p) {
        return Err(format!("refused out-of-scope read: {path}"));
    }
    // None = full-res: the clipboard copy should be the real pixels, not a
    // thumbnail-sized embedded preview.
    let img = crate::thumbs::decode_image(&p, None).map_err(|e| format!("decode {path}: {e}"))?;
    let img = crate::thumbs::to_ldr(img);
    let rgba = img.to_rgba8();
    let (width, height) = rgba.dimensions();
    // A fresh Clipboard per call, dropped right after: arboard holds the OS
    // clipboard open for the handle's lifetime, and copies are rare one-shots.
    let mut clipboard = arboard::Clipboard::new().map_err(|e| format!("clipboard: {e}"))?;
    clipboard
        .set_image(arboard::ImageData {
            width: width as usize,
            height: height as usize,
            bytes: std::borrow::Cow::Owned(rgba.into_raw()),
        })
        .map_err(|e| format!("clipboard image write: {e}"))?;
    Ok(())
}

/// Put RGBA pixels the webview produced (the current video frame) on the OS
/// clipboard. Goes through arboard like `copy_image_to_clipboard` rather than
/// `navigator.clipboard.write`: the webview's async clipboard refuses image
/// writes unless the document holds focus and the permission prompt was
/// answered, which a click on a toolbar button inside a custom-chrome window
/// does not reliably satisfy. Wire format: `[u32 w LE][u32 h LE][w*h*4 RGBA]`.
#[tauri::command]
pub fn copy_rgba_to_clipboard(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let body = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.as_slice(),
        tauri::ipc::InvokeBody::Json(_) => {
            return Err("copy_rgba_to_clipboard expects a raw body".into())
        }
    };
    if body.len() < 8 {
        return Err("copy_rgba_to_clipboard: truncated header".into());
    }
    let width = u32::from_le_bytes([body[0], body[1], body[2], body[3]]) as usize;
    let height = u32::from_le_bytes([body[4], body[5], body[6], body[7]]) as usize;
    let rgba = &body[8..];
    if width == 0 || height == 0 || rgba.len() != width * height * 4 {
        return Err("rgba length does not match dimensions".into());
    }
    let mut clipboard = arboard::Clipboard::new().map_err(|e| format!("clipboard: {e}"))?;
    clipboard
        .set_image(arboard::ImageData {
            width,
            height,
            bytes: std::borrow::Cow::Borrowed(rgba),
        })
        .map_err(|e| format!("clipboard image write: {e}"))
}

/// Write bytes the webview produced (a video frame saved as PNG) to a path the
/// user picked in the native save dialog. Raw-body command, like
/// `model_thumb_store`, so a multi-MB PNG never becomes a JSON number array.
/// Wire format: `[u32 path_len LE][path utf8][bytes]`.
#[tauri::command]
pub fn save_bytes(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let body = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.as_slice(),
        tauri::ipc::InvokeBody::Json(_) => return Err("save_bytes expects a raw body".into()),
    };
    if body.len() < 4 {
        return Err("save_bytes: truncated header".into());
    }
    let path_len = u32::from_le_bytes([body[0], body[1], body[2], body[3]]) as usize;
    let rest = &body[4..];
    if rest.len() < path_len {
        return Err("save_bytes: truncated path".into());
    }
    let (path, data) = rest.split_at(path_len);
    let path = std::str::from_utf8(path).map_err(|_| "save_bytes: bad path utf8")?;
    std::fs::write(path, data).map_err(|e| format!("write {path}: {e}"))
}

/// Copy library files into `dest` — the MCP `copy_to_folder` tool (an agent
/// importing picked assets into a game project). Deliberately narrow:
///   * every source must sit inside a scanned root (the usual consent gate);
///   * `dest` must already be a directory — nothing is created above it;
///   * an existing file is NEVER overwritten: it is reported as skipped.
/// Returns `(copied destination paths, skipped file names)`.
#[tauri::command]
pub async fn copy_files(
    app: tauri::AppHandle,
    paths: Vec<String>,
    dest: String,
) -> Result<(Vec<String>, Vec<String>), String> {
    let dest_dir = Path::new(&dest);
    if !dest_dir.is_dir() {
        return Err(format!("destination is not an existing folder: {dest}"));
    }
    let mut copied = Vec::new();
    let mut skipped = Vec::new();
    for src in &paths {
        let p = Path::new(src);
        if !crate::scanner::is_within_roots(&app, p) {
            return Err(format!("refused out-of-scope read: {src}"));
        }
        let Some(name) = p.file_name() else {
            return Err(format!("not a file path: {src}"));
        };
        let target = dest_dir.join(name);
        if target.exists() {
            skipped.push(name.to_string_lossy().into_owned());
            continue;
        }
        std::fs::copy(p, &target).map_err(|e| format!("copy {src}: {e}"))?;
        copied.push(target.to_string_lossy().into_owned());
    }
    Ok((copied, skipped))
}

/// Launch a user-registered external app with `path` as its one argument —
/// the "Open with <name>" context action. Spawn-and-forget like
/// `show_in_explorer`: the child is never waited on (an editor session can
/// outlive this process), so only the spawn itself can fail.
#[tauri::command]
pub async fn open_with(exe: String, path: String) -> Result<(), String> {
    if !Path::new(&path).exists() {
        return Err(format!("path does not exist: {path}"));
    }
    // Plain per-argument quoting (no raw_arg): unlike explorer.exe, normal
    // programs parse argv conventionally, so std's quoting is correct.
    std::process::Command::new(&exe)
        .arg(&path)
        .spawn()
        .map_err(|e| format!("failed to launch {exe}: {e}"))?;
    Ok(())
}
