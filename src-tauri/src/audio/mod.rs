pub mod cache;
pub mod decoder;
pub mod mixer;

use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample, StreamConfig};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use self::cache::{cache_audio_from_bytes, cache_audio_from_path};
use self::decoder::probe_and_prebuffer;
use self::mixer::{MixerAtomics, MixerCore, SlotTickState};

pub const AUDIO_TICK_EVENT: &str = "playmusic://audio-tick";
pub const AUDIO_TRACK_ENDED_EVENT: &str = "playmusic://track-ended";
const DEFAULT_SAMPLE_RATE: u32 = 48_000;
const TICK_INTERVAL_ACTIVE_MS: u64 = 50;
const TICK_INTERVAL_IDLE_MS: u64 = 120;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioLevels {
    pub left: f32,
    pub right: f32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedTrackInfo {
    pub slot_id: u32,
    pub duration_seconds: f64,
    pub cached_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AudioTickPayload {
    slots: Vec<SlotTickState>,
    levels: AudioLevels,
    active_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrackEndedPayload {
    slot_id: u32,
}

pub struct AudioEngineState {
    mixer: Arc<Mutex<MixerCore>>,
    atomics: Arc<MixerAtomics>,
    cache_root: PathBuf,
    _host_keepalive: Mutex<Option<mpsc::Sender<()>>>,
}

impl AudioEngineState {
    pub fn new(cache_root: PathBuf) -> Self {
        let atomics = Arc::new(MixerAtomics::new(DEFAULT_SAMPLE_RATE));
        let mixer = Arc::new(Mutex::new(MixerCore::new(
            DEFAULT_SAMPLE_RATE,
            Arc::clone(&atomics),
        )));
        let host_tx = spawn_cpal_host_thread(Arc::clone(&mixer), Arc::clone(&atomics));

        Self {
            mixer,
            atomics,
            cache_root,
            _host_keepalive: Mutex::new(host_tx),
        }
    }

    pub fn cache_root(&self) -> &PathBuf {
        &self.cache_root
    }

    pub fn start_telemetry_emitter(&self, app: AppHandle) {
        let mixer = Arc::clone(&self.mixer);
        let atomics = Arc::clone(&self.atomics);

        tauri::async_runtime::spawn(async move {
            let mut was_active = false;
            loop {
                let active_count = atomics.active_playing_count.load(Ordering::Acquire);
                let ended = {
                    let mut guard = mixer.lock().unwrap_or_else(|e| e.into_inner());
                    guard.take_ended_slots()
                };

                for slot_id in &ended {
                    let _ = app.emit(
                        AUDIO_TRACK_ENDED_EVENT,
                        TrackEndedPayload { slot_id: *slot_id },
                    );
                }

                if active_count > 0 || was_active || !ended.is_empty() {
                    let slots = {
                        let guard = mixer.lock().unwrap_or_else(|e| e.into_inner());
                        guard.collect_active_ticks()
                    };
                    let (left, right) = atomics.read_levels();
                    let _ = app.emit(
                        AUDIO_TICK_EVENT,
                        AudioTickPayload {
                            slots,
                            levels: AudioLevels { left, right },
                            active_count,
                        },
                    );
                    was_active = active_count > 0;
                    tokio::time::sleep(Duration::from_millis(TICK_INTERVAL_ACTIVE_MS)).await;
                } else {
                    tokio::time::sleep(Duration::from_millis(TICK_INTERVAL_IDLE_MS)).await;
                }
            }
        });
    }
}

fn build_cpal_stream<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    mixer: Arc<Mutex<MixerCore>>,
) -> Result<cpal::Stream, String>
where
    T: SizedSample + FromSample<f32>,
{
    let channels = config.channels.max(1) as usize;
    let mut stereo_buf: Vec<f32> = Vec::new();

    device
        .build_output_stream(
            config,
            move |data: &mut [T], _| {
                let frames = data.len() / channels;
                let stereo_len = frames * 2;
                if stereo_buf.len() != stereo_len {
                    stereo_buf.resize(stereo_len, 0.0);
                }

                if let Ok(mut guard) = mixer.try_lock() {
                    guard.render_stereo_block(&mut stereo_buf);
                } else {
                    stereo_buf.fill(0.0);
                }

                for frame_idx in 0..frames {
                    let l = stereo_buf[frame_idx * 2];
                    let r = stereo_buf[frame_idx * 2 + 1];
                    let out_base = frame_idx * channels;
                    if channels == 1 {
                        data[out_base] = T::from_sample((l + r) * 0.5);
                    } else {
                        data[out_base] = T::from_sample(l);
                        data[out_base + 1] = T::from_sample(r);
                        for extra in 2..channels {
                            data[out_base + extra] = T::from_sample(0.0f32);
                        }
                    }
                }
            },
            |err| {
                eprintln!("[PlayMusic Audio] Output stream error: {}", err);
            },
            None,
        )
        .map_err(|e| format!("Failed building cpal output stream: {}", e))
}

/// Owns the platform `cpal::Stream` on a dedicated OS thread because `cpal::Stream`
/// is `!Send` on several backends while Tauri managed state requires `Send + Sync`.
fn spawn_cpal_host_thread(
    mixer: Arc<Mutex<MixerCore>>,
    atomics: Arc<MixerAtomics>,
) -> Option<mpsc::Sender<()>> {
    let (tx, rx) = mpsc::channel::<()>();
    let _ = thread::Builder::new()
        .name("playmusic-audio-host".to_string())
        .spawn(move || {
            let host = cpal::default_host();
            let Some(device) = host.default_output_device() else {
                eprintln!("[PlayMusic Audio] No default output device detected; running silent");
                let _ = rx.recv();
                return;
            };

            let Ok(supported) = device.default_output_config() else {
                eprintln!("[PlayMusic Audio] Could not read default output config");
                let _ = rx.recv();
                return;
            };

            let sample_format = supported.sample_format();
            let config: StreamConfig = supported.into();
            let device_sr = config.sample_rate.0.max(8_000);
            {
                let mut guard = mixer.lock().unwrap_or_else(|e| e.into_inner());
                guard.set_sample_rate(device_sr);
            }
            atomics.sample_rate.store(device_sr, Ordering::Release);

            let stream_result = match sample_format {
                SampleFormat::F32 => build_cpal_stream::<f32>(&device, &config, Arc::clone(&mixer)),
                SampleFormat::I16 => build_cpal_stream::<i16>(&device, &config, Arc::clone(&mixer)),
                SampleFormat::U16 => build_cpal_stream::<u16>(&device, &config, Arc::clone(&mixer)),
                SampleFormat::I32 => build_cpal_stream::<i32>(&device, &config, Arc::clone(&mixer)),
                other => Err(format!("Unsupported output sample format: {:?}", other)),
            };

            match stream_result {
                Ok(stream) => {
                    if let Err(err) = stream.play() {
                        eprintln!("[PlayMusic Audio] Failed starting output stream: {}", err);
                    }
                    // Keep stream alive until app shuts down and drops sender
                    let _ = rx.recv();
                    drop(stream);
                }
                Err(err) => {
                    eprintln!("[PlayMusic Audio] {}", err);
                    let _ = rx.recv();
                }
            }
        });
    Some(tx)
}

#[tauri::command]
pub async fn audio_load_path(
    state: State<'_, AudioEngineState>,
    slot_id: u32,
    file_path: String,
    cue_in_seconds: Option<f64>,
    cue_out_seconds: Option<f64>,
) -> Result<LoadedTrackInfo, String> {
    let cache_root = state.cache_root.clone();
    let sample_rate = state.atomics.sample_rate.load(Ordering::Acquire);
    let cue_in = cue_in_seconds.unwrap_or(0.0).max(0.0);
    let cue_out = cue_out_seconds.unwrap_or(0.0).max(0.0);
    let source = PathBuf::from(file_path);

    let (cached_path, pre) = tauri::async_runtime::spawn_blocking(move || {
        let cached = cache_audio_from_path(&cache_root, &source)?;
        let prebuffer = probe_and_prebuffer(&cached, cue_in, cue_out, sample_rate)?;
        Ok::<_, String>((cached, prebuffer))
    })
    .await
    .map_err(|e| format!("Audio loader task failed: {}", e))??;

    let duration_seconds = pre.duration_seconds;
    let cached_str = cached_path.to_string_lossy().to_string();
    {
        let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
        guard.set_loaded_track(slot_id, cached_path, pre);
    }

    Ok(LoadedTrackInfo {
        slot_id,
        duration_seconds,
        cached_path: cached_str,
    })
}

#[tauri::command]
pub async fn audio_load_bytes(
    state: State<'_, AudioEngineState>,
    slot_id: u32,
    file_name: String,
    bytes: Vec<u8>,
    cue_in_seconds: Option<f64>,
    cue_out_seconds: Option<f64>,
) -> Result<LoadedTrackInfo, String> {
    let cache_root = state.cache_root.clone();
    let sample_rate = state.atomics.sample_rate.load(Ordering::Acquire);
    let cue_in = cue_in_seconds.unwrap_or(0.0).max(0.0);
    let cue_out = cue_out_seconds.unwrap_or(0.0).max(0.0);

    let (cached_path, pre) = tauri::async_runtime::spawn_blocking(move || {
        let cached = cache_audio_from_bytes(&cache_root, &file_name, &bytes)?;
        drop(bytes);
        let prebuffer = probe_and_prebuffer(&cached, cue_in, cue_out, sample_rate)?;
        Ok::<_, String>((cached, prebuffer))
    })
    .await
    .map_err(|e| format!("Audio byte loader task failed: {}", e))??;

    let duration_seconds = pre.duration_seconds;
    let cached_str = cached_path.to_string_lossy().to_string();
    {
        let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
        guard.set_loaded_track(slot_id, cached_path, pre);
    }

    Ok(LoadedTrackInfo {
        slot_id,
        duration_seconds,
        cached_path: cached_str,
    })
}

#[tauri::command]
pub fn audio_play(state: State<'_, AudioEngineState>, slot_id: u32, fade_ms: u32) {
    let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
    guard.play(slot_id, fade_ms);
}

#[tauri::command]
pub fn audio_pause(state: State<'_, AudioEngineState>, slot_id: u32, fade_ms: u32) {
    let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
    guard.pause(slot_id, fade_ms);
}

#[tauri::command]
pub fn audio_stop(state: State<'_, AudioEngineState>, slot_id: u32, fade_ms: u32) {
    let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
    guard.stop(slot_id, fade_ms);
}

#[tauri::command]
pub fn audio_restart(state: State<'_, AudioEngineState>, slot_id: u32, fade_ms: u32) {
    let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
    guard.restart(slot_id, fade_ms);
}

#[tauri::command]
pub fn audio_seek(state: State<'_, AudioEngineState>, slot_id: u32, target_seconds: f64) {
    let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
    guard.seek(slot_id, target_seconds);
}

#[tauri::command]
pub fn audio_set_volume(state: State<'_, AudioEngineState>, slot_id: u32, volume: f32) {
    let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
    guard.set_volume(slot_id, volume);
}

#[tauri::command]
pub fn audio_set_mute(state: State<'_, AudioEngineState>, slot_id: u32, muted: bool) {
    let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
    guard.set_mute(slot_id, muted);
}

#[tauri::command]
pub fn audio_set_loop(state: State<'_, AudioEngineState>, slot_id: u32, is_looping: bool) {
    let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
    guard.set_loop(slot_id, is_looping);
}

#[tauri::command]
pub async fn audio_set_cue_in(
    state: State<'_, AudioEngineState>,
    slot_id: u32,
    cue_in_seconds: f64,
) -> Result<(), String> {
    let safe_cue = if cue_in_seconds.is_finite() {
        cue_in_seconds.max(0.0)
    } else {
        0.0
    };
    let (path_opt, cue_out) = {
        let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
        guard.set_cue_in(slot_id, safe_cue);
        let (_, out_sec) = guard.cue_points_for_slot(slot_id);
        (guard.cached_path_for_slot(slot_id), out_sec)
    };

    if let Some(cached_path) = path_opt {
        let sr = state.atomics.sample_rate.load(Ordering::Acquire);
        if let Ok(Ok(pre)) = tauri::async_runtime::spawn_blocking(move || {
            probe_and_prebuffer(&cached_path, safe_cue, cue_out, sr)
        })
        .await
        {
            let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
            guard.update_prebuffer(slot_id, pre);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn audio_set_cue_out(
    state: State<'_, AudioEngineState>,
    slot_id: u32,
    cue_out_seconds: f64,
) -> Result<(), String> {
    let safe_cue_out = if cue_out_seconds.is_finite() {
        cue_out_seconds.max(0.0)
    } else {
        0.0
    };
    let (path_opt, cue_in) = {
        let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
        guard.set_cue_out(slot_id, safe_cue_out);
        let (in_sec, _) = guard.cue_points_for_slot(slot_id);
        (guard.cached_path_for_slot(slot_id), in_sec)
    };

    if let Some(cached_path) = path_opt {
        let sr = state.atomics.sample_rate.load(Ordering::Acquire);
        if let Ok(Ok(pre)) = tauri::async_runtime::spawn_blocking(move || {
            probe_and_prebuffer(&cached_path, cue_in, safe_cue_out, sr)
        })
        .await
        {
            let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
            guard.update_prebuffer(slot_id, pre);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn audio_set_master_volume(state: State<'_, AudioEngineState>, volume: f32) {
    let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
    guard.set_master_volume(volume);
}

#[tauri::command]
pub fn audio_set_duck_ratio(state: State<'_, AudioEngineState>, ratio: f32, fade_ms: u32) {
    let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
    guard.set_duck_ratio(ratio, fade_ms);
}

#[tauri::command]
pub fn audio_set_exclusive_mode(state: State<'_, AudioEngineState>, enabled: bool) {
    let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
    guard.set_exclusive_mode(enabled);
}

#[tauri::command]
pub fn audio_panic_mute_all(state: State<'_, AudioEngineState>, fade_ms: u32) {
    let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
    guard.panic_mute_all(fade_ms);
}

#[tauri::command]
pub fn audio_remove_channel(state: State<'_, AudioEngineState>, slot_id: u32) {
    let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
    guard.remove_channel(slot_id);
}

#[tauri::command]
pub fn audio_reset_all(state: State<'_, AudioEngineState>) {
    let mut guard = state.mixer.lock().unwrap_or_else(|e| e.into_inner());
    guard.reset_all();
}

#[tauri::command]
pub fn audio_get_levels(state: State<'_, AudioEngineState>) -> AudioLevels {
    let (left, right) = state.atomics.read_levels();
    AudioLevels { left, right }
}
