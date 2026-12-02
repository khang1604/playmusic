// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audio;
mod eventlink_bridge;
mod preset_bundle;

use std::fs;
use std::path::{Path, PathBuf};

use tauri::Manager;

use audio::cache::{is_allowed_audio_extension, validate_source_audio_path};
use audio::{
    audio_get_levels, audio_load_bytes, audio_load_path, audio_panic_mute_all, audio_pause,
    audio_play, audio_remove_channel, audio_reset_all, audio_restart, audio_seek, audio_set_cue_in,
    audio_set_duck_ratio, audio_set_exclusive_mode, audio_set_loop, audio_set_master_volume,
    audio_set_mute, audio_set_volume, audio_stop, AudioEngineState,
};
use eventlink_bridge::{
    configure_eventlink, get_eventlink_status, send_eventlink_message, EventLinkBridgeState,
};
use preset_bundle::{pick_audio_files, pick_show_bundle, save_show_bundle};

fn default_starting_dir() -> PathBuf {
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

#[tauri::command]
fn save_preset_file(default_filename: String, content: String) -> Result<Option<String>, String> {
    let starting_dir = default_starting_dir();
    let file = rfd::FileDialog::new()
        .set_title("Chọn nơi lưu file cấu hình Show (Preset)")
        .set_directory(&starting_dir)
        .set_file_name(&default_filename)
        .add_filter("PlayMusic Preset (*.json)", &["json"])
        .save_file();

    match file {
        Some(path) => {
            fs::write(&path, content).map_err(|e| format!("Không thể ghi file: {}", e))?;
            Ok(Some(path.to_string_lossy().to_string()))
        }
        None => Ok(None),
    }
}

#[tauri::command]
fn pick_preset_file() -> Result<Option<(String, String)>, String> {
    let starting_dir = default_starting_dir();
    let file = rfd::FileDialog::new()
        .set_title("Chọn file cấu hình Show (Preset)")
        .set_directory(&starting_dir)
        .add_filter("PlayMusic Preset (*.json)", &["json"])
        .pick_file();

    match file {
        Some(path) => {
            let content =
                fs::read_to_string(&path).map_err(|e| format!("Không thể đọc file: {}", e))?;
            let parent_dir = path
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            Ok(Some((content, parent_dir)))
        }
        None => Ok(None),
    }
}

#[tauri::command]
fn pick_audio_folder() -> Result<Option<String>, String> {
    let starting_dir = default_starting_dir();
    let folder = rfd::FileDialog::new()
        .set_title("Chọn thư mục chứa file nhạc của Show")
        .set_directory(&starting_dir)
        .pick_folder();

    Ok(folder.map(|p| p.to_string_lossy().to_string()))
}

#[tauri::command]
fn scan_folder_audio_files(folder_path: String) -> Result<Vec<(String, String)>, String> {
    let dir = Path::new(&folder_path);
    if !dir.is_dir() {
        return Err("Đường dẫn không phải là thư mục hợp lệ".to_string());
    }

    let mut results = Vec::new();
    let entries = fs::read_dir(dir).map_err(|e| e.to_string())?;

    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
                if is_allowed_audio_extension(ext) {
                    if let Some(file_name) = path.file_name().and_then(|s| s.to_str()) {
                        results.push((file_name.to_string(), path.to_string_lossy().to_string()));
                    }
                }
            }
        }
    }

    Ok(results)
}

#[tauri::command]
fn read_audio_file(file_path: String) -> Result<Vec<u8>, String> {
    let path = Path::new(&file_path);
    validate_source_audio_path(path)?;
    fs::read(path).map_err(|e| format!("Failed to read file {}: {}", file_path, e))
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .manage(EventLinkBridgeState::new())
        .setup(|app| {
            let cache_root = app
                .path()
                .app_cache_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("playmusic-pro-cache"));
            let _ = fs::create_dir_all(&cache_root);

            let audio_state = AudioEngineState::new(cache_root);
            audio_state.start_telemetry_emitter(app.handle().clone());
            app.manage(audio_state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            save_preset_file,
            pick_preset_file,
            save_show_bundle,
            pick_show_bundle,
            pick_audio_files,
            pick_audio_folder,
            scan_folder_audio_files,
            read_audio_file,
            configure_eventlink,
            send_eventlink_message,
            get_eventlink_status,
            audio_load_path,
            audio_load_bytes,
            audio_play,
            audio_pause,
            audio_stop,
            audio_restart,
            audio_seek,
            audio_set_volume,
            audio_set_mute,
            audio_set_loop,
            audio_set_cue_in,
            audio_set_master_volume,
            audio_set_duck_ratio,
            audio_set_exclusive_mode,
            audio_panic_mute_all,
            audio_remove_channel,
            audio_reset_all,
            audio_get_levels
        ])
        .run(tauri::generate_context!())
        .expect("error while running PlayMusic application");
}
