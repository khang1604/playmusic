use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;

use ringbuf::traits::{Consumer, Split};
use ringbuf::{HeapCons, HeapRb};
use serde::Serialize;

use super::decoder::{
    resolve_effective_end, spawn_stream_decoder, PrebufferedTrack, STREAM_RING_SECONDS,
};

const FADE_SILENCE_THRESHOLD: f32 = 0.0005;
const VU_GAIN_MULTIPLIER: f32 = 2.4;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PlaybackStatus {
    Idle,
    Playing,
    Paused,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FadeAction {
    None,
    Pause,
    Stop,
}

pub struct MixerAtomics {
    pub sample_rate: AtomicU32,
    pub active_playing_count: AtomicUsize,
    pub level_left_bits: AtomicU32,
    pub level_right_bits: AtomicU32,
}

impl MixerAtomics {
    pub fn new(sample_rate: u32) -> Self {
        Self {
            sample_rate: AtomicU32::new(sample_rate.max(8_000)),
            active_playing_count: AtomicUsize::new(0),
            level_left_bits: AtomicU32::new(0.0f32.to_bits()),
            level_right_bits: AtomicU32::new(0.0f32.to_bits()),
        }
    }

    pub fn read_levels(&self) -> (f32, f32) {
        (
            f32::from_bits(self.level_left_bits.load(Ordering::Relaxed)),
            f32::from_bits(self.level_right_bits.load(Ordering::Relaxed)),
        )
    }

    pub fn write_levels(&self, left: f32, right: f32) {
        self.level_left_bits.store(left.to_bits(), Ordering::Relaxed);
        self.level_right_bits.store(right.to_bits(), Ordering::Relaxed);
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlotTickState {
    pub id: u32,
    pub status: PlaybackStatus,
    pub current_time: f64,
    pub remaining_time: f64,
    pub duration_seconds: f64,
    pub has_audio: bool,
}

#[derive(Clone)]
pub struct LoadedSlotTrack {
    pub cached_path: PathBuf,
    pub duration_seconds: f64,
    pub prebuffer_pcm: Arc<Vec<f32>>,
    pub prebuffer_cue_in: f64,
    pub prebuffer_cue_out: f64,
    pub prebuffer_end_seconds: f64,
    pub prebuffer_reached_eof: bool,
}

struct ActivePlayback {
    prebuffer: Option<(Arc<Vec<f32>>, usize)>,
    consumer: Option<HeapCons<f32>>,
    cancel: Arc<AtomicBool>,
    eof: Arc<AtomicBool>,
    is_looping: Arc<AtomicBool>,
}

impl ActivePlayback {
    fn stop_worker(&self) {
        self.cancel.store(true, Ordering::Release);
    }

    fn reset_prebuffer_cursor(&mut self) {
        if let Some((_, idx)) = self.prebuffer.as_mut() {
            *idx = 0;
        }
    }

    fn next_stereo_frame(&mut self, slot_is_looping: bool) -> Option<(f32, f32)> {
        if let Some((pcm, idx)) = self.prebuffer.as_mut() {
            if *idx + 1 < pcm.len() {
                let l = pcm[*idx];
                let r = pcm[*idx + 1];
                *idx += 2;
                return Some((l, r));
            }
            if self.consumer.is_none() && slot_is_looping && pcm.len() >= 2 {
                *idx = 2;
                return Some((pcm[0], pcm[1]));
            }
            self.prebuffer = None;
        }

        if let Some(cons) = self.consumer.as_mut() {
            let mut frame = [0.0f32; 2];
            let got = cons.pop_slice(&mut frame);
            if got == 2 {
                return Some((frame[0], frame[1]));
            }
            if !self.eof.load(Ordering::Acquire) {
                return Some((0.0, 0.0));
            }
            return None;
        }

        None
    }
}

impl Drop for ActivePlayback {
    fn drop(&mut self) {
        self.stop_worker();
    }
}

struct SlotChannel {
    id: u32,
    track: Option<LoadedSlotTrack>,
    status: PlaybackStatus,
    position_frames: u64,
    cue_in_seconds: f64,
    cue_out_seconds: f64,
    volume: f32,
    is_muted: bool,
    is_looping: bool,
    fade_gain: f32,
    fade_step: f32,
    fade_action: FadeAction,
    active: Option<ActivePlayback>,
}

impl SlotChannel {
    fn new(id: u32) -> Self {
        Self {
            id,
            track: None,
            status: PlaybackStatus::Idle,
            position_frames: 0,
            cue_in_seconds: 0.0,
            cue_out_seconds: 0.0,
            volume: 1.0,
            is_muted: false,
            is_looping: false,
            fade_gain: 1.0,
            fade_step: 0.0,
            fade_action: FadeAction::None,
            active: None,
        }
    }

    fn clear_active_stream(&mut self) {
        if let Some(active) = self.active.take() {
            active.stop_worker();
        }
    }

    fn cue_frames(&self, sample_rate: u32) -> u64 {
        (self.cue_in_seconds.max(0.0) * sample_rate as f64).round() as u64
    }

    fn has_active_cue_out(&self) -> bool {
        let dur = self
            .track
            .as_ref()
            .map(|t| t.duration_seconds)
            .unwrap_or(0.0);
        self.cue_out_seconds > self.cue_in_seconds + 0.01
            && (dur <= 0.0 || self.cue_out_seconds < dur)
    }

    fn effective_end_seconds(&self) -> f64 {
        let dur = self
            .track
            .as_ref()
            .map(|t| t.duration_seconds)
            .unwrap_or(0.0);
        resolve_effective_end(dur, self.cue_in_seconds, self.cue_out_seconds)
    }

    fn effective_end_frames(&self, sample_rate: u32) -> u64 {
        (self.effective_end_seconds().max(0.0) * sample_rate as f64).round() as u64
    }

    fn to_tick_state(&self, sample_rate: u32) -> SlotTickState {
        let duration_seconds = self.track.as_ref().map(|t| t.duration_seconds).unwrap_or(0.0);
        let effective_end = self.effective_end_seconds();
        let raw_time = self.position_frames as f64 / sample_rate.max(1) as f64;
        let upper_bound = if effective_end > 0.0 {
            effective_end
        } else {
            duration_seconds
        };
        let current_time = if upper_bound > 0.0 {
            raw_time.clamp(0.0, upper_bound)
        } else {
            raw_time.max(0.0)
        };
        let remaining_time = (effective_end - current_time).max(0.0);

        SlotTickState {
            id: self.id,
            status: self.status,
            current_time,
            remaining_time,
            duration_seconds,
            has_audio: self.track.is_some(),
        }
    }
}

pub struct MixerCore {
    sample_rate: u32,
    master_volume: f32,
    duck_gain: f32,
    duck_target: f32,
    duck_step: f32,
    exclusive_mode: bool,
    channels: HashMap<u32, SlotChannel>,
    pending_ended_slots: Vec<u32>,
    atomics: Arc<MixerAtomics>,
}

impl MixerCore {
    pub fn new(sample_rate: u32, atomics: Arc<MixerAtomics>) -> Self {
        Self {
            sample_rate: sample_rate.max(8_000),
            master_volume: 1.0,
            duck_gain: 1.0,
            duck_target: 1.0,
            duck_step: 0.0,
            exclusive_mode: false,
            channels: HashMap::new(),
            pending_ended_slots: Vec::new(),
            atomics,
        }
    }

    pub fn set_sample_rate(&mut self, sample_rate: u32) {
        self.sample_rate = sample_rate.max(8_000);
        self.atomics
            .sample_rate
            .store(self.sample_rate, Ordering::Release);
    }

    fn get_or_create_channel(&mut self, slot_id: u32) -> &mut SlotChannel {
        self.channels
            .entry(slot_id)
            .or_insert_with(|| SlotChannel::new(slot_id))
    }

    fn sync_active_count(&self) {
        let count = self
            .channels
            .values()
            .filter(|ch| ch.status == PlaybackStatus::Playing)
            .count();
        self.atomics
            .active_playing_count
            .store(count, Ordering::Release);
        if count == 0 {
            self.atomics.write_levels(0.0, 0.0);
        }
    }

    pub fn set_loaded_track(&mut self, slot_id: u32, cached_path: PathBuf, pre: PrebufferedTrack) {
        let sr = self.sample_rate;
        let ch = self.get_or_create_channel(slot_id);
        ch.clear_active_stream();
        ch.status = PlaybackStatus::Idle;
        ch.cue_in_seconds = pre.cue_in_seconds;
        ch.cue_out_seconds = pre.cue_out_seconds;
        ch.position_frames = ch.cue_frames(sr);
        ch.fade_gain = 1.0;
        ch.fade_step = 0.0;
        ch.fade_action = FadeAction::None;
        ch.track = Some(LoadedSlotTrack {
            cached_path,
            duration_seconds: pre.duration_seconds,
            prebuffer_pcm: pre.prebuffer_pcm,
            prebuffer_cue_in: pre.cue_in_seconds,
            prebuffer_cue_out: pre.cue_out_seconds,
            prebuffer_end_seconds: pre.prebuffer_end_seconds,
            prebuffer_reached_eof: pre.reached_eof,
        });
        self.sync_active_count();
    }

    pub fn update_prebuffer(&mut self, slot_id: u32, pre: PrebufferedTrack) {
        let sr = self.sample_rate;
        if let Some(ch) = self.channels.get_mut(&slot_id) {
            if let Some(track) = ch.track.as_mut() {
                track.prebuffer_pcm = pre.prebuffer_pcm;
                track.prebuffer_cue_in = pre.cue_in_seconds;
                track.prebuffer_cue_out = pre.cue_out_seconds;
                track.prebuffer_end_seconds = pre.prebuffer_end_seconds;
                track.prebuffer_reached_eof = pre.reached_eof;
            }
            if ch.status == PlaybackStatus::Idle {
                ch.position_frames = ch.cue_frames(sr);
            }
        }
    }

    pub fn cue_points_for_slot(&self, slot_id: u32) -> (f64, f64) {
        self.channels
            .get(&slot_id)
            .map(|c| (c.cue_in_seconds, c.cue_out_seconds))
            .unwrap_or((0.0, 0.0))
    }

    pub fn cached_path_for_slot(&self, slot_id: u32) -> Option<PathBuf> {
        self.channels
            .get(&slot_id)
            .and_then(|c| c.track.as_ref().map(|t| t.cached_path.clone()))
    }

    fn build_active_playback(
        slot_id: u32,
        track: &LoadedSlotTrack,
        start_seconds: f64,
        cue_in_seconds: f64,
        cue_out_seconds: f64,
        is_looping: bool,
        sample_rate: u32,
    ) -> ActivePlayback {
        let cancel = Arc::new(AtomicBool::new(false));
        let eof = Arc::new(AtomicBool::new(false));
        let loop_flag = Arc::new(AtomicBool::new(is_looping));

        let normalized_cue_out = if cue_out_seconds.is_finite()
            && cue_out_seconds > cue_in_seconds + 0.01
            && (track.duration_seconds <= 0.0 || cue_out_seconds < track.duration_seconds)
        {
            cue_out_seconds
        } else {
            0.0
        };

        let use_prebuffer = (start_seconds - track.prebuffer_cue_in).abs() < 0.02
            && (normalized_cue_out - track.prebuffer_cue_out).abs() < 0.02
            && !track.prebuffer_pcm.is_empty();

        let needs_streamer = if use_prebuffer {
            !track.prebuffer_reached_eof
        } else {
            true
        };

        let consumer = if needs_streamer {
            let stream_start = if use_prebuffer {
                track.prebuffer_end_seconds
            } else {
                start_seconds
            };

            let ring_capacity = sample_rate as usize * 2 * STREAM_RING_SECONDS;
            let rb = HeapRb::<f32>::new(ring_capacity.max(16_384));
            let (prod, cons) = rb.split();
            spawn_stream_decoder(
                slot_id,
                track.cached_path.clone(),
                stream_start,
                cue_in_seconds,
                normalized_cue_out,
                Arc::clone(&loop_flag),
                sample_rate,
                Arc::clone(&cancel),
                Arc::clone(&eof),
                prod,
            );
            Some(cons)
        } else {
            eof.store(true, Ordering::Release);
            None
        };

        ActivePlayback {
            prebuffer: if use_prebuffer {
                Some((Arc::clone(&track.prebuffer_pcm), 0))
            } else {
                None
            },
            consumer,
            cancel,
            eof,
            is_looping: loop_flag,
        }
    }

    pub fn play(&mut self, slot_id: u32, fade_ms: u32) {
        let sr = self.sample_rate;
        let exclusive = self.exclusive_mode;

        let already_playing = self
            .channels
            .get(&slot_id)
            .map(|c| c.status == PlaybackStatus::Playing && c.fade_action == FadeAction::None)
            .unwrap_or(false);
        if already_playing {
            return;
        }

        let has_track = self
            .channels
            .get(&slot_id)
            .and_then(|c| c.track.as_ref())
            .is_some();
        if !has_track {
            return;
        }

        if exclusive {
            let others: Vec<u32> = self
                .channels
                .iter()
                .filter(|(&id, ch)| id != slot_id && ch.status == PlaybackStatus::Playing)
                .map(|(&id, _)| id)
                .collect();
            for other_id in others {
                self.stop(other_id, fade_ms);
            }
        }

        let ch = self.get_or_create_channel(slot_id);
        let Some(track) = ch.track.clone() else {
            return;
        };

        let effective_end = ch.effective_end_seconds();
        let mut start_seconds = if ch.status == PlaybackStatus::Paused {
            ch.position_frames as f64 / sr as f64
        } else {
            ch.cue_in_seconds
        };
        if effective_end > 0.0 && start_seconds >= effective_end {
            start_seconds = if ch.cue_in_seconds < effective_end {
                ch.cue_in_seconds
            } else {
                0.0
            };
        }

        let cue_in = ch.cue_in_seconds;
        let cue_out = ch.cue_out_seconds;
        let is_looping = ch.is_looping;
        ch.clear_active_stream();
        ch.active = Some(Self::build_active_playback(
            slot_id,
            &track,
            start_seconds,
            cue_in,
            cue_out,
            is_looping,
            sr,
        ));
        ch.position_frames = (start_seconds * sr as f64).round() as u64;
        ch.status = PlaybackStatus::Playing;
        ch.fade_gain = 1.0;
        ch.fade_step = 0.0;
        ch.fade_action = FadeAction::None;
        self.sync_active_count();
    }

    pub fn pause(&mut self, slot_id: u32, fade_ms: u32) {
        let sr = self.sample_rate;
        let Some(ch) = self.channels.get_mut(&slot_id) else {
            return;
        };
        if ch.status != PlaybackStatus::Playing {
            return;
        }
        if fade_ms == 0 {
            ch.clear_active_stream();
            ch.status = PlaybackStatus::Paused;
            ch.fade_gain = 1.0;
            ch.fade_step = 0.0;
            ch.fade_action = FadeAction::None;
        } else {
            let frames = ((fade_ms as f64 / 1000.0) * sr as f64).max(1.0) as f32;
            ch.fade_step = -(ch.fade_gain / frames);
            ch.fade_action = FadeAction::Pause;
        }
        self.sync_active_count();
    }

    pub fn stop(&mut self, slot_id: u32, fade_ms: u32) {
        let sr = self.sample_rate;
        let Some(ch) = self.channels.get_mut(&slot_id) else {
            return;
        };
        if ch.status != PlaybackStatus::Playing || fade_ms == 0 {
            ch.clear_active_stream();
            ch.status = PlaybackStatus::Idle;
            ch.position_frames = ch.cue_frames(sr);
            ch.fade_gain = 1.0;
            ch.fade_step = 0.0;
            ch.fade_action = FadeAction::None;
        } else {
            let frames = ((fade_ms as f64 / 1000.0) * sr as f64).max(1.0) as f32;
            ch.fade_step = -(ch.fade_gain / frames);
            ch.fade_action = FadeAction::Stop;
        }
        self.sync_active_count();
    }

    pub fn restart(&mut self, slot_id: u32, fade_ms: u32) {
        self.stop(slot_id, 0);
        self.play(slot_id, fade_ms);
    }

    pub fn seek(&mut self, slot_id: u32, target_seconds: f64) {
        let sr = self.sample_rate;
        let Some(ch) = self.channels.get_mut(&slot_id) else {
            return;
        };
        let Some(track) = ch.track.clone() else {
            return;
        };
        let max_seek = ch.effective_end_seconds().max(0.0);
        let clamped = target_seconds.clamp(0.0, max_seek);
        ch.position_frames = (clamped * sr as f64).round() as u64;

        if ch.status == PlaybackStatus::Playing {
            let cue_in = ch.cue_in_seconds;
            let cue_out = ch.cue_out_seconds;
            let is_looping = ch.is_looping;
            ch.clear_active_stream();
            ch.active = Some(Self::build_active_playback(
                slot_id,
                &track,
                clamped,
                cue_in,
                cue_out,
                is_looping,
                sr,
            ));
            ch.fade_gain = 1.0;
            ch.fade_step = 0.0;
            ch.fade_action = FadeAction::None;
        }
    }

    pub fn set_volume(&mut self, slot_id: u32, volume: f32) {
        let ch = self.get_or_create_channel(slot_id);
        ch.volume = if volume.is_finite() {
            volume.clamp(0.0, 2.0)
        } else {
            1.0
        };
    }

    pub fn set_mute(&mut self, slot_id: u32, muted: bool) {
        let ch = self.get_or_create_channel(slot_id);
        ch.is_muted = muted;
    }

    pub fn set_loop(&mut self, slot_id: u32, is_looping: bool) {
        let ch = self.get_or_create_channel(slot_id);
        ch.is_looping = is_looping;
        if let Some(active) = ch.active.as_ref() {
            active.is_looping.store(is_looping, Ordering::Release);
        }
    }

    pub fn set_cue_in(&mut self, slot_id: u32, cue_in_seconds: f64) {
        let sr = self.sample_rate;
        let ch = self.get_or_create_channel(slot_id);
        ch.cue_in_seconds = if cue_in_seconds.is_finite() {
            cue_in_seconds.max(0.0)
        } else {
            0.0
        };
        if ch.status == PlaybackStatus::Idle {
            ch.position_frames = ch.cue_frames(sr);
        }
    }

    pub fn set_cue_out(&mut self, slot_id: u32, cue_out_seconds: f64) {
        let sr = self.sample_rate;
        let ch = self.get_or_create_channel(slot_id);
        ch.cue_out_seconds = if cue_out_seconds.is_finite() {
            cue_out_seconds.max(0.0)
        } else {
            0.0
        };
        if ch.status == PlaybackStatus::Playing {
            if let Some(track) = ch.track.clone() {
                let effective_end = ch.effective_end_seconds();
                let cur_secs = ch.position_frames as f64 / sr.max(1) as f64;
                if effective_end <= 0.0 || cur_secs < effective_end {
                    let cue_in = ch.cue_in_seconds;
                    let cue_out = ch.cue_out_seconds;
                    let is_looping = ch.is_looping;
                    ch.clear_active_stream();
                    ch.active = Some(Self::build_active_playback(
                        slot_id,
                        &track,
                        cur_secs,
                        cue_in,
                        cue_out,
                        is_looping,
                        sr,
                    ));
                }
            }
        }
    }

    pub fn set_master_volume(&mut self, volume: f32) {
        self.master_volume = if volume.is_finite() {
            volume.clamp(0.0, 2.0)
        } else {
            1.0
        };
    }

    pub fn set_duck_ratio(&mut self, ratio: f32, fade_ms: u32) {
        let clamped = if ratio.is_finite() {
            ratio.clamp(0.0, 1.0)
        } else {
            1.0
        };
        self.duck_target = clamped;
        if fade_ms == 0 {
            self.duck_gain = clamped;
            self.duck_step = 0.0;
        } else {
            let frames = ((fade_ms as f64 / 1000.0) * self.sample_rate as f64).max(1.0) as f32;
            self.duck_step = (clamped - self.duck_gain) / frames;
        }
    }

    pub fn set_exclusive_mode(&mut self, enabled: bool) {
        self.exclusive_mode = enabled;
    }

    pub fn panic_mute_all(&mut self, fade_ms: u32) {
        let playing_ids: Vec<u32> = self
            .channels
            .iter()
            .filter(|(_, ch)| ch.status == PlaybackStatus::Playing)
            .map(|(&id, _)| id)
            .collect();
        for id in playing_ids {
            self.stop(id, fade_ms);
        }
        self.sync_active_count();
    }

    pub fn remove_channel(&mut self, slot_id: u32) {
        if let Some(mut ch) = self.channels.remove(&slot_id) {
            ch.clear_active_stream();
        }
        self.sync_active_count();
    }

    pub fn reset_all(&mut self) {
        for ch in self.channels.values_mut() {
            ch.clear_active_stream();
        }
        self.channels.clear();
        self.pending_ended_slots.clear();
        self.duck_gain = 1.0;
        self.duck_target = 1.0;
        self.duck_step = 0.0;
        self.sync_active_count();
    }

    pub fn take_ended_slots(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.pending_ended_slots)
    }

    pub fn collect_active_ticks(&self) -> Vec<SlotTickState> {
        self.channels
            .values()
            .filter(|ch| ch.track.is_some())
            .map(|ch| ch.to_tick_state(self.sample_rate))
            .collect()
    }

    fn advance_duck_gain(&mut self) -> f32 {
        if self.duck_step != 0.0 {
            self.duck_gain += self.duck_step;
            let reached = (self.duck_step > 0.0 && self.duck_gain >= self.duck_target)
                || (self.duck_step < 0.0 && self.duck_gain <= self.duck_target);
            if reached {
                self.duck_gain = self.duck_target;
                self.duck_step = 0.0;
            }
        }
        self.duck_gain
    }

    /// Mixes all active polyphonic channels into an interleaved stereo `f32` buffer.
    pub fn render_stereo_block(&mut self, out_stereo: &mut [f32]) {
        out_stereo.fill(0.0);
        let frames = out_stereo.len() / 2;
        if frames == 0 {
            return;
        }

        let sr = self.sample_rate;
        let mut any_changed = false;

        for ch in self.channels.values_mut() {
            if ch.status != PlaybackStatus::Playing {
                continue;
            }
            let cue_frames = ch.cue_frames(sr);
            let end_frames = ch.effective_end_frames(sr);
            let loop_span = end_frames.saturating_sub(cue_frames);
            let hard_cut_active = ch.has_active_cue_out();
            let base_gain = if ch.is_muted { 0.0 } else { ch.volume };

            for frame_idx in 0..frames {
                if hard_cut_active && end_frames > cue_frames && ch.position_frames >= end_frames {
                    if ch.is_looping && loop_span > 0 {
                        ch.position_frames = cue_frames;
                        if let Some(active) = ch.active.as_mut() {
                            active.reset_prebuffer_cursor();
                        }
                    } else {
                        ch.clear_active_stream();
                        ch.status = PlaybackStatus::Idle;
                        ch.position_frames = cue_frames;
                        ch.fade_gain = 1.0;
                        ch.fade_step = 0.0;
                        let was_fading_out = ch.fade_action != FadeAction::None;
                        ch.fade_action = FadeAction::None;
                        if !was_fading_out {
                            self.pending_ended_slots.push(ch.id);
                        }
                        any_changed = true;
                        break;
                    }
                }

                let sample_pair = match ch.active.as_mut() {
                    Some(active) => active.next_stereo_frame(ch.is_looping),
                    None => None,
                };

                let Some((l, r)) = sample_pair else {
                    ch.clear_active_stream();
                    ch.status = PlaybackStatus::Idle;
                    ch.position_frames = cue_frames;
                    ch.fade_gain = 1.0;
                    ch.fade_step = 0.0;
                    let was_fading_out = ch.fade_action != FadeAction::None;
                    ch.fade_action = FadeAction::None;
                    if !was_fading_out {
                        self.pending_ended_slots.push(ch.id);
                    }
                    any_changed = true;
                    break;
                };

                let gain = base_gain * ch.fade_gain;
                out_stereo[frame_idx * 2] += l * gain;
                out_stereo[frame_idx * 2 + 1] += r * gain;

                ch.position_frames = ch.position_frames.saturating_add(1);
                if ch.is_looping && loop_span > 0 && ch.position_frames >= end_frames {
                    ch.position_frames =
                        cue_frames + ((ch.position_frames - cue_frames) % loop_span);
                }

                if ch.fade_action != FadeAction::None {
                    ch.fade_gain = (ch.fade_gain + ch.fade_step).max(0.0);
                    if ch.fade_gain <= FADE_SILENCE_THRESHOLD {
                        let action = ch.fade_action;
                        ch.clear_active_stream();
                        ch.fade_gain = 1.0;
                        ch.fade_step = 0.0;
                        ch.fade_action = FadeAction::None;
                        match action {
                            FadeAction::Pause => ch.status = PlaybackStatus::Paused,
                            FadeAction::Stop => {
                                ch.status = PlaybackStatus::Idle;
                                ch.position_frames = cue_frames;
                            }
                            FadeAction::None => {}
                        }
                        any_changed = true;
                        break;
                    }
                }
            }
        }

        let mut sum_sq_l = 0.0f32;
        let mut sum_sq_r = 0.0f32;
        for frame_idx in 0..frames {
            let master_scale = self.master_volume * self.advance_duck_gain();
            let l = (out_stereo[frame_idx * 2] * master_scale).clamp(-1.0, 1.0);
            let r = (out_stereo[frame_idx * 2 + 1] * master_scale).clamp(-1.0, 1.0);
            out_stereo[frame_idx * 2] = l;
            out_stereo[frame_idx * 2 + 1] = r;
            sum_sq_l += l * l;
            sum_sq_r += r * r;
        }

        let rms_l = ((sum_sq_l / frames as f32).sqrt() * VU_GAIN_MULTIPLIER).clamp(0.0, 1.0);
        let rms_r = ((sum_sq_r / frames as f32).sqrt() * VU_GAIN_MULTIPLIER).clamp(0.0, 1.0);
        let final_r = if rms_r > 0.005 { rms_r } else { rms_l };
        self.atomics.write_levels(rms_l, final_r);

        if any_changed {
            self.sync_active_count();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_prebuffer(frames: usize, value: f32) -> PrebufferedTrack {
        let mut pcm = Vec::with_capacity(frames * 2);
        for _ in 0..frames {
            pcm.push(value);
            pcm.push(value);
        }
        PrebufferedTrack {
            duration_seconds: frames as f64 / 48_000.0,
            cue_in_seconds: 0.0,
            cue_out_seconds: 0.0,
            prebuffer_pcm: Arc::new(pcm),
            prebuffer_end_seconds: frames as f64 / 48_000.0,
            reached_eof: true,
        }
    }

    #[test]
    fn mixes_polyphonic_channels_applies_ducking_and_emits_track_ended() {
        let atomics = Arc::new(MixerAtomics::new(48_000));
        let mut mixer = MixerCore::new(48_000, Arc::clone(&atomics));
        mixer.set_loaded_track(1, PathBuf::from("a.wav"), fake_prebuffer(4, 0.4));
        mixer.set_loaded_track(2, PathBuf::from("b.wav"), fake_prebuffer(8, 0.2));

        mixer.set_duck_ratio(0.5, 0);
        mixer.play(1, 0);
        mixer.play(2, 0);
        assert_eq!(atomics.active_playing_count.load(Ordering::Acquire), 2);

        let mut block = vec![0.0f32; 12]; // 6 stereo frames
        mixer.render_stereo_block(&mut block);

        // First 4 frames: (0.4 + 0.2) * 0.5 = 0.3; frames 4..6: 0.2 * 0.5 = 0.1
        assert!((block[0] - 0.3).abs() < 1e-5);
        assert!((block[8] - 0.1).abs() < 1e-5);
        assert_eq!(mixer.take_ended_slots(), vec![1]);
        assert_eq!(atomics.active_playing_count.load(Ordering::Acquire), 1);
    }

    #[test]
    fn exclusive_mode_stops_previous_slot_and_panic_silences_all() {
        let atomics = Arc::new(MixerAtomics::new(48_000));
        let mut mixer = MixerCore::new(48_000, Arc::clone(&atomics));
        mixer.set_exclusive_mode(true);
        mixer.set_loaded_track(1, PathBuf::from("a.wav"), fake_prebuffer(100, 0.5));
        mixer.set_loaded_track(2, PathBuf::from("b.wav"), fake_prebuffer(100, 0.5));

        mixer.play(1, 0);
        mixer.play(2, 0);
        assert_eq!(atomics.active_playing_count.load(Ordering::Acquire), 1);

        mixer.panic_mute_all(0);
        assert_eq!(atomics.active_playing_count.load(Ordering::Acquire), 0);
    }

    #[test]
    fn enforces_hard_cut_cue_out_and_loops_between_cue_in_and_cue_out() {
        let atomics = Arc::new(MixerAtomics::new(48_000));
        let mut mixer = MixerCore::new(48_000, Arc::clone(&atomics));
        let mut pre = fake_prebuffer(4_800, 0.5); // 0.10s at 48 kHz
        pre.cue_in_seconds = 0.02; // frame 960
        pre.cue_out_seconds = 0.05; // frame 2400 -> 1440 active frames (0.03s)
        mixer.set_loaded_track(1, PathBuf::from("cut.wav"), pre);

        mixer.play(1, 0);
        let mut block = vec![0.0f32; 4_000]; // 2000 stereo frames (> 1440 active frames)
        mixer.render_stereo_block(&mut block);

        // Plays active frames 0..1439 (0.5) then hard cuts cleanly at frame 1440 with track-ended emitted
        assert!((block[0] - 0.5).abs() < 1e-5);
        assert!((block[1_439 * 2] - 0.5).abs() < 1e-5);
        assert!(block[1_440 * 2].abs() < 1e-6);
        assert_eq!(mixer.take_ended_slots(), vec![1]);
        assert_eq!(atomics.active_playing_count.load(Ordering::Acquire), 0);

        // Verify loop wraps strictly back to cue_in_seconds continuously without gap
        mixer.set_loop(1, true);
        mixer.play(1, 0);
        mixer.render_stereo_block(&mut block);
        assert!((block[1_440 * 2] - 0.5).abs() < 1e-5);
        assert!((block[1_999 * 2] - 0.5).abs() < 1e-5);
        assert!(mixer.take_ended_slots().is_empty());
        assert_eq!(atomics.active_playing_count.load(Ordering::Acquire), 1);
    }
}
