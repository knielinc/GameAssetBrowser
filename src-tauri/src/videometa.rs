//! Header-only video probing: duration and pixel size for every scanned clip,
//! without decoding a frame and without a media library.
//!
//! WHY this exists next to the webview's poster grab (which also learns both):
//! the grab only runs for cells that have been on screen, so on a fresh library
//! "sort by length" and the duration/resolution facets were working from
//! whatever the user happened to have scrolled past. This probe covers the
//! whole library right after the scan, the way `metadata.rs` does for audio.
//!
//! Three container families are read, each by a few dozen lines that touch only
//! the header structures:
//!   * ISO BMFF (mp4/m4v/mov): `moov/mvhd` for the duration, the first `tkhd`
//!     with a non-zero size for the dimensions;
//!   * Matroska (mkv/webm): `Segment/Info` (TimecodeScale, Duration) and the
//!     first `Tracks/TrackEntry/Video` (PixelWidth, PixelHeight);
//!   * AVI: the `avih` main header.
//! Anything else (mpg, ogv) reports nothing and is filled in by the poster grab.
//!
//! Also here: the optional `ffmpeg` poster fallback for clips the webview's
//! media stack cannot decode (HEVC, ProRes, most AVI codecs).

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter};

use crate::scanner;
use crate::types::{events, VideoMetaBatch};

/// `(seconds, width, height)`; 0 = unknown for any field.
pub type VideoFacts = (f32, u32, u32);

const FLUSH_INTERVAL: Duration = Duration::from_millis(250);
/// A `moov` larger than this is not a header we want to hold in RAM.
const MAX_MOOV: u64 = 64 * 1024 * 1024;
/// Matroska keeps Info and Tracks ahead of the first Cluster; this much of the
/// file head is plenty, and bounds the read on a multi-GB capture.
const MKV_HEAD: usize = 2 * 1024 * 1024;

/// Probe every `(id, path)` and emit batched `meta:video` events. Runs on its
/// own thread (see scanner::spawn_probes); goes quiet as soon as the scan
/// generation moves past `gen`. Sequential on purpose: each probe is a couple
/// of small reads, and a pool would only fight the audio and texture probes
/// for the disk.
pub fn probe_video_meta(app: AppHandle, entries: Vec<(u32, String)>, gen: u32) {
    let mut buf: Vec<(u32, f32, u32, u32)> = Vec::new();
    let mut last = Instant::now();
    let flush = |buf: &mut Vec<(u32, f32, u32, u32)>| {
        if buf.is_empty() {
            return;
        }
        let entries = std::mem::take(buf);
        if let Err(e) = app.emit(events::META_VIDEO, VideoMetaBatch { gen, entries }) {
            eprintln!("[videometa] failed to emit meta:video: {e}");
        }
    };
    for (id, path) in entries {
        if scanner::current_generation(&app) != gen {
            return;
        }
        if let Some((s, w, h)) = probe(Path::new(&path)) {
            buf.push((id, s, w, h));
        }
        if last.elapsed() >= FLUSH_INTERVAL {
            flush(&mut buf);
            last = Instant::now();
        }
    }
    if scanner::current_generation(&app) == gen {
        flush(&mut buf);
    }
}

/// Probe one file by extension. `None` when nothing at all could be learned.
pub fn probe(path: &Path) -> Option<VideoFacts> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    let mut f = File::open(path).ok()?;
    let facts = match ext.as_str() {
        "mp4" | "m4v" | "mov" => probe_mp4(&mut f)?,
        "mkv" | "webm" => {
            let mut head = Vec::new();
            f.by_ref().take(MKV_HEAD as u64).read_to_end(&mut head).ok()?;
            probe_mkv(&head)?
        }
        "avi" => {
            let mut head = vec![0u8; 4096];
            let n = f.read(&mut head).ok()?;
            probe_avi(&head[..n])?
        }
        _ => return None,
    };
    if facts.0 <= 0.0 && facts.1 == 0 {
        return None;
    }
    Some(facts)
}

// ---- ISO BMFF --------------------------------------------------------------

fn be32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(b.get(at..at + 4)?.try_into().ok()?))
}
fn be64(b: &[u8], at: usize) -> Option<u64> {
    Some(u64::from_be_bytes(b.get(at..at + 8)?.try_into().ok()?))
}

/// Walk the top-level boxes by seeking (never reading `mdat`) until `moov`,
/// then parse it from memory.
fn probe_mp4<R: Read + Seek>(f: &mut R) -> Option<VideoFacts> {
    let total = f.seek(SeekFrom::End(0)).ok()?;
    let mut pos = 0u64;
    while pos + 8 <= total {
        f.seek(SeekFrom::Start(pos)).ok()?;
        let mut hdr = [0u8; 16];
        f.read_exact(&mut hdr[..8]).ok()?;
        let mut size = u32::from_be_bytes(hdr[0..4].try_into().ok()?) as u64;
        let kind = [hdr[4], hdr[5], hdr[6], hdr[7]];
        let mut header_len = 8u64;
        if size == 1 {
            f.read_exact(&mut hdr[8..16]).ok()?;
            size = u64::from_be_bytes(hdr[8..16].try_into().ok()?);
            header_len = 16;
        } else if size == 0 {
            size = total - pos; // "to end of file"
        }
        if size < header_len {
            return None; // corrupt
        }
        if &kind == b"moov" {
            let body = size - header_len;
            if body > MAX_MOOV {
                return None;
            }
            let mut moov = vec![0u8; body as usize];
            f.read_exact(&mut moov).ok()?;
            return parse_moov(&moov);
        }
        pos = pos.checked_add(size)?;
    }
    None
}

/// Iterate the child boxes of `data`: `(type, body)`.
fn boxes(data: &[u8]) -> impl Iterator<Item = ([u8; 4], &[u8])> {
    let mut at = 0usize;
    std::iter::from_fn(move || {
        let size = be32(data, at)? as usize;
        let kind: [u8; 4] = data.get(at + 4..at + 8)?.try_into().ok()?;
        let (hdr, size) = if size == 1 {
            (16usize, be64(data, at + 8)? as usize)
        } else if size == 0 {
            (8usize, data.len() - at)
        } else {
            (8usize, size)
        };
        if size < hdr {
            return None;
        }
        let body = data.get(at + hdr..at.checked_add(size)?)?;
        at += size;
        Some((kind, body))
    })
}

fn parse_moov(moov: &[u8]) -> Option<VideoFacts> {
    let mut seconds = 0f32;
    let (mut w, mut h) = (0u32, 0u32);
    for (kind, body) in boxes(moov) {
        match &kind {
            b"mvhd" => {
                // version(1) flags(3), then v0: ctime4 mtime4 timescale4 dur4;
                // v1: ctime8 mtime8 timescale4 dur8.
                let (scale, dur) = if *body.first()? == 1 {
                    (be32(body, 20)?, be64(body, 24)?)
                } else {
                    (be32(body, 12)?, be32(body, 16)? as u64)
                };
                // All-ones means "unknown" (fragmented files).
                if scale > 0 && dur != u64::MAX && dur != u32::MAX as u64 {
                    seconds = (dur as f64 / scale as f64) as f32;
                }
            }
            b"trak" if w == 0 => {
                for (k, tkhd) in boxes(body) {
                    if &k != b"tkhd" || tkhd.len() < 8 {
                        continue;
                    }
                    // Width and height are the LAST two fields in both
                    // versions, as 16.16 fixed point. Audio tracks carry 0.
                    let tw = be32(tkhd, tkhd.len() - 8)? >> 16;
                    let th = be32(tkhd, tkhd.len() - 4)? >> 16;
                    if tw > 0 && th > 0 {
                        w = tw;
                        h = th;
                    }
                }
            }
            _ => {}
        }
    }
    Some((seconds, w, h))
}

// ---- Matroska --------------------------------------------------------------

/// Read an EBML element id (length marker kept) at `at`: `(id, bytes used)`.
fn ebml_id(b: &[u8], at: usize) -> Option<(u32, usize)> {
    let first = *b.get(at)?;
    let len = first.leading_zeros() as usize + 1;
    if len > 4 {
        return None;
    }
    let mut id = 0u32;
    for i in 0..len {
        id = (id << 8) | *b.get(at + i)? as u32;
    }
    Some((id, len))
}

/// Read an EBML data size (length marker stripped): `(size, bytes used)`.
/// `None` size = the "unknown length" encoding (all value bits set).
fn ebml_size(b: &[u8], at: usize) -> Option<(Option<u64>, usize)> {
    let first = *b.get(at)?;
    let len = first.leading_zeros() as usize + 1;
    if len > 8 {
        return None;
    }
    let mut v = (first as u64) & ((1u64 << (8 - len)) - 1);
    for i in 1..len {
        v = (v << 8) | *b.get(at + i)? as u64;
    }
    let unknown = v == (1u64 << (7 * len)) - 1;
    Some((if unknown { None } else { Some(v) }, len))
}

fn ebml_uint(b: &[u8]) -> u64 {
    b.iter().take(8).fold(0u64, |a, x| (a << 8) | *x as u64)
}

/// Iterate EBML children of `data`: `(id, body)`. An element running past the
/// buffer (the head read is bounded) yields the truncated body and then ends.
fn ebml_children(data: &[u8]) -> impl Iterator<Item = (u32, &[u8])> {
    let mut at = 0usize;
    std::iter::from_fn(move || {
        let (id, il) = ebml_id(data, at)?;
        let (size, sl) = ebml_size(data, at + il)?;
        let start = at + il + sl;
        let end = match size {
            Some(s) => start.checked_add(s as usize)?.min(data.len()),
            None => data.len(),
        };
        let body = data.get(start..end)?;
        at = end;
        Some((id, body))
    })
}

fn probe_mkv(head: &[u8]) -> Option<VideoFacts> {
    const SEGMENT: u32 = 0x1853_8067;
    const INFO: u32 = 0x1549_A966;
    const TRACKS: u32 = 0x1654_AE6B;
    const CLUSTER: u32 = 0x1F43_B675;
    let mut scale = 1_000_000u64; // ns per tick; the spec default
    let mut dur = 0f64;
    let (mut w, mut h) = (0u32, 0u32);
    for (id, seg) in ebml_children(head) {
        if id != SEGMENT {
            continue;
        }
        for (id, body) in ebml_children(seg) {
            match id {
                INFO => {
                    for (id, v) in ebml_children(body) {
                        match id {
                            0x2AD7B1 => scale = ebml_uint(v),
                            0x4489 => {
                                dur = match v.len() {
                                    4 => f32::from_be_bytes(v.try_into().ok()?) as f64,
                                    8 => f64::from_be_bytes(v.try_into().ok()?),
                                    _ => 0.0,
                                }
                            }
                            _ => {}
                        }
                    }
                }
                TRACKS => {
                    for (id, entry) in ebml_children(body) {
                        if id != 0xAE || w != 0 {
                            continue;
                        }
                        for (id, video) in ebml_children(entry) {
                            if id != 0xE0 {
                                continue;
                            }
                            for (id, v) in ebml_children(video) {
                                match id {
                                    0xB0 => w = ebml_uint(v) as u32,
                                    0xBA => h = ebml_uint(v) as u32,
                                    _ => {}
                                }
                            }
                        }
                    }
                }
                CLUSTER => break, // media data — headers are behind us
                _ => {}
            }
        }
        break;
    }
    let seconds = (dur * scale as f64 / 1e9) as f32;
    Some((seconds, w, h))
}

// ---- AVI -------------------------------------------------------------------

fn le32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

fn probe_avi(head: &[u8]) -> Option<VideoFacts> {
    if head.get(0..4)? != b"RIFF" || head.get(8..12)? != b"AVI " {
        return None;
    }
    let at = head.windows(4).position(|w| w == b"avih")? + 8; // past tag + size
    let usec_per_frame = le32(head, at)?;
    let frames = le32(head, at + 16)?;
    let w = le32(head, at + 32)?;
    let h = le32(head, at + 36)?;
    let seconds = (usec_per_frame as f64 * frames as f64 / 1e6) as f32;
    Some((seconds, w, h))
}

// ---- ffmpeg poster fallback ------------------------------------------------

/// One PNG poster frame via the user's own `ffmpeg`, for clips the webview's
/// media stack cannot decode. Returns the PNG bytes over binary IPC, or an
/// error when ffmpeg is not installed / cannot read the file — the cell then
/// keeps its icon. Nothing is bundled: this only ever runs a binary the user
/// already has on PATH. Same consent gate as every other read.
#[tauri::command]
pub async fn video_poster_ffmpeg(
    app: AppHandle,
    path: String,
    seconds: f32,
) -> Result<tauri::ipc::Response, String> {
    let p = std::path::PathBuf::from(&path);
    if !scanner::is_within_roots(&app, &p) {
        return Err("out of scope".into());
    }
    let mut cmd = std::process::Command::new("ffmpeg");
    cmd.args(["-v", "error", "-nostdin", "-ss"])
        .arg(format!("{:.2}", seconds.max(0.0)))
        .arg("-i")
        .arg(&p)
        .args([
            "-frames:v", "1", "-vf", "scale=320:-2", "-f", "image2pipe", "-vcodec", "png", "-",
        ])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    // No console window flashing up behind the app for every poster.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let out = cmd.output().map_err(|e| format!("ffmpeg not available: {e}"))?;
    if !out.status.success() || out.stdout.len() < 8 {
        return Err("ffmpeg produced no frame".into());
    }
    Ok(tauri::ipc::Response::new(out.stdout))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn bx(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut v = ((body.len() + 8) as u32).to_be_bytes().to_vec();
        v.extend_from_slice(kind);
        v.extend_from_slice(body);
        v
    }

    #[test]
    fn mp4_reads_duration_and_first_video_track() {
        // mvhd v0: timescale 1000, duration 3500 → 3.5 s.
        let mut mvhd = vec![0u8; 100];
        mvhd[12..16].copy_from_slice(&1000u32.to_be_bytes());
        mvhd[16..20].copy_from_slice(&3500u32.to_be_bytes());
        // Audio track first (0×0), then the 640×360 video track.
        let audio = bx(b"trak", &bx(b"tkhd", &[0u8; 84]));
        let mut tk = vec![0u8; 84];
        tk[76..80].copy_from_slice(&(640u32 << 16).to_be_bytes());
        tk[80..84].copy_from_slice(&(360u32 << 16).to_be_bytes());
        let video = bx(b"trak", &bx(b"tkhd", &tk));
        let moov = bx(b"moov", &[bx(b"mvhd", &mvhd), audio, video].concat());
        // moov AFTER a large-ish mdat: the walker must seek over it.
        let file = [bx(b"ftyp", b"isom"), bx(b"mdat", &[7u8; 5000]), moov].concat();
        let (s, w, h) = probe_mp4(&mut Cursor::new(file)).unwrap();
        assert!((s - 3.5).abs() < 1e-4);
        assert_eq!((w, h), (640, 360));
    }

    #[test]
    fn mp4_rejects_a_box_shorter_than_its_header() {
        let file = [0u8, 0, 0, 4, b'm', b'o', b'o', b'v'].to_vec();
        assert!(probe_mp4(&mut Cursor::new(file)).is_none());
    }

    fn el(id: &[u8], body: &[u8]) -> Vec<u8> {
        let mut v = id.to_vec();
        assert!(body.len() < 127);
        v.push(0x80 | body.len() as u8);
        v.extend_from_slice(body);
        v
    }

    #[test]
    fn mkv_reads_info_and_video_track() {
        let info = el(
            &[0x15, 0x49, 0xA9, 0x66],
            &[el(&[0x2A, 0xD7, 0xB1], &1_000_000u32.to_be_bytes()[1..]), el(&[0x44, 0x89], &2000f32.to_be_bytes())].concat(),
        );
        let video = el(&[0xE0], &[el(&[0xB0], &[0x01, 0x40]), el(&[0xBA], &[0xF0])].concat());
        let tracks = el(&[0x16, 0x54, 0xAE, 0x6B], &el(&[0xAE], &video));
        let segment = el(&[0x18, 0x53, 0x80, 0x67], &[info, tracks].concat());
        let file = [el(&[0x1A, 0x45, 0xDF, 0xA3], &[]), segment].concat();
        let (s, w, h) = probe_mkv(&file).unwrap();
        assert!((s - 2.0).abs() < 1e-4);
        assert_eq!((w, h), (320, 240));
    }

    #[test]
    fn avi_reads_main_header() {
        let mut f = b"RIFF\0\0\0\0AVI LIST\0\0\0\0hdrlavih\x38\0\0\0".to_vec();
        let mut avih = vec![0u8; 56];
        avih[0..4].copy_from_slice(&40_000u32.to_le_bytes()); // 25 fps
        avih[16..20].copy_from_slice(&50u32.to_le_bytes()); // 50 frames → 2 s
        avih[32..36].copy_from_slice(&1280u32.to_le_bytes());
        avih[36..40].copy_from_slice(&720u32.to_le_bytes());
        f.extend_from_slice(&avih);
        let (s, w, h) = probe_avi(&f).unwrap();
        assert!((s - 2.0).abs() < 1e-4);
        assert_eq!((w, h), (1280, 720));
    }
}
