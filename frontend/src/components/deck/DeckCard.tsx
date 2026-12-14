import React, { useEffect, useState, useRef } from "react";
import {
  Square,
  Volume2,
  VolumeX,
  Repeat,
  Clock,
  Settings,
  ListPlus,
  ListChecks,
  GripVertical
} from "lucide-react";
import { audioEngine } from "../../features/audio/audioEngine";
import { resolveSlotDisplayLabel } from "../../utils/slotLabel";
import { EditSlotModal } from "../modals/EditSlotModal";
import type { DeckSlotConfig, DeckRuntimeState, StageColor } from "../../types";

const COLOR_CLASSES: Record<
  StageColor,
  { border: string; bg: string; badge: string; text: string; glow: string }
> = {
  slate: {
    border: "border-slate-800 hover:border-slate-700",
    bg: "bg-slate-900/60",
    badge: "bg-slate-800 text-slate-200 border border-slate-700",
    text: "text-slate-400",
    glow: "shadow-slate-900/50"
  },
  blue: {
    border: "border-blue-900/60 hover:border-blue-700",
    bg: "bg-blue-950/30",
    badge: "bg-blue-600 text-white shadow-sm shadow-blue-900",
    text: "text-blue-400",
    glow: "shadow-blue-900/40"
  },
  emerald: {
    border: "border-emerald-900/60 hover:border-emerald-700",
    bg: "bg-emerald-950/30",
    badge: "bg-emerald-600 text-white shadow-sm shadow-emerald-900",
    text: "text-emerald-400",
    glow: "shadow-emerald-900/40"
  },
  amber: {
    border: "border-amber-900/60 hover:border-amber-700",
    bg: "bg-amber-950/30",
    badge: "bg-amber-500 text-black font-extrabold shadow-sm shadow-amber-900",
    text: "text-amber-400",
    glow: "shadow-amber-900/40"
  },
  rose: {
    border: "border-rose-900/60 hover:border-rose-700",
    bg: "bg-rose-950/30",
    badge: "bg-rose-600 text-white shadow-sm shadow-rose-900",
    text: "text-rose-400",
    glow: "shadow-rose-900/40"
  },
  purple: {
    border: "border-purple-900/60 hover:border-purple-700",
    bg: "bg-purple-950/30",
    badge: "bg-purple-600 text-white shadow-sm shadow-purple-900",
    text: "text-purple-400",
    glow: "shadow-purple-900/40"
  },
  cyan: {
    border: "border-cyan-900/60 hover:border-cyan-700",
    bg: "bg-cyan-950/30",
    badge: "bg-cyan-500 text-black font-extrabold shadow-sm shadow-cyan-900",
    text: "text-cyan-400",
    glow: "shadow-cyan-900/40"
  },
  orange: {
    border: "border-orange-900/60 hover:border-orange-700",
    bg: "bg-orange-950/30",
    badge: "bg-orange-600 text-white shadow-sm shadow-orange-900",
    text: "text-orange-400",
    glow: "shadow-orange-900/40"
  }
};

interface DeckCardProps {
  config: DeckSlotConfig;
  fadeDurationMs: number;
  playlistOrder?: number | null;
  isPlaylistCurrent?: boolean;
  onTogglePlaylist?: () => void;
  onTriggerPlay?: (slotId: number) => void;
  onTriggerStop?: (slotId: number) => void;
  onUpdateConfig: (updated: Partial<DeckSlotConfig>) => void;
  onLoadFiles: (startSlotId: number, files: File[]) => void;
  onTriggerNativePickFiles?: (startSlotId: number) => Promise<boolean>;
  onUnloadAudio?: (slotId: number) => void;
  onDeleteSlot?: (slotId: number) => void;
  isDragging?: boolean;
  isDragOver?: boolean;
  onCardPointerDown?: (slotId: number, e: React.PointerEvent<HTMLDivElement>) => void;
}

export const DeckCard: React.FC<DeckCardProps> = ({
  config,
  fadeDurationMs,
  playlistOrder = null,
  isPlaylistCurrent = false,
  onTogglePlaylist,
  onTriggerPlay,
  onTriggerStop,
  onUpdateConfig,
  onLoadFiles,
  onTriggerNativePickFiles,
  onUnloadAudio,
  onDeleteSlot,
  isDragging = false,
  isDragOver = false,
  onCardPointerDown
}) => {
  const [runtime, setRuntime] = useState<DeckRuntimeState>({
    id: config.id,
    status: "idle",
    currentTime: 0,
    remainingTime: 0,
    durationSeconds: 0,
    hasAudio: false,
    audioBuffer: null
  });

  const [isEditOpen, setIsEditOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const volumeSliderRef = useRef<HTMLInputElement>(null);
  const seekBarRef = useRef<HTMLDivElement>(null);

  const colorStyle = COLOR_CLASSES[config.color] || COLOR_CLASSES.slate;

  const volumeRef = useRef(config.volume);
  volumeRef.current = config.volume;
  const slotIdRef = useRef(config.id);
  slotIdRef.current = config.id;
  const onUpdateConfigRef = useRef(onUpdateConfig);
  onUpdateConfigRef.current = onUpdateConfig;
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const cueOutSeconds = config.cueOutSeconds ?? 0;
  const rawDuration = runtime.durationSeconds || config.durationSeconds || 0;
  const effectiveEnd =
    cueOutSeconds > config.cueInSeconds + 0.01 &&
    (rawDuration <= 0 || cueOutSeconds < rawDuration)
      ? cueOutSeconds
      : rawDuration;
  const effectiveEndRef = useRef(effectiveEnd);
  effectiveEndRef.current = effectiveEnd;

  // Non-passive wheel event on Volume Slider (blocks page scroll 100%, 5% step, 1% with Shift)
  useEffect(() => {
    const el = volumeSliderRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const step = e.shiftKey ? 0.01 : 0.05;
      const delta = e.deltaY < 0 ? step : -step;
      const current = volumeRef.current;
      const nextVol = Math.max(
        0,
        Math.min(1, Math.round((current + delta) * 100) / 100)
      );
      audioEngine.setVolume(slotIdRef.current, nextVol);
      onUpdateConfigRef.current({ volume: nextVol });
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
    };
  }, []);

  // Non-passive wheel event on Seek Bar (blocks page scroll 100%)
  useEffect(() => {
    const el = seekBarRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      if (!runtimeRef.current.hasAudio || runtimeRef.current.durationSeconds <= 0) return;
      e.preventDefault();
      e.stopPropagation();
      const step = e.shiftKey ? 5 : 2;
      const delta = e.deltaY < 0 ? step : -step;
      const maxSeek =
        effectiveEndRef.current > 0
          ? effectiveEndRef.current
          : runtimeRef.current.durationSeconds;
      const nextTime = Math.max(
        0,
        Math.min(maxSeek, runtimeRef.current.currentTime + delta)
      );
      audioEngine.seek(slotIdRef.current, nextTime);
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
    };
  }, []);

  useEffect(() => {
    const unsub = audioEngine.subscribe(config.id, (state) => {
      setRuntime(state);
    });
    return unsub;
  }, [config.id]);

  // Synchronize runtime when audio is cleared (e.g. New Show reset)
  useEffect(() => {
    if (!config.fileName) {
      setRuntime({
        id: config.id,
        status: "idle",
        currentTime: config.cueInSeconds,
        remainingTime: 0,
        durationSeconds: 0,
        hasAudio: false,
        audioBuffer: null
      });
    }
  }, [config.fileName, config.cueInSeconds, config.id]);

  const openFileChooser = async () => {
    if (onTriggerNativePickFiles) {
      try {
        const handled = await onTriggerNativePickFiles(config.id);
        if (handled) return;
      } catch {
        // Fallback to browser file input
      }
    }
    fileInputRef.current?.click();
  };

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      const files = Array.from(e.target.files);
      onLoadFiles(config.id, files);
      e.target.value = "";
    }
  };

  const togglePlay = () => {
    if (runtime.status !== "playing") {
      onTriggerPlay?.(config.id);
    }
    audioEngine.togglePlayPause(config.id, fadeDurationMs);
  };

  const handleStop = () => {
    onTriggerStop?.(config.id);
    audioEngine.stop(config.id, fadeDurationMs);
  };

  const toggleMute = () => {
    const nextMute = !config.isMuted;
    audioEngine.toggleMute(config.id);
    onUpdateConfig({ isMuted: nextMute });
  };

  const toggleLoop = () => {
    const nextLoop = !config.isLooping;
    audioEngine.setLoop(config.id, nextLoop);
    onUpdateConfig({ isLooping: nextLoop });
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const vol = parseFloat(e.target.value);
    audioEngine.setVolume(config.id, vol);
    onUpdateConfig({ volume: vol });
  };


  const handleSeek = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!runtime.hasAudio || runtime.durationSeconds <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const percentage = Math.max(0, Math.min(1, clickX / rect.width));
    const maxSeek = effectiveEnd > 0 ? effectiveEnd : runtime.durationSeconds;
    const targetSeconds = Math.min(maxSeek, percentage * runtime.durationSeconds);
    audioEngine.seek(config.id, targetSeconds);
  };

  const formatTime = (secs: number) => {
    const m = Math.floor(secs / 60);
    const s = Math.floor(secs % 60);
    return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  };

  const displayLabel = resolveSlotDisplayLabel(config);
  const isPlaying = runtime.status === "playing";
  const hasActiveCueOut =
    rawDuration > 0 && cueOutSeconds > config.cueInSeconds + 0.01 && cueOutSeconds < rawDuration;
  const progressPercent =
    runtime.hasAudio && runtime.durationSeconds > 0
      ? Math.min(100, (runtime.currentTime / runtime.durationSeconds) * 100)
      : 0;

  return (
    <>
      <div
        data-slot-id={config.id}
        onPointerDown={(e) => onCardPointerDown?.(config.id, e)}
        className={`group relative flex flex-col justify-between p-2.5 rounded-xl border transition-all duration-100 select-none overflow-hidden ${
          colorStyle.border
        } ${colorStyle.bg} ${
          isDragging
            ? "opacity-40 scale-[0.98] ring-2 ring-blue-500/70 border-dashed"
            : isDragOver
            ? "ring-2 ring-cyan-400 scale-[1.01] bg-cyan-950/30 border-cyan-400/80 shadow-lg shadow-cyan-950/50"
            : isPlaying
            ? "ring-2 ring-emerald-500 shadow-lg shadow-emerald-950/50 bg-slate-900/90"
            : "hover:bg-slate-900/80"
        }`}
      >
        {/* Progress Background Tint */}
        {isPlaying && (
          <div
            className="absolute inset-0 bg-emerald-500/10 rounded-xl pointer-events-none"
            style={{ width: `${progressPercent}%` }}
          />
        )}

        {/* Top Header Row: Drag Handle, Optional Color Dot & Playlist Order on Left, Controls on Right */}
        <div className="relative z-10 flex items-center justify-between gap-1.5 mb-1">
          <div className="flex items-center gap-1.5 min-h-[20px]">
            <div
              data-card-drag-handle="true"
              title="Kéo thả để đổi vị trí thẻ"
              aria-label={`Kéo thả sắp xếp thẻ phím ${config.keymap}`}
              className="p-1 -ml-1 rounded text-slate-600 group-hover:text-slate-400 hover:!text-slate-200 hover:bg-slate-800/80 cursor-grab active:cursor-grabbing touch-none transition-colors"
            >
              <GripVertical className="w-3.5 h-3.5" aria-hidden="true" />
            </div>
            {config.color !== "slate" && (
              <span
                className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${colorStyle.badge}`}
                aria-hidden="true"
              />
            )}
            {playlistOrder !== null && (
              <span
                className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-extrabold tracking-tight border ${
                  isPlaylistCurrent
                    ? "bg-emerald-500 text-black border-emerald-300 shadow-sm"
                    : "bg-indigo-950/90 text-indigo-300 border-indigo-500/50"
                }`}
                title={`Vị trí #${playlistOrder} trong Playlist phát nối tiếp`}
              >
                PL#{playlistOrder}
              </span>
            )}
          </div>

          {/* Action Icons (Playlist, Loop & Settings) */}
          <div className="flex items-center gap-1">
            {onTogglePlaylist && (
              <button
                type="button"
                onClick={onTogglePlaylist}
                disabled={!config.fileName && playlistOrder === null}
                aria-label={
                  playlistOrder !== null
                    ? `Gỡ phím ${config.keymap} khỏi Playlist`
                    : `Thêm phím ${config.keymap} vào Playlist`
                }
                title={
                  !config.fileName && playlistOrder === null
                    ? "Nạp file nhạc trước khi thêm vào Playlist"
                    : playlistOrder !== null
                    ? `Đang ở vị trí #${playlistOrder} trong Playlist (Click để gỡ)`
                    : "Thêm bài này vào Playlist phát nối tiếp"
                }
                className={`p-2 rounded-lg transition-colors cursor-pointer flex items-center justify-center disabled:opacity-25 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-400 ${
                  playlistOrder !== null
                    ? "bg-indigo-950 text-indigo-300 ring-1 ring-indigo-500"
                    : "text-slate-400 hover:text-slate-100 hover:bg-slate-800"
                }`}
              >
                {playlistOrder !== null ? (
                  <ListChecks className="w-4 h-4" />
                ) : (
                  <ListPlus className="w-4 h-4" />
                )}
              </button>
            )}

            {/* Loop Toggle Button */}
            <button
              type="button"
              onClick={toggleLoop}
              title={config.isLooping ? "Chế độ lặp (Looping)" : "Phát một lần (One-shot)"}
              className={`p-2 rounded-lg transition-colors cursor-pointer flex items-center justify-center ${
                config.isLooping
                  ? "bg-cyan-950 text-cyan-300 ring-1 ring-cyan-500"
                  : "text-slate-400 hover:text-slate-100 hover:bg-slate-800"
              }`}
            >
              <Repeat className="w-4 h-4" />
            </button>

            {/* Edit Slot Settings */}
            <button
              type="button"
              onClick={() => setIsEditOpen(true)}
              aria-label={`Cài đặt ô phím ${config.keymap}`}
              title="Cài đặt tên, Cue In/Out, Gỡ bài nhạc & Xóa ô"
              className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer flex items-center justify-center"
            >
              <Settings className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Dedicated Track Title Row: 100% full width, 2-line clamp, bold and high-contrast */}
        <div
          onClick={() => setIsEditOpen(true)}
          title={displayLabel ? `${displayLabel} (Click để đổi tên & cài đặt)` : "Click để cài đặt hoặc bấm vào số phím để nạp nhạc"}
          className="relative z-10 w-full min-h-[2.5rem] flex items-center px-1 py-0.5 rounded cursor-pointer group/title hover:bg-slate-800/40 transition-colors mb-1"
        >
          <span
            className={`text-sm font-bold leading-snug line-clamp-2 transition-colors ${
              config.fileName
                ? "text-slate-100 group-hover/title:text-blue-300"
                : "text-slate-500 font-medium italic group-hover/title:text-slate-400"
            }`}
          >
            {displayLabel || "Trống"}
          </span>
        </div>

        {/* Middle Row: Progress Timer, Compact Read-Only Cue Badge & Interactive Seek Bar */}
        <div className="relative z-10 bg-slate-950/70 p-2 rounded-lg border border-slate-800/80 my-1 font-mono">
          <div className="flex items-center justify-between text-[11px] mb-1.5 gap-1">
            <div className="flex items-center gap-1.5">
              <Clock className="w-3 h-3 text-slate-500" />
              <span className={isPlaying ? "text-emerald-400 font-bold" : "text-slate-300"}>
                {formatTime(runtime.currentTime)}
              </span>
              <span className="text-slate-600">/</span>
              <span className="text-slate-400">
                -{formatTime(runtime.remainingTime)}
              </span>
            </div>
          </div>

          {/* Interactive Seek Bar (Tua nhạc bằng chuột và con lăn wheel) */}
          <div
            ref={seekBarRef}
            data-no-card-drag="true"
            onClick={handleSeek}
            title={
              runtime.hasAudio
                ? "Click hoặc lăn con lăn chuột để tua nhanh/chậm"
                : "Chưa có file audio"
            }
            className={`group/bar relative w-full h-2 rounded-full overflow-hidden transition-all duration-150 ${
              runtime.hasAudio
                ? "bg-slate-800 cursor-pointer hover:h-2.5"
                : "bg-slate-900/60 cursor-not-allowed opacity-40"
            }`}
          >
            {/* Filled Progress Bar */}
            <div
              className={`h-full rounded-full transition-[width] duration-75 ${
                isPlaying
                  ? "bg-gradient-to-r from-emerald-500 via-teal-400 to-cyan-400 shadow-sm shadow-emerald-500/50"
                  : "bg-blue-600/80"
              }`}
              style={{ width: `${progressPercent}%` }}
            />

            {/* Cue In Marker */}
            {runtime.hasAudio && rawDuration > 0 && config.cueInSeconds > 0 && (
              <div
                className="absolute top-0 bottom-0 w-1 bg-blue-400 shadow-sm"
                style={{
                  left: `${Math.min(100, (config.cueInSeconds / rawDuration) * 100)}%`
                }}
                title={`Cue In: ${config.cueInSeconds}s`}
              />
            )}

            {/* Cue Out Shaded Cut Region + Marker */}
            {hasActiveCueOut && (
              <>
                <div
                  className="absolute top-0 bottom-0 right-0 bg-slate-950/75 pointer-events-none"
                  style={{
                    left: `${Math.min(100, (cueOutSeconds / rawDuration) * 100)}%`
                  }}
                />
                <div
                  className="absolute top-0 bottom-0 w-1 bg-amber-400 shadow-sm"
                  style={{
                    left: `${Math.min(100, (cueOutSeconds / rawDuration) * 100)}%`
                  }}
                  title={`Cue Out: ${cueOutSeconds}s`}
                />
              </>
            )}
          </div>
        </div>

        {/* Bottom Row: Key Trigger (click to load when empty / play-pause when loaded), Stop; Mute & Mini Volume */}
        <div className="relative z-10 flex items-center justify-between gap-1.5 mt-1.5">
          {/* Left Playback Control Group */}
          <div className="flex items-center gap-1.5">
            {/* Main Play/Pause Trigger Pad — clicking when empty opens file picker */}
            <button
              type="button"
              onClick={() =>
                !runtime.hasAudio ? void openFileChooser() : togglePlay()
              }
              title={
                !runtime.hasAudio
                  ? `Phím [${config.keymap}] - Click để chọn file nhạc`
                  : isPlaying
                  ? `Key: [${config.keymap}] - Click để tạm dừng`
                  : `Key: [${config.keymap}] - Click để phát nhạc`
              }
              className={`min-w-[60px] sm:min-w-[68px] py-2 px-3.5 rounded-lg font-mono font-black tracking-wider transition-all cursor-pointer flex items-center justify-center shadow-md select-none ${
                !runtime.hasAudio
                  ? "bg-slate-800/60 text-slate-400 border border-slate-700/80 hover:bg-slate-800 hover:text-slate-200 text-sm"
                  : isPlaying
                  ? "bg-amber-400 text-black hover:bg-amber-300 ring-2 ring-amber-200 shadow-amber-950/80 text-xs"
                  : "bg-emerald-600 text-white hover:bg-emerald-500 active:scale-95 ring-1 ring-emerald-300 shadow-emerald-950/80 text-sm hover:brightness-110"
              }`}
            >
              {isPlaying ? (
                <span className="flex items-center gap-1 font-black">
                  <span className="text-sm">{config.keymap}</span>
                  <span className="text-[9px] font-black uppercase opacity-90 tracking-tight">PAUSE</span>
                </span>
              ) : (
                <span className="text-sm font-black">{config.keymap}</span>
              )}
            </button>

            {/* Stop Button */}
            <button
              type="button"
              onClick={handleStop}
              disabled={!runtime.hasAudio || runtime.status === "idle"}
              title="Dừng bài"
              className="p-2 rounded-lg bg-slate-800 hover:bg-rose-900/60 hover:text-rose-300 text-slate-400 disabled:opacity-20 disabled:cursor-not-allowed transition-colors cursor-pointer flex items-center justify-center flex-shrink-0"
            >
              <Square className="w-4 h-4" />
            </button>
          </div>

          {/* Right Volume & Mute Control Group: Extended 40% Volume Fader */}
          <div className="flex items-center gap-1.5 flex-1 min-w-0 justify-end">
            {/* Individual Mute Button */}
            <button
              onClick={toggleMute}
              title={config.isMuted ? "Đang TẮT TIẾNG (Bấm để Bật tiếng)" : "Bấm để Tắt tiếng ô này"}
              className={`p-2 rounded-lg transition-colors cursor-pointer flex items-center justify-center flex-shrink-0 ${
                config.isMuted
                  ? "bg-rose-950 text-rose-300 ring-1 ring-rose-500"
                  : "text-slate-400 hover:text-slate-100 hover:bg-slate-800"
              }`}
            >
              {config.isMuted ? (
                <VolumeX className="w-4 h-4" />
              ) : (
                <Volume2 className="w-4 h-4" />
              )}
            </button>

            {/* Mini Volume Fader (Flexible responsive length) */}
            <input
              ref={volumeSliderRef}
              type="range"
              min="0"
              max="1"
              step="0.05"
              value={config.volume}
              onChange={handleVolumeChange}
              onPointerUp={(e) => e.currentTarget.blur()}
              title={`Gain: ${Math.round(config.volume * 100)}% (Lăn chuột 5%, giữ Shift lăn 1%)`}
              className="flex-1 min-w-[36px] max-w-[110px] h-1.5 bg-slate-800 rounded-lg appearance-none cursor-pointer accent-blue-500"
            />
          </div>

          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="audio/*,.mp3,.wav,.ogg,.flac,.m4a,.aac"
            className="hidden"
            onChange={handleFileInput}
          />
        </div>
      </div>

      {/* Edit Slot Settings Modal */}
      <EditSlotModal
        slot={config}
        durationSeconds={rawDuration}
        isOpen={isEditOpen}
        onClose={() => setIsEditOpen(false)}
        onSave={onUpdateConfig}
        onUnloadAudio={onUnloadAudio}
        onDelete={onDeleteSlot}
      />
    </>
  );
};
