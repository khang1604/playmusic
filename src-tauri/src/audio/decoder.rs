use std::fs::File;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use ringbuf::traits::{Observer, Producer};
use ringbuf::HeapProd;
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{Decoder, DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::{Time, TimeBase};

pub const PREBUFFER_SECONDS: f64 = 1.5;
pub const STREAM_RING_SECONDS: usize = 2;
const DECODER_IDLE_SLEEP_MS: u64 = 4;

#[derive(Debug, Clone)]
pub struct PrebufferedTrack {
    pub duration_seconds: f64,
    pub cue_in_seconds: f64,
    pub cue_out_seconds: f64,
    pub prebuffer_pcm: Arc<Vec<f32>>,
    pub prebuffer_end_seconds: f64,
    pub reached_eof: bool,
}

/// Resolves the effective playback end timestamp (seconds from track start).
/// Returns `cue_out` when `cue_out > cue_in + 0.01` and within duration; otherwise `duration_seconds`.
pub fn resolve_effective_end(duration_seconds: f64, cue_in: f64, cue_out: f64) -> f64 {
    let safe_dur = if duration_seconds.is_finite() && duration_seconds > 0.0 {
        duration_seconds
    } else {
        0.0
    };
    let safe_in = if cue_in.is_finite() && cue_in > 0.0 {
        cue_in
    } else {
        0.0
    };
    let safe_out = if cue_out.is_finite() && cue_out > 0.0 {
        cue_out
    } else {
        0.0
    };

    if safe_out > safe_in + 0.01 && (safe_dur <= 0.0 || safe_out < safe_dur) {
        safe_out
    } else {
        safe_dur
    }
}

pub struct OpenedMedia {
    pub format: Box<dyn FormatReader>,
    pub decoder: Box<dyn Decoder>,
    pub track_id: u32,
    pub sample_rate: u32,
    pub n_frames: Option<u64>,
    pub time_base: Option<TimeBase>,
}

pub fn seconds_to_symphonia_time(seconds: f64) -> Time {
    let clamped = if seconds.is_finite() && seconds > 0.0 {
        seconds
    } else {
        0.0
    };
    let whole = clamped.floor() as u64;
    let frac = (clamped - whole as f64).clamp(0.0, 0.999_999);
    Time::new(whole, frac)
}

pub fn to_stereo_interleaved(samples: &[f32], channels: usize, out: &mut Vec<f32>) {
    out.clear();
    if channels == 0 || samples.is_empty() {
        return;
    }
    if channels == 2 {
        out.extend_from_slice(samples);
        return;
    }
    if channels == 1 {
        out.reserve(samples.len() * 2);
        for &s in samples {
            out.push(s);
            out.push(s);
        }
        return;
    }

    let frames = samples.len() / channels;
    out.reserve(frames * 2);
    for frame in 0..frames {
        let base = frame * channels;
        out.push(samples[base]);
        out.push(samples[base + 1]);
    }
}

/// Stateful stereo linear resampler maintaining single-frame cross-packet continuity.
pub struct StereoResampler {
    src_rate: u32,
    dst_rate: u32,
    step: f64,
    pos: f64,
    prev_frame: Option<[f32; 2]>,
}

impl StereoResampler {
    pub fn new(src_rate: u32, dst_rate: u32) -> Self {
        let safe_src = src_rate.max(1);
        let safe_dst = dst_rate.max(1);
        Self {
            src_rate: safe_src,
            dst_rate: safe_dst,
            step: safe_src as f64 / safe_dst as f64,
            pos: 0.0,
            prev_frame: None,
        }
    }

    pub fn reset(&mut self) {
        self.pos = 0.0;
        self.prev_frame = None;
    }

    pub fn push_interleaved(&mut self, input: &[f32], out: &mut Vec<f32>) {
        out.clear();
        let in_frames = input.len() / 2;
        if in_frames == 0 {
            return;
        }
        if self.src_rate == self.dst_rate {
            out.extend_from_slice(&input[..in_frames * 2]);
            return;
        }

        let limit = (in_frames as f64) - 1.0;
        while self.pos < limit {
            if self.pos < 0.0 {
                let t = (self.pos + 1.0) as f32;
                let prev = self.prev_frame.unwrap_or([input[0], input[1]]);
                out.push(prev[0] + (input[0] - prev[0]) * t);
                out.push(prev[1] + (input[1] - prev[1]) * t);
            } else {
                let idx = self.pos as usize;
                let t = (self.pos - idx as f64) as f32;
                let a0 = input[idx * 2];
                let a1 = input[idx * 2 + 1];
                let b0 = input[(idx + 1) * 2];
                let b1 = input[(idx + 1) * 2 + 1];
                out.push(a0 + (b0 - a0) * t);
                out.push(a1 + (b1 - a1) * t);
            }
            self.pos += self.step;
        }

        let last = (in_frames - 1) * 2;
        self.prev_frame = Some([input[last], input[last + 1]]);
        self.pos -= in_frames as f64;
    }
}

pub fn open_media_reader(path: &Path) -> Result<OpenedMedia, String> {
    let file = File::open(path)
        .map_err(|e| format!("Failed opening audio file '{}': {}", path.display(), e))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());

    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
        hint.with_extension(ext);
    }

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| format!("Unsupported or corrupted audio '{}': {}", path.display(), e))?;

    let format = probed.format;
    let track = format
        .default_track()
        .filter(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .or_else(|| {
            format
                .tracks()
                .iter()
                .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        })
        .ok_or_else(|| format!("No playable audio track in '{}'", path.display()))?;

    let track_id = track.id;
    let sample_rate = track.codec_params.sample_rate.unwrap_or(44_100);
    let n_frames = track.codec_params.n_frames;
    let time_base = track.codec_params.time_base;

    let decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("Failed creating codec decoder for '{}': {}", path.display(), e))?;

    Ok(OpenedMedia {
        format,
        decoder,
        track_id,
        sample_rate,
        n_frames,
        time_base,
    })
}

fn calc_duration_from_header(
    n_frames: Option<u64>,
    sample_rate: u32,
    time_base: Option<TimeBase>,
) -> Option<f64> {
    let frames = n_frames?;
    if frames == 0 {
        return None;
    }
    if let Some(tb) = time_base {
        let t = tb.calc_time(frames);
        let secs = t.seconds as f64 + t.frac;
        if secs.is_finite() && secs > 0.0 {
            return Some(secs);
        }
    }
    if sample_rate > 0 {
        return Some(frames as f64 / sample_rate as f64);
    }
    None
}

fn scan_packet_duration_seconds(path: &Path) -> Result<f64, String> {
    let mut media = open_media_reader(path)?;
    let mut total_dur: u64 = 0;

    loop {
        match media.format.next_packet() {
            Ok(packet) => {
                if packet.track_id() == media.track_id {
                    total_dur = total_dur.saturating_add(packet.dur());
                }
            }
            Err(SymphoniaError::IoError(err)) if err.kind() == ErrorKind::UnexpectedEof => break,
            Err(SymphoniaError::ResetRequired) => break,
            Err(_) => break,
        }
    }

    if let Some(tb) = media.time_base {
        let t = tb.calc_time(total_dur);
        return Ok((t.seconds as f64 + t.frac).max(0.0));
    }
    Ok(total_dur as f64 / media.sample_rate.max(1) as f64)
}

fn seek_to_seconds(media: &mut OpenedMedia, target_seconds: f64) -> f64 {
    if target_seconds <= 0.001 {
        let _ = media.format.seek(
            SeekMode::Accurate,
            SeekTo::Time {
                time: Time::new(0, 0.0),
                track_id: Some(media.track_id),
            },
        );
        media.decoder.reset();
        return 0.0;
    }

    let time = seconds_to_symphonia_time(target_seconds);
    match media.format.seek(
        SeekMode::Accurate,
        SeekTo::Time {
            time,
            track_id: Some(media.track_id),
        },
    ) {
        Ok(seeked) => {
            media.decoder.reset();
            if let Some(tb) = media.time_base {
                let actual = tb.calc_time(seeked.actual_ts);
                return (actual.seconds as f64 + actual.frac).max(0.0);
            }
            target_seconds
        }
        Err(_) => 0.0,
    }
}

/// Probes duration and decodes only a short 1.5s stereo PCM prebuffer starting at
/// `cue_in_seconds` (~576 KB at 48 kHz) clamped by `cue_out_seconds` so keypress playback begins in <1ms.
pub fn probe_and_prebuffer(
    path: &Path,
    cue_in_seconds: f64,
    cue_out_seconds: f64,
    target_sample_rate: u32,
) -> Result<PrebufferedTrack, String> {
    let mut media = open_media_reader(path)?;
    let duration_seconds = match calc_duration_from_header(
        media.n_frames,
        media.sample_rate,
        media.time_base,
    ) {
        Some(dur) => dur,
        None => scan_packet_duration_seconds(path)?,
    };

    let raw_cue = if cue_in_seconds.is_finite() {
        cue_in_seconds.max(0.0)
    } else {
        0.0
    };
    let safe_cue = if duration_seconds > 0.0 && raw_cue >= duration_seconds {
        0.0
    } else {
        raw_cue
    };

    let effective_end = resolve_effective_end(duration_seconds, safe_cue, cue_out_seconds);
    let has_active_cue_out = cue_out_seconds.is_finite()
        && cue_out_seconds > safe_cue + 0.01
        && (duration_seconds <= 0.0 || cue_out_seconds < duration_seconds);
    let normalized_cue_out = if has_active_cue_out { effective_end } else { 0.0 };

    let landed_seconds = seek_to_seconds(&mut media, safe_cue);
    let mut skip_output_frames = if safe_cue > landed_seconds + 0.01 {
        ((safe_cue - landed_seconds) * target_sample_rate as f64).round() as usize
    } else {
        0
    };

    let default_target_frames = (PREBUFFER_SECONDS * target_sample_rate as f64).round() as usize;
    let max_segment_frames =
        ((effective_end - safe_cue).max(0.0) * target_sample_rate as f64).round() as usize;
    let target_frames = if has_active_cue_out {
        default_target_frames.min(max_segment_frames)
    } else {
        default_target_frames
    };
    let target_samples = target_frames * 2;
    let mut prebuffer = Vec::with_capacity(target_samples);
    let mut resampler = StereoResampler::new(media.sample_rate, target_sample_rate);
    let mut stereo_scratch = Vec::new();
    let mut resampled_scratch = Vec::new();
    let mut sample_buf: Option<SampleBuffer<f32>> = None;
    let mut sample_buf_frames: usize = 0;
    let mut sample_buf_key: Option<(u32, usize)> = None;
    let mut reached_eof = false;

    while prebuffer.len() < target_samples {
        let packet = match media.format.next_packet() {
            Ok(pkt) => pkt,
            Err(SymphoniaError::IoError(err)) if err.kind() == ErrorKind::UnexpectedEof => {
                reached_eof = true;
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                media.decoder.reset();
                continue;
            }
            Err(_) => {
                reached_eof = true;
                break;
            }
        };

        if packet.track_id() != media.track_id {
            continue;
        }

        let decoded = match media.decoder.decode(&packet) {
            Ok(buf) => buf,
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(_) => break,
        };

        let spec = *decoded.spec();
        let channels = spec.channels.count();
        let needed_frames = decoded.capacity();
        let spec_key = (spec.rate, channels);
        if sample_buf.is_none()
            || sample_buf_frames < needed_frames
            || sample_buf_key != Some(spec_key)
        {
            sample_buf = Some(SampleBuffer::<f32>::new(needed_frames as u64, spec));
            sample_buf_frames = needed_frames;
            sample_buf_key = Some(spec_key);
        }
        let sbuf = sample_buf.as_mut().unwrap();
        sbuf.copy_interleaved_ref(decoded);

        to_stereo_interleaved(sbuf.samples(), channels, &mut stereo_scratch);
        resampler.push_interleaved(&stereo_scratch, &mut resampled_scratch);

        let mut slice = resampled_scratch.as_slice();
        if skip_output_frames > 0 {
            let skip_samples = (skip_output_frames * 2).min(slice.len());
            skip_output_frames -= skip_samples / 2;
            slice = &slice[skip_samples..];
        }

        let remaining = target_samples.saturating_sub(prebuffer.len());
        let take_n = remaining.min(slice.len());
        prebuffer.extend_from_slice(&slice[..take_n]);
    }

    if has_active_cue_out && (prebuffer.len() / 2) >= max_segment_frames {
        reached_eof = true;
    }

    let decoded_frames = prebuffer.len() / 2;
    let prebuffer_end_seconds = safe_cue + (decoded_frames as f64 / target_sample_rate as f64);

    Ok(PrebufferedTrack {
        duration_seconds,
        cue_in_seconds: safe_cue,
        cue_out_seconds: normalized_cue_out,
        prebuffer_pcm: Arc::new(prebuffer),
        prebuffer_end_seconds,
        reached_eof,
    })
}

fn push_all_with_cancel(
    producer: &mut HeapProd<f32>,
    samples: &[f32],
    cancel: &AtomicBool,
) -> bool {
    let mut offset = 0;
    while offset < samples.len() {
        if cancel.load(Ordering::Acquire) {
            return false;
        }
        let pushed = producer.push_slice(&samples[offset..]);
        offset += pushed;
        if offset < samples.len() {
            thread::sleep(Duration::from_millis(DECODER_IDLE_SLEEP_MS));
        }
    }
    true
}

/// Spawns a background streaming decoder feeding a lock-free ring buffer.
/// Stops accurately at `cue_out_seconds` (if set) and loops back to `cue_in_seconds`.
pub fn spawn_stream_decoder(
    slot_id: u32,
    path: PathBuf,
    start_seconds: f64,
    cue_in_seconds: f64,
    cue_out_seconds: f64,
    is_looping: Arc<AtomicBool>,
    target_sample_rate: u32,
    cancel: Arc<AtomicBool>,
    eof_flag: Arc<AtomicBool>,
    mut producer: HeapProd<f32>,
) {
    let thread_name = format!("playmusic-stream-{}", slot_id);
    let _ = thread::Builder::new().name(thread_name).spawn(move || {
        let Ok(mut media) = open_media_reader(&path) else {
            eof_flag.store(true, Ordering::Release);
            return;
        };

        let safe_cue_in = if cue_in_seconds.is_finite() {
            cue_in_seconds.max(0.0)
        } else {
            0.0
        };
        let has_cue_out = cue_out_seconds.is_finite() && cue_out_seconds > safe_cue_in + 0.01;
        let mut current_start = if start_seconds.is_finite() {
            start_seconds.max(0.0)
        } else {
            safe_cue_in
        };
        let mut resampler = StereoResampler::new(media.sample_rate, target_sample_rate);
        let mut stereo_scratch = Vec::new();
        let mut resampled_scratch = Vec::new();
        let mut sample_buf: Option<SampleBuffer<f32>> = None;
        let mut sample_buf_frames: usize = 0;
        let mut sample_buf_key: Option<(u32, usize)> = None;

        'outer: loop {
            if cancel.load(Ordering::Acquire) {
                return;
            }
            let max_pass_frames: Option<usize> = if has_cue_out {
                Some(((cue_out_seconds - current_start).max(0.0) * target_sample_rate as f64).round() as usize)
            } else {
                None
            };
            let mut emitted_pass_frames: usize = 0;

            if max_pass_frames != Some(0) {
                let landed = seek_to_seconds(&mut media, current_start);
                resampler.reset();
                let mut skip_output_frames = if current_start > landed + 0.01 {
                    ((current_start - landed) * target_sample_rate as f64).round() as usize
                } else {
                    0
                };

                loop {
                    if cancel.load(Ordering::Acquire) {
                        return;
                    }
                    while producer.vacant_len() < 4096 {
                        if cancel.load(Ordering::Acquire) {
                            return;
                        }
                        thread::sleep(Duration::from_millis(DECODER_IDLE_SLEEP_MS));
                    }

                    let packet = match media.format.next_packet() {
                        Ok(pkt) => pkt,
                        Err(SymphoniaError::IoError(err))
                            if err.kind() == ErrorKind::UnexpectedEof =>
                        {
                            break;
                        }
                        Err(SymphoniaError::ResetRequired) => {
                            media.decoder.reset();
                            continue;
                        }
                        Err(_) => break,
                    };

                    if packet.track_id() != media.track_id {
                        continue;
                    }

                    let decoded = match media.decoder.decode(&packet) {
                        Ok(buf) => buf,
                        Err(SymphoniaError::DecodeError(_)) => continue,
                        Err(_) => break,
                    };

                    let spec = *decoded.spec();
                    let channels = spec.channels.count();
                    let needed_frames = decoded.capacity();
                    let spec_key = (spec.rate, channels);
                    if sample_buf.is_none()
                        || sample_buf_frames < needed_frames
                        || sample_buf_key != Some(spec_key)
                    {
                        sample_buf = Some(SampleBuffer::<f32>::new(needed_frames as u64, spec));
                        sample_buf_frames = needed_frames;
                        sample_buf_key = Some(spec_key);
                    }
                    let sbuf = sample_buf.as_mut().unwrap();
                    sbuf.copy_interleaved_ref(decoded);

                    to_stereo_interleaved(sbuf.samples(), channels, &mut stereo_scratch);
                    resampler.push_interleaved(&stereo_scratch, &mut resampled_scratch);

                    let mut slice = resampled_scratch.as_slice();
                    if skip_output_frames > 0 {
                        let skip_samples = (skip_output_frames * 2).min(slice.len());
                        skip_output_frames -= skip_samples / 2;
                        slice = &slice[skip_samples..];
                    }

                    let mut reached_cue_out = false;
                    if let Some(limit_frames) = max_pass_frames {
                        let remaining_frames = limit_frames.saturating_sub(emitted_pass_frames);
                        if remaining_frames == 0 {
                            break;
                        }
                        let max_samples = remaining_frames * 2;
                        if slice.len() > max_samples {
                            slice = &slice[..max_samples];
                            reached_cue_out = true;
                        }
                        emitted_pass_frames = emitted_pass_frames.saturating_add(slice.len() / 2);
                        if emitted_pass_frames >= limit_frames {
                            reached_cue_out = true;
                        }
                    }

                    if !slice.is_empty() && !push_all_with_cancel(&mut producer, slice, &cancel) {
                        return;
                    }
                    if reached_cue_out {
                        break;
                    }
                }
            }

            if is_looping.load(Ordering::Acquire) {
                current_start = safe_cue_in;
                continue 'outer;
            }
            break 'outer;
        }

        eof_flag.store(true, Ordering::Release);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_mono_and_surround_to_stereo_interleaved() {
        let mut out = Vec::new();
        to_stereo_interleaved(&[0.25, -0.5], 1, &mut out);
        assert_eq!(out, vec![0.25, 0.25, -0.5, -0.5]);

        to_stereo_interleaved(&[0.1, 0.2, 0.9, 0.8, -0.1, -0.2, 0.5, 0.4], 4, &mut out);
        assert_eq!(out, vec![0.1, 0.2, -0.1, -0.2]);
    }

    #[test]
    fn resampler_handles_passthrough_and_upsampling() {
        let mut passthrough = StereoResampler::new(48_000, 48_000);
        let input = vec![0.2, -0.2, 0.4, -0.4];
        let mut out = Vec::new();
        passthrough.push_interleaved(&input, &mut out);
        assert_eq!(out, input);

        let mut upsampler = StereoResampler::new(24_000, 48_000);
        let mut chunk = Vec::new();
        for i in 0..100 {
            let v = i as f32 / 100.0;
            chunk.push(v);
            chunk.push(-v);
        }
        upsampler.push_interleaved(&chunk, &mut out);
        assert!(out.len() >= 390 && out.len() <= 402);
        assert_eq!(out.len() % 2, 0);
    }

    #[test]
    fn converts_seconds_to_symphonia_time_safely() {
        let t = seconds_to_symphonia_time(12.75);
        assert_eq!(t.seconds, 12);
        assert!((t.frac - 0.75).abs() < 1e-6);

        let neg = seconds_to_symphonia_time(-5.0);
        assert_eq!(neg.seconds, 0);
        assert_eq!(neg.frac, 0.0);
    }

    #[test]
    fn resolves_effective_end_safely() {
        assert!((resolve_effective_end(180.0, 5.0, 0.0) - 180.0).abs() < 1e-6);
        assert!((resolve_effective_end(180.0, 5.0, 120.0) - 120.0).abs() < 1e-6);
        assert!((resolve_effective_end(180.0, 50.0, 30.0) - 180.0).abs() < 1e-6);
        assert!((resolve_effective_end(180.0, 10.0, 220.0) - 180.0).abs() < 1e-6);
    }
}
