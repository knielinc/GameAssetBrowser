//! One file identity for scan verification, decode caches and webview URLs.
//! Keep the human-facing timestamp in seconds, but retain filesystem precision
//! here. Epoch nanoseconds cannot safely round-trip as a JavaScript number.
use std::fs::Metadata;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

fn nanos(t: SystemTime) -> i128 {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_nanos() as i128,
        Err(e) => -(e.duration().as_nanos() as i128),
    }
}

pub fn from_metadata(md: &Metadata) -> (i64, String) {
    let modified = md.modified().map(nanos).unwrap_or_default();
    // Catch replacements that preserve mtime where the filesystem allows.
    #[cfg(unix)]
    let change = {
        use std::os::unix::fs::MetadataExt;
        md.ctime() as i128 * 1_000_000_000 + md.ctime_nsec() as i128
    };
    #[cfg(not(unix))]
    let change = md.created().map(nanos).unwrap_or_default();

    let seconds = modified.div_euclid(1_000_000_000) as i64;
    (seconds, format!("{}-{modified}-{change}", md.len()))
}

pub fn for_path(path: &Path) -> String {
    path.metadata()
        .map(|md| from_metadata(&md).1)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_and_decode_agree_after_same_size_same_second_write() {
        use std::fs::File;
        use std::io::Write;
        use std::time::Duration;

        let path = std::env::temp_dir().join(format!(
            "gab-revision-{}-{}.bmp",
            std::process::id(),
            nanos(SystemTime::now())
        ));
        let write = |mut file: File, bytes: &[u8], ms| {
            file.write_all(bytes).unwrap();
            file.set_modified(UNIX_EPOCH + Duration::new(1_700_000_000, ms * 1_000_000u32))
                .unwrap();
            drop(file);
            let md = path.metadata().unwrap();
            let (seconds, revision) = from_metadata(&md);
            assert_eq!(revision, for_path(&path));
            (md.modified().unwrap(), seconds, revision)
        };
        let before = write(File::create_new(&path).unwrap(), b"old", 100);
        let after = write(File::create(&path).unwrap(), b"new", 800);
        std::fs::remove_file(path).unwrap();
        assert_eq!(before.1, after.1);
        // FAT and some network shares do not retain fractional seconds.
        if before.0 != after.0 {
            assert_ne!(before.2, after.2);
        }
    }
}
