use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufWriter, Read, Write};
use std::path::{Component, Path, PathBuf};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::State;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::audio::cache::{
    bytes_to_hex, extract_allowed_extension, sanitize_filename, validate_source_audio_path,
    ALLOWED_AUDIO_EXTENSIONS, MAX_AUDIO_FILE_BYTES,
};
use crate::audio::AudioEngineState;

const BUNDLE_MANIFEST_NAME: &str = "preset.json";
const SHOWS_CACHE_SUBDIR: &str = "shows";
const STREAM_BUF_BYTES: usize = 64 * 1024;
const MAX_BUNDLE_JSON_BYTES: u64 = 5 * 1024 * 1024;
const MAX_LEGACY_JSON_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ZIP_ENTRY_BYTES: u64 = MAX_AUDIO_FILE_BYTES;
const MAX_ZIP_TOTAL_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const ZIP64_THRESHOLD_BYTES: u64 = 2 * 1024 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleSaveResult {
    pub path: String,
    pub format: String,
    pub embedded_count: usize,
    pub missing_count: usize,
}

fn default_dialog_dir() -> PathBuf {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    let downloads = PathBuf::from(&home).join("Downloads");
    if downloads.exists() {
        downloads
    } else {
        PathBuf::from(&home)
    }
}

fn hash_file_prefix_or_full(path: &Path, max_bytes: u64) -> Result<String, String> {
    let mut file = File::open(path)
        .map_err(|e| format!("Failed opening file '{}': {}", path.display(), e))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; STREAM_BUF_BYTES];
    let mut total: u64 = 0;

    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("Failed reading file '{}': {}", path.display(), e))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > max_bytes {
            return Err("Show file exceeds maximum supported size".to_string());
        }
        hasher.update(&buf[..n]);
    }

    Ok(bytes_to_hex(&hasher.finalize()))
}

fn is_zip_magic(path: &Path) -> bool {
    let Ok(mut f) = File::open(path) else {
        return false;
    };
    let mut magic = [0u8; 4];
    matches!(f.read_exact(&mut magic), Ok(())) && magic == [0x50, 0x4b, 0x03, 0x04]
}

fn infer_extension_from_data_uri(raw: &str, fallback_name: Option<&str>) -> String {
    if let Some(name) = fallback_name {
        if let Ok(ext) = extract_allowed_extension(Path::new(name)) {
            return ext;
        }
    }
    let header = raw.split(',').next().unwrap_or_default().to_ascii_lowercase();
    if header.contains("wav") {
        "wav".to_string()
    } else if header.contains("ogg") {
        "ogg".to_string()
    } else if header.contains("flac") {
        "flac".to_string()
    } else if header.contains("mp4") || header.contains("m4a") {
        "m4a".to_string()
    } else if header.contains("aac") {
        "aac".to_string()
    } else {
        "mp3".to_string()
    }
}

fn strip_data_uri_prefix(raw: &str) -> &str {
    match raw.find("base64,") {
        Some(idx) => &raw[idx + 7..],
        None => raw.trim(),
    }
}

/// Streams a portable `.pmshow` ZIP archive (Stored mode, auto-ZIP64 when >= 2 GiB)
/// directly to disk without loading full audio payloads or Base64 strings into RAM.
pub fn write_pmshow_bundle(dest_path: &Path, preset_json: &str) -> Result<BundleSaveResult, String> {
    write_pmshow_bundle_with_limits(
        dest_path,
        preset_json,
        MAX_ZIP_ENTRY_BYTES,
        MAX_ZIP_TOTAL_BYTES,
        false,
    )
}

pub fn write_pmshow_bundle_with_limits(
    dest_path: &Path,
    preset_json: &str,
    max_entry_bytes: u64,
    max_total_bytes: u64,
    force_zip64: bool,
) -> Result<BundleSaveResult, String> {
    let mut root: Value = serde_json::from_str(preset_json)
        .map_err(|e| format!("Invalid preset JSON payload: {}", e))?;

    let mut audio_entries: Vec<(String, PathBuf)> = Vec::new();
    let mut seen_entries: HashSet<String> = HashSet::new();
    let mut planned_audio_bytes: u64 = 0;
    let mut missing_count: usize = 0;

    if let Some(slots) = root.get_mut("slots").and_then(|v| v.as_array_mut()) {
        for slot in slots.iter_mut() {
            let Some(obj) = slot.as_object_mut() else {
                continue;
            };
            obj.insert("audioBase64".to_string(), Value::Null);
            obj.remove("bundleFile");

            let slot_id = obj.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
            let file_name = obj
                .get("fileName")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let file_path = obj
                .get("filePath")
                .and_then(|v| v.as_str())
                .map(PathBuf::from);

            if let Some(src) = file_path {
                let display_name = file_name
                    .as_deref()
                    .or_else(|| src.file_name().and_then(|s| s.to_str()))
                    .unwrap_or("track.mp3");

                match validate_source_audio_path(&src) {
                    Ok((_ext, file_size)) => {
                        if file_size > max_entry_bytes {
                            return Err(format!(
                                "File nhạc '{}' ({:.1} MB) vượt giới hạn tối đa {} MB mỗi file.",
                                display_name,
                                file_size as f64 / (1024.0 * 1024.0),
                                max_entry_bytes / (1024 * 1024)
                            ));
                        }
                        let safe_name = sanitize_filename(display_name);
                        let mut entry_name = format!("audio/slot_{}_{}", slot_id, safe_name);
                        let mut dup_idx = 2usize;
                        while !seen_entries.insert(entry_name.clone()) {
                            entry_name = format!("audio/slot_{}_{}_{}", slot_id, dup_idx, safe_name);
                            dup_idx += 1;
                        }
                        planned_audio_bytes = planned_audio_bytes.saturating_add(file_size);
                        obj.insert("bundleFile".to_string(), Value::String(entry_name.clone()));
                        audio_entries.push((entry_name, src));
                    }
                    Err(err) => {
                        if src.exists() {
                            return Err(format!("Không thể đóng gói '{}': {}", display_name, err));
                        } else if file_name.is_some() {
                            missing_count += 1;
                        }
                    }
                }
            } else if file_name.is_some() {
                missing_count += 1;
            }
        }
    }

    let manifest_bytes = serde_json::to_vec_pretty(&root)
        .map_err(|e| format!("Failed serializing bundle manifest: {}", e))?;
    let planned_total = (manifest_bytes.len() as u64).saturating_add(planned_audio_bytes);
    if planned_total > max_total_bytes {
        return Err(format!(
            "Tổng dung lượng gói Show ({:.1} MB) vượt giới hạn tối đa {:.0} MB của file .pmshow.",
            planned_total as f64 / (1024.0 * 1024.0),
            max_total_bytes as f64 / (1024.0 * 1024.0)
        ));
    }

    let tmp_path = dest_path.with_extension("pmshow.tmp");
    let out_file = File::create(&tmp_path)
        .map_err(|e| format!("Failed creating bundle file '{}': {}", tmp_path.display(), e))?;
    let mut zip = ZipWriter::new(BufWriter::new(out_file));
    let use_zip64 = force_zip64 || planned_total >= ZIP64_THRESHOLD_BYTES;
    let stored_opts = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Stored)
        .large_file(use_zip64);

    if let Err(err) = (|| -> Result<(), String> {
        zip.start_file(BUNDLE_MANIFEST_NAME, stored_opts)
            .map_err(|e| format!("Failed writing bundle manifest header: {}", e))?;
        zip.write_all(&manifest_bytes)
            .map_err(|e| format!("Failed writing bundle manifest body: {}", e))?;

        let mut total_written: u64 = manifest_bytes.len() as u64;
        let mut copy_buf = vec![0u8; STREAM_BUF_BYTES];

        for (entry_name, src_path) in &audio_entries {
            zip.start_file(entry_name, stored_opts)
                .map_err(|e| format!("Failed starting audio entry '{}': {}", entry_name, e))?;
            let mut reader = File::open(src_path)
                .map_err(|e| format!("Failed reading audio '{}': {}", src_path.display(), e))?;
            let mut written: u64 = 0;
            loop {
                let n = reader
                    .read(&mut copy_buf)
                    .map_err(|e| format!("Failed streaming audio '{}': {}", src_path.display(), e))?;
                if n == 0 {
                    break;
                }
                written = written.saturating_add(n as u64);
                total_written = total_written.saturating_add(n as u64);
                if written > max_entry_bytes {
                    return Err(format!("Audio file '{}' exceeds bundle entry limit", entry_name));
                }
                if total_written > max_total_bytes {
                    return Err(format!(
                        "Bundle total exceeds safety limit ({} bytes)",
                        max_total_bytes
                    ));
                }
                zip.write_all(&copy_buf[..n])
                    .map_err(|e| format!("Failed writing audio entry '{}': {}", entry_name, e))?;
            }
        }
        Ok(())
    })() {
        drop(zip);
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    let mut writer = match zip.finish() {
        Ok(w) => w,
        Err(e) => {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Failed finalizing .pmshow archive: {}", e));
        }
    };
    if let Err(e) = writer.flush() {
        drop(writer);
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed flushing .pmshow archive: {}", e));
    }
    drop(writer);

    if dest_path.exists() {
        let _ = fs::remove_file(dest_path);
    }
    if let Err(e) = fs::rename(&tmp_path, dest_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed moving bundle into '{}': {}", dest_path.display(), e));
    }

    Ok(BundleSaveResult {
        path: dest_path.to_string_lossy().to_string(),
        format: "pmshow".to_string(),
        embedded_count: audio_entries.len(),
        missing_count,
    })
}

fn validate_safe_zip_relpath(raw_name: &str, enclosed: Option<PathBuf>) -> Result<PathBuf, String> {
    if raw_name.contains("..") || raw_name.starts_with('/') || raw_name.starts_with('\\') {
        return Err(format!("Unsafe path traversal rejected in archive: '{}'", raw_name));
    }
    let path = enclosed.ok_or_else(|| {
        format!("Unsafe path traversal rejected by zip enclosed_name: '{}'", raw_name)
    })?;

    for comp in path.components() {
        match comp {
            Component::Normal(_) => {}
            _ => {
                return Err(format!(
                    "Forbidden non-relative path component in archive: '{}'",
                    raw_name
                ));
            }
        }
    }
    Ok(path)
}

fn extract_pmshow_bundle_with_limits(
    source_path: &Path,
    cache_root: &Path,
    max_entry_bytes: u64,
    max_total_bytes: u64,
) -> Result<String, String> {
    let bundle_hash = hash_file_prefix_or_full(source_path, max_total_bytes)?;
    let short_hash = &bundle_hash[..16];
    let extract_dir = cache_root.join(SHOWS_CACHE_SUBDIR).join(short_hash);
    fs::create_dir_all(&extract_dir)
        .map_err(|e| format!("Failed creating show extract dir: {}", e))?;

    let file = File::open(source_path)
        .map_err(|e| format!("Failed opening .pmshow file: {}", e))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| format!("Invalid .pmshow archive format: {}", e))?;

    let mut total_extracted: u64 = 0;
    let mut manifest_text: Option<String> = None;
    let mut extracted_audio: HashMap<String, PathBuf> = HashMap::new();
    let mut buf = vec![0u8; STREAM_BUF_BYTES];

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("Corrupted .pmshow entry #{}: {}", i, e))?;

        if let Some(mode) = entry.unix_mode() {
            if (mode & 0o170000) == 0o120000 {
                return Err("Symlinks are prohibited inside .pmshow bundles".to_string());
            }
        }
        if entry.is_dir() {
            continue;
        }

        let raw_name = entry.name().to_string();
        let safe_rel = validate_safe_zip_relpath(
            &raw_name,
            entry.enclosed_name().map(|p| p.to_path_buf()),
        )?;
        let rel_key = safe_rel.to_string_lossy().replace('\\', "/");

        if rel_key == BUNDLE_MANIFEST_NAME {
            let mut limited = entry.take(MAX_BUNDLE_JSON_BYTES + 1);
            let mut bytes = Vec::new();
            limited
                .read_to_end(&mut bytes)
                .map_err(|e| format!("Failed reading preset.json from bundle: {}", e))?;
            if bytes.len() as u64 > MAX_BUNDLE_JSON_BYTES {
                return Err("preset.json inside .pmshow exceeds 5 MB limit".to_string());
            }
            total_extracted = total_extracted.saturating_add(bytes.len() as u64);
            let text = String::from_utf8(bytes)
                .map_err(|e| format!("preset.json is not valid UTF-8: {}", e))?;
            manifest_text = Some(text);
            continue;
        }

        if let Some(file_part) = rel_key.strip_prefix("audio/") {
            let safe_name = sanitize_filename(file_part);
            if extract_allowed_extension(Path::new(&safe_name)).is_err() {
                continue;
            }
            let dest_file = extract_dir.join(&safe_name);
            let mut writer = File::create(&dest_file)
                .map_err(|e| format!("Failed creating extracted audio '{}': {}", safe_name, e))?;
            let mut entry_bytes: u64 = 0;

            loop {
                let n = entry
                    .read(&mut buf)
                    .map_err(|e| format!("Failed extracting '{}': {}", safe_name, e))?;
                if n == 0 {
                    break;
                }
                entry_bytes = entry_bytes.saturating_add(n as u64);
                total_extracted = total_extracted.saturating_add(n as u64);
                if entry_bytes > max_entry_bytes || total_extracted > max_total_bytes {
                    drop(writer);
                    let _ = fs::remove_file(&dest_file);
                    return Err("Archive extraction aborted: size safety limit exceeded".to_string());
                }
                writer
                    .write_all(&buf[..n])
                    .map_err(|e| format!("Failed writing extracted '{}': {}", safe_name, e))?;
            }
            writer
                .flush()
                .map_err(|e| format!("Failed flushing '{}': {}", safe_name, e))?;
            extracted_audio.insert(rel_key, dest_file);
        }
    }

    let raw_manifest = manifest_text
        .ok_or_else(|| "Missing preset.json inside .pmshow archive".to_string())?;
    let mut root: Value = serde_json::from_str(&raw_manifest)
        .map_err(|e| format!("Invalid preset.json in .pmshow: {}", e))?;

    if let Some(slots) = root.get_mut("slots").and_then(|v| v.as_array_mut()) {
        for slot in slots.iter_mut() {
            let Some(obj) = slot.as_object_mut() else {
                continue;
            };
            obj.insert("audioBase64".to_string(), Value::Null);
            if let Some(bundle_key) = obj
                .get("bundleFile")
                .and_then(|v| v.as_str())
                .map(|s| s.replace('\\', "/"))
            {
                if let Some(extracted_path) = extracted_audio.get(&bundle_key) {
                    obj.insert(
                        "filePath".to_string(),
                        Value::String(extracted_path.to_string_lossy().to_string()),
                    );
                }
            }
            obj.remove("bundleFile");
        }
    }

    serde_json::to_string(&root).map_err(|e| format!("Failed encoding unpacked preset: {}", e))
}

/// Loads legacy `.json` presets (v1.0/v2.0/v2.1). If any slot embeds `audioBase64`,
/// Rust decodes it straight to disk cache and strips `audioBase64` before sending
/// lightweight JSON to React.
pub fn load_legacy_json_preset(source_path: &Path, cache_root: &Path) -> Result<String, String> {
    let meta = fs::metadata(source_path)
        .map_err(|e| format!("Cannot read preset file: {}", e))?;
    if meta.len() > MAX_LEGACY_JSON_BYTES {
        return Err("Legacy preset JSON exceeds 512 MB limit".to_string());
    }

    let content = fs::read_to_string(source_path)
        .map_err(|e| format!("Failed reading legacy JSON preset: {}", e))?;
    let mut root: Value = serde_json::from_str(&content)
        .map_err(|e| format!("Invalid JSON preset structure: {}", e))?;

    let mut legacy_dir: Option<PathBuf> = None;

    if let Some(slots) = root.get_mut("slots").and_then(|v| v.as_array_mut()) {
        for slot in slots.iter_mut() {
            let Some(obj) = slot.as_object_mut() else {
                continue;
            };
            let b64_opt = obj
                .get("audioBase64")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string());

            if let Some(raw_b64) = b64_opt {
                let slot_id = obj.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
                let orig_name = obj.get("fileName").and_then(|v| v.as_str());
                let ext = infer_extension_from_data_uri(&raw_b64, orig_name);
                let base_name = orig_name
                    .map(sanitize_filename)
                    .unwrap_or_else(|| format!("slot_{}.{}", slot_id, ext));
                let final_name = if extract_allowed_extension(Path::new(&base_name)).is_ok() {
                    format!("slot_{}_{}", slot_id, base_name)
                } else {
                    format!("slot_{}.{}", slot_id, ext)
                };

                let decoded = BASE64_STANDARD
                    .decode(strip_data_uri_prefix(&raw_b64))
                    .map_err(|e| format!("Failed decoding legacy Base64 for slot #{}: {}", slot_id, e))?;

                if decoded.len() as u64 <= MAX_AUDIO_FILE_BYTES && !decoded.is_empty() {
                    let target_dir = match legacy_dir.as_ref() {
                        Some(d) => d.clone(),
                        None => {
                            let h = hash_file_prefix_or_full(source_path, MAX_LEGACY_JSON_BYTES)?;
                            let d = cache_root
                                .join(SHOWS_CACHE_SUBDIR)
                                .join(format!("legacy_{}", &h[..16]));
                            fs::create_dir_all(&d)
                                .map_err(|e| format!("Failed creating legacy cache dir: {}", e))?;
                            legacy_dir = Some(d.clone());
                            d
                        }
                    };
                    let out_path = target_dir.join(final_name);
                    fs::write(&out_path, &decoded)
                        .map_err(|e| format!("Failed writing decoded legacy audio: {}", e))?;
                    obj.insert(
                        "filePath".to_string(),
                        Value::String(out_path.to_string_lossy().to_string()),
                    );
                }
            }
            obj.insert("audioBase64".to_string(), Value::Null);
        }
    }

    serde_json::to_string(&root).map_err(|e| format!("Failed encoding sanitized preset: {}", e))
}

pub fn load_show_file(source_path: &Path, cache_root: &Path) -> Result<(String, String), String> {
    let parent_dir = source_path
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();

    let is_pmshow = source_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("pmshow"))
        .unwrap_or(false)
        || is_zip_magic(source_path);

    let lightweight_json = if is_pmshow {
        extract_pmshow_bundle_with_limits(
            source_path,
            cache_root,
            MAX_ZIP_ENTRY_BYTES,
            MAX_ZIP_TOTAL_BYTES,
        )?
    } else {
        load_legacy_json_preset(source_path, cache_root)?
    };

    Ok((lightweight_json, parent_dir))
}

#[tauri::command]
pub async fn save_show_bundle(
    default_filename: String,
    preset_json: String,
) -> Result<Option<BundleSaveResult>, String> {
    let starting_dir = default_dialog_dir();
    let suggested = if default_filename.to_ascii_lowercase().ends_with(".pmshow") {
        default_filename
    } else {
        format!("{}.pmshow", default_filename.trim_end_matches(".json"))
    };

    let chosen = rfd::FileDialog::new()
        .set_title("Lưu gói Show PlayMusic (.pmshow — kèm nhạc, gửi qua Zalo/Drive)")
        .set_directory(&starting_dir)
        .set_file_name(&suggested)
        .add_filter("PlayMusic Show Bundle (*.pmshow)", &["pmshow"])
        .add_filter("PlayMusic Preset Metadata (*.json)", &["json"])
        .save_file();

    let Some(path) = chosen else {
        return Ok(None);
    };

    let res = tauri::async_runtime::spawn_blocking(move || {
        let is_json = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("json"))
            .unwrap_or(false);

        if is_json {
            let mut val: Value = serde_json::from_str(&preset_json)
                .map_err(|e| format!("Invalid preset JSON: {}", e))?;
            if let Some(slots) = val.get_mut("slots").and_then(|v| v.as_array_mut()) {
                for slot in slots.iter_mut() {
                    if let Some(obj) = slot.as_object_mut() {
                        obj.insert("audioBase64".to_string(), Value::Null);
                    }
                }
            }
            let text = serde_json::to_string_pretty(&val)
                .map_err(|e| format!("Failed formatting JSON: {}", e))?;
            fs::write(&path, text).map_err(|e| format!("Failed writing JSON file: {}", e))?;
            Ok(BundleSaveResult {
                path: path.to_string_lossy().to_string(),
                format: "json".to_string(),
                embedded_count: 0,
                missing_count: 0,
            })
        } else {
            let final_path = if path.extension().is_none() {
                path.with_extension("pmshow")
            } else {
                path
            };
            write_pmshow_bundle(&final_path, &preset_json)
        }
    })
    .await
    .map_err(|e| format!("Bundle save task failed: {}", e))??;

    Ok(Some(res))
}

#[tauri::command]
pub async fn pick_show_bundle(
    state: State<'_, AudioEngineState>,
) -> Result<Option<(String, String)>, String> {
    let starting_dir = default_dialog_dir();
    let chosen = rfd::FileDialog::new()
        .set_title("Mở Show PlayMusic (.pmshow hoặc .json cũ)")
        .set_directory(&starting_dir)
        .add_filter("PlayMusic Show (*.pmshow, *.json)", &["pmshow", "json"])
        .pick_file();

    let Some(path) = chosen else {
        return Ok(None);
    };

    let cache_root = state.cache_root().clone();
    let result = tauri::async_runtime::spawn_blocking(move || load_show_file(&path, &cache_root))
        .await
        .map_err(|e| format!("Show loader task failed: {}", e))??;

    Ok(Some(result))
}

#[tauri::command]
pub fn pick_audio_files() -> Result<Vec<String>, String> {
    let starting_dir = default_dialog_dir();
    let files = rfd::FileDialog::new()
        .set_title("Chọn file âm thanh (MP3, WAV, FLAC, OGG, M4A, AAC)")
        .set_directory(&starting_dir)
        .add_filter("Audio Files", ALLOWED_AUDIO_EXTENSIONS)
        .pick_files();

    Ok(files
        .unwrap_or_default()
        .into_iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_test_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "playmusic_bundle_{}_{}",
            tag,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn roundtrips_pmshow_bundle_without_base64() {
        let base = temp_test_dir("roundtrip");
        let audio_src = base.join("intro.mp3");
        let audio_bytes = b"ID3fakemp3payload_stage_show_2026";
        fs::write(&audio_src, audio_bytes).unwrap();

        let preset_json = serde_json::json!({
            "version": "2.2.0",
            "eventName": "Gala 2026",
            "slots": [{
                "id": 1,
                "keymap": "1",
                "label": "Intro",
                "fileName": "intro.mp3",
                "filePath": audio_src.to_string_lossy(),
                "audioBase64": "SHOULD_BE_STRIPPED"
            }]
        })
        .to_string();

        let bundle_path = base.join("gala.pmshow");
        let report = write_pmshow_bundle(&bundle_path, &preset_json).unwrap();
        assert_eq!(report.embedded_count, 1);
        assert_eq!(report.missing_count, 0);

        let cache_dir = base.join("cache");
        let (unpacked_json, _) = load_show_file(&bundle_path, &cache_dir).unwrap();
        let parsed: Value = serde_json::from_str(&unpacked_json).unwrap();
        let slot0 = &parsed["slots"][0];
        assert!(slot0["audioBase64"].is_null());
        let extracted = PathBuf::from(slot0["filePath"].as_str().unwrap());
        assert_eq!(fs::read(&extracted).unwrap(), audio_bytes);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn rejects_zip_slip_and_enforces_zip_bomb_cap() {
        let base = temp_test_dir("security");
        let evil_zip = base.join("evil.pmshow");
        {
            let f = File::create(&evil_zip).unwrap();
            let mut z = ZipWriter::new(f);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            z.start_file("../escape.mp3", opts).unwrap();
            z.write_all(b"evil").unwrap();
            z.finish().unwrap();
        }
        let slip_res = extract_pmshow_bundle_with_limits(&evil_zip, &base.join("c1"), 1024, 2048);
        assert!(slip_res.is_err());

        let bomb_zip = base.join("bomb.pmshow");
        {
            let f = File::create(&bomb_zip).unwrap();
            let mut z = ZipWriter::new(f);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            z.start_file("preset.json", opts).unwrap();
            z.write_all(br#"{"eventName":"Bomb","slots":[]}"#).unwrap();
            z.start_file("audio/slot_1_big.mp3", opts).unwrap();
            z.write_all(&vec![0xAAu8; 2048]).unwrap();
            z.finish().unwrap();
        }
        let bomb_res = extract_pmshow_bundle_with_limits(&bomb_zip, &base.join("c2"), 512, 1024);
        assert!(bomb_res.is_err());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn extracts_and_strips_legacy_base64_json_preset() {
        let base = temp_test_dir("legacy");
        let raw_audio = b"RIFFlegacywavbytes";
        let b64 = format!("data:audio/wav;base64,{}", BASE64_STANDARD.encode(raw_audio));
        let legacy_path = base.join("old_v2.json");
        let json = serde_json::json!({
            "version": "1.0.0",
            "eventName": "Old Show",
            "slots": [{
                "id": 2,
                "keymap": "2",
                "label": "Fanfare",
                "fileName": "fanfare.wav",
                "filePath": null,
                "audioBase64": b64
            }]
        })
        .to_string();
        fs::write(&legacy_path, json).unwrap();

        let (cleaned, _) = load_show_file(&legacy_path, &base.join("cache")).unwrap();
        let parsed: Value = serde_json::from_str(&cleaned).unwrap();
        let slot = &parsed["slots"][0];
        assert!(slot["audioBase64"].is_null());
        let extracted_path = PathBuf::from(slot["filePath"].as_str().unwrap());
        assert_eq!(fs::read(extracted_path).unwrap(), raw_audio);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn rejects_oversized_pmshow_bundle_before_writing() {
        let base = temp_test_dir("oversized_write");
        let audio_src = base.join("large_track.mp3");
        fs::write(&audio_src, vec![0x55u8; 2048]).unwrap();

        let preset_json = serde_json::json!({
            "version": "2.2.1",
            "eventName": "Oversized Show",
            "slots": [{
                "id": 1,
                "keymap": "1",
                "label": "Large Track",
                "fileName": "large_track.mp3",
                "filePath": audio_src.to_string_lossy()
            }]
        })
        .to_string();

        let bundle_path = base.join("too_big.pmshow");
        let tmp_path = bundle_path.with_extension("pmshow.tmp");
        let err = write_pmshow_bundle_with_limits(&bundle_path, &preset_json, 4096, 1024, false)
            .unwrap_err();
        assert!(err.contains("vượt giới hạn") || err.contains("limit"));
        assert!(!bundle_path.exists());
        assert!(!tmp_path.exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn roundtrips_zip64_and_deduplicates_duplicate_slot_entries() {
        let base = temp_test_dir("zip64_dedup");
        let track_a = base.join("dup.mp3");
        let sub_dir = base.join("alt");
        fs::create_dir_all(&sub_dir).unwrap();
        let track_b = sub_dir.join("dup.mp3");
        fs::write(&track_a, b"FIRST_TRACK_BYTES").unwrap();
        fs::write(&track_b, b"SECOND_TRACK_BYTES").unwrap();

        let preset_json = serde_json::json!({
            "version": "2.2.1",
            "eventName": "Dup Zip64 Show",
            "slots": [
                {
                    "id": 1,
                    "keymap": "1",
                    "label": "Dup A",
                    "fileName": "dup.mp3",
                    "filePath": track_a.to_string_lossy()
                },
                {
                    "id": 1,
                    "keymap": "2",
                    "label": "Dup B",
                    "fileName": "dup.mp3",
                    "filePath": track_b.to_string_lossy()
                }
            ]
        })
        .to_string();

        let bundle_path = base.join("zip64_show.pmshow");
        let report = write_pmshow_bundle_with_limits(
            &bundle_path,
            &preset_json,
            MAX_ZIP_ENTRY_BYTES,
            MAX_ZIP_TOTAL_BYTES,
            true,
        )
        .unwrap();
        assert_eq!(report.embedded_count, 2);

        let (unpacked_json, _) = load_show_file(&bundle_path, &base.join("cache")).unwrap();
        let parsed: Value = serde_json::from_str(&unpacked_json).unwrap();
        let path0 = PathBuf::from(parsed["slots"][0]["filePath"].as_str().unwrap());
        let path1 = PathBuf::from(parsed["slots"][1]["filePath"].as_str().unwrap());
        assert_ne!(path0, path1);
        assert_eq!(fs::read(path0).unwrap(), b"FIRST_TRACK_BYTES");
        assert_eq!(fs::read(path1).unwrap(), b"SECOND_TRACK_BYTES");

        let _ = fs::remove_dir_all(&base);
    }
}
