use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

pub const ALLOWED_AUDIO_EXTENSIONS: &[&str] = &["mp3", "wav", "ogg", "flac", "m4a", "aac"];
pub const STREAM_CHUNK_BYTES: usize = 64 * 1024;
pub const MAX_AUDIO_FILE_BYTES: u64 = 250 * 1024 * 1024;
const AUDIO_CACHE_SUBDIR: &str = "audio-cache";

pub fn is_allowed_audio_extension(ext: &str) -> bool {
    let lower = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    ALLOWED_AUDIO_EXTENSIONS.contains(&lower.as_str())
}

pub fn extract_allowed_extension(path: &Path) -> Result<String, String> {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    if !is_allowed_audio_extension(&ext) {
        return Err(format!(
            "Unsupported audio format '.{}'. Allowed: {}",
            ext,
            ALLOWED_AUDIO_EXTENSIONS.join(", ")
        ));
    }

    Ok(ext)
}

pub fn sanitize_filename(raw_name: &str) -> String {
    let base = raw_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("track.mp3")
        .trim();

    let mut cleaned = String::with_capacity(base.len());
    for ch in base.chars() {
        if ch.is_ascii_alphanumeric() || ch == '.' || ch == '-' || ch == '_' || ch == ' ' {
            cleaned.push(ch);
        } else if !ch.is_control() && ch != ':' && ch != '*' && ch != '?' && ch != '"' && ch != '<' && ch != '>' && ch != '|' {
            cleaned.push(ch);
        } else {
            cleaned.push('_');
        }
    }

    let trimmed = cleaned.trim().trim_start_matches('.');
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "track.mp3".to_string()
    } else {
        trimmed.replace("..", "_")
    }
}

pub fn bytes_to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn sha256_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    bytes_to_hex(&hasher.finalize())
}

pub fn validate_source_audio_path(path: &Path) -> Result<(String, u64), String> {
    let meta = fs::metadata(path)
        .map_err(|e| format!("Audio file is not accessible '{}': {}", path.display(), e))?;

    if !meta.is_file() {
        return Err(format!("Path is not a regular file: {}", path.display()));
    }
    if meta.len() == 0 {
        return Err(format!("Audio file is empty: {}", path.display()));
    }
    if meta.len() > MAX_AUDIO_FILE_BYTES {
        return Err(format!(
            "Audio file exceeds {} MB safety limit",
            MAX_AUDIO_FILE_BYTES / (1024 * 1024)
        ));
    }

    let ext = extract_allowed_extension(path)?;
    Ok((ext, meta.len()))
}

pub fn sha256_file_streaming(path: &Path) -> Result<(String, u64), String> {
    let mut file = File::open(path)
        .map_err(|e| format!("Failed to open audio file '{}': {}", path.display(), e))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    let mut total: u64 = 0;

    loop {
        let read_n = file
            .read(&mut buf)
            .map_err(|e| format!("Failed reading audio file '{}': {}", path.display(), e))?;
        if read_n == 0 {
            break;
        }
        total = total.saturating_add(read_n as u64);
        if total > MAX_AUDIO_FILE_BYTES {
            return Err("Audio file exceeded streaming size cap".to_string());
        }
        hasher.update(&buf[..read_n]);
    }

    Ok((bytes_to_hex(&hasher.finalize()), total))
}

fn ensure_audio_cache_dir(cache_root: &Path) -> Result<PathBuf, String> {
    let dir = cache_root.join(AUDIO_CACHE_SUBDIR);
    fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create audio cache dir '{}': {}", dir.display(), e))?;
    Ok(dir)
}

fn stream_copy_to_file(source: &Path, dest: &Path) -> Result<(), String> {
    let mut reader = File::open(source)
        .map_err(|e| format!("Failed to open source '{}': {}", source.display(), e))?;
    let tmp_path = dest.with_extension("tmp");
    let mut writer = File::create(&tmp_path)
        .map_err(|e| format!("Failed to create cache file '{}': {}", tmp_path.display(), e))?;

    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    let mut copied: u64 = 0;
    loop {
        let read_n = reader
            .read(&mut buf)
            .map_err(|e| format!("Failed reading '{}': {}", source.display(), e))?;
        if read_n == 0 {
            break;
        }
        copied = copied.saturating_add(read_n as u64);
        if copied > MAX_AUDIO_FILE_BYTES {
            let _ = fs::remove_file(&tmp_path);
            return Err("Audio file exceeded cache copy limit".to_string());
        }
        writer
            .write_all(&buf[..read_n])
            .map_err(|e| format!("Failed writing cache '{}': {}", tmp_path.display(), e))?;
    }
    writer
        .flush()
        .map_err(|e| format!("Failed flushing cache '{}': {}", tmp_path.display(), e))?;
    drop(writer);

    if let Err(err) = fs::rename(&tmp_path, dest) {
        if dest.exists() {
            let _ = fs::remove_file(&tmp_path);
            return Ok(());
        }
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed finalizing cache file '{}': {}", dest.display(), err));
    }

    Ok(())
}

/// Content-addresses and streams an audio file into the local disk cache so
/// unplugging a USB drive or moving original files mid-show never breaks playback.
pub fn cache_audio_from_path(cache_root: &Path, source: &Path) -> Result<PathBuf, String> {
    let (ext, expected_len) = validate_source_audio_path(source)?;
    let cache_dir = ensure_audio_cache_dir(cache_root)?;

    // Fast path: if source is already inside our audio-cache directory, reuse it directly.
    if let (Ok(canon_src), Ok(canon_dir)) = (fs::canonicalize(source), fs::canonicalize(&cache_dir))
    {
        if canon_src.starts_with(&canon_dir) {
            return Ok(canon_src);
        }
    }

    let (hash, actual_len) = sha256_file_streaming(source)?;
    let target_path = cache_dir.join(format!("{}.{}", hash, ext));

    if let Ok(meta) = fs::metadata(&target_path) {
        if meta.is_file() && meta.len() == actual_len && actual_len == expected_len {
            return Ok(target_path);
        }
    }

    stream_copy_to_file(source, &target_path)?;
    Ok(target_path)
}

/// Writes uploaded/dropped audio bytes directly to the local disk cache without
/// retaining them in memory.
pub fn cache_audio_from_bytes(
    cache_root: &Path,
    file_name: &str,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    if bytes.is_empty() {
        return Err("Audio payload is empty".to_string());
    }
    if bytes.len() as u64 > MAX_AUDIO_FILE_BYTES {
        return Err(format!(
            "Audio payload exceeds {} MB limit",
            MAX_AUDIO_FILE_BYTES / (1024 * 1024)
        ));
    }

    let safe_name = sanitize_filename(file_name);
    let ext = extract_allowed_extension(Path::new(&safe_name))?;
    let cache_dir = ensure_audio_cache_dir(cache_root)?;
    let hash = sha256_bytes(bytes);
    let target_path = cache_dir.join(format!("{}.{}", hash, ext));

    if let Ok(meta) = fs::metadata(&target_path) {
        if meta.is_file() && meta.len() == bytes.len() as u64 {
            return Ok(target_path);
        }
    }

    let tmp_path = target_path.with_extension("tmp");
    fs::write(&tmp_path, bytes)
        .map_err(|e| format!("Failed writing audio cache '{}': {}", tmp_path.display(), e))?;
    if let Err(err) = fs::rename(&tmp_path, &target_path) {
        if target_path.exists() {
            let _ = fs::remove_file(&tmp_path);
            return Ok(target_path);
        }
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed finalizing byte cache: {}", err));
    }

    Ok(target_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_audio_extension_allowlist() {
        assert!(is_allowed_audio_extension("mp3"));
        assert!(is_allowed_audio_extension(".FLAC"));
        assert!(is_allowed_audio_extension("m4a"));
        assert!(is_allowed_audio_extension("aac"));
        assert!(!is_allowed_audio_extension("wma"));
        assert!(!is_allowed_audio_extension("exe"));
        assert!(!is_allowed_audio_extension("sh"));
    }

    #[test]
    fn sanitizes_traversal_and_unsafe_filenames() {
        assert_eq!(sanitize_filename("../../evil/song.mp3"), "song.mp3");
        assert_eq!(sanitize_filename(r"C:\Temp\my..track.wav"), "my_track.wav");
        assert_eq!(sanitize_filename(".."), "track.mp3");
    }

    #[test]
    fn caches_and_deduplicates_audio_files_on_disk() {
        let base = std::env::temp_dir().join(format!(
            "playmusic_cache_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();

        let src_file = base.join("sample.wav");
        let payload = b"RIFFfakewavpayload123456";
        fs::write(&src_file, payload).unwrap();

        let cached_a = cache_audio_from_path(&base, &src_file).unwrap();
        let cached_b = cache_audio_from_bytes(&base, "copy.wav", payload).unwrap();
        assert_eq!(cached_a, cached_b);
        assert_eq!(fs::read(&cached_a).unwrap(), payload);

        let rejected = cache_audio_from_bytes(&base, "bad.wma", payload);
        assert!(rejected.is_err());

        let _ = fs::remove_dir_all(&base);
    }
}
