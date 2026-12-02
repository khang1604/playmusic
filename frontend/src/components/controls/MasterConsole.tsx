import React, { useEffect, useRef } from "react";
import {
  AlertOctagon,
  Volume2,
  Sliders,
  FolderOpen,
  Save,
  FolderPlus,
  PlusCircle,
  Layers,
  Radio,
  SlidersHorizontal,
  RotateCcw,
  ArrowUpDown
} from "lucide-react";
import { audioEngine } from "../../features/audio/audioEngine";
import { EcosystemStatusCard } from "./EcosystemStatusCard";
import { PlaylistPanel, type PlaylistPanelProps } from "./PlaylistPanel";

interface MasterConsoleProps {
  masterVolume: number;
  onMasterVolumeChange: (vol: number) => void;
  fadeDurationMs: number;
  onFadeDurationChange: (ms: number) => void;
  activeCount: number;
  totalSlots: number;
  loadedSlotsCount?: number;
  exclusiveMode: boolean;
  onToggleExclusiveMode: (enabled: boolean) => void;
  onPanicStop: () => void;
  onSavePreset: () => void;
  onLoadPreset: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onTriggerLoadPreset?: () => Promise<boolean>;
  onTriggerBatchPickAudio?: () => Promise<boolean>;
  onBatchAudioFiles: (files: File[]) => void;
  onAddSlot: () => void;
  onSortByKeymap: () => void;
  onResetAll: () => void;
  playlistProps: PlaylistPanelProps;
}

const TOTAL_SEGMENTS = 14;

const DB_SCALE_MARKS = [
  { label: "+3", color: "text-rose-400" },
  { label: "0dB", color: "text-amber-400" },
  { label: "-6", color: "text-slate-400" },
  { label: "-12", color: "text-slate-400" },
  { label: "-24", color: "text-slate-500" },
  { label: "-∞", color: "text-slate-500" }
];

export const MasterConsole: React.FC<MasterConsoleProps> = ({
  masterVolume,
  onMasterVolumeChange,
  fadeDurationMs,
  onFadeDurationChange,
  activeCount,
  totalSlots,
  loadedSlotsCount = 0,
  exclusiveMode,
  onToggleExclusiveMode,
  onPanicStop,
  onSavePreset,
  onLoadPreset,
  onTriggerLoadPreset,
  onTriggerBatchPickAudio,
  onBatchAudioFiles,
  onAddSlot,
  onSortByKeymap,
  onResetAll,
  playlistProps
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const batchAudioInputRef = useRef<HTMLInputElement>(null);
  const faderRef = useRef<HTMLDivElement>(null);
  const masterFaderAreaRef = useRef<HTMLDivElement>(null);
  const fadeAreaRef = useRef<HTMLDivElement>(null);
  const canvasLRef = useRef<HTMLCanvasElement>(null);
  const canvasRRef = useRef<HTMLCanvasElement>(null);

  const masterVolumeRef = useRef(masterVolume);
  masterVolumeRef.current = masterVolume;
  const onMasterVolumeChangeRef = useRef(onMasterVolumeChange);
  onMasterVolumeChangeRef.current = onMasterVolumeChange;

  const fadeDurationRef = useRef(fadeDurationMs);
  fadeDurationRef.current = fadeDurationMs;
  const onFadeDurationChangeRef = useRef(onFadeDurationChange);
  onFadeDurationChangeRef.current = onFadeDurationChange;

  // Non-passive native wheel listener: attached to masterFaderAreaRef (entire fader & VU meter cluster)
  // so wheeling anywhere on the master strip adjusts volume, while mouse outside scrolls the sidebar freely!
  useEffect(() => {
    const el = masterFaderAreaRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const step = e.shiftKey ? 0.01 : 0.05;
      const delta = e.deltaY < 0 ? step : -step;
      const current = masterVolumeRef.current;
      const next = Math.max(0, Math.min(1, Math.round((current + delta) * 100) / 100));
      onMasterVolumeChangeRef.current(next);
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
    };
  }, []);

  const handleMasterFaderWheel = (e: React.WheelEvent) => {
    e.stopPropagation();
    const step = e.shiftKey ? 0.01 : 0.05;
    const delta = e.deltaY < 0 ? step : -step;
    const current = masterVolume;
    const next = Math.max(0, Math.min(1, Math.round((current + delta) * 100) / 100));
    onMasterVolumeChange(next);
  };

  // Non-passive native wheel listener for Fade Out duration (blocks page scroll, 100ms / 0.1s step)
  useEffect(() => {
    const el = fadeAreaRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const step = e.shiftKey ? 50 : 100;
      const delta = e.deltaY < 0 ? step : -step;
      const current = fadeDurationRef.current;
      const next = Math.max(200, Math.min(4000, current + delta));
      onFadeDurationChangeRef.current(next);
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
    };
  }, []);

  // High-Performance 2D Canvas VU Meter: 0 React re-renders, 0 DOM allocations, Sleeps on idle!
  useEffect(() => {
    let animId: number;
    let currentL = 0;
    let currentR = 0;
    let lastTick = 0;
    const FRAME_MS = 33; // 30 FPS studio broadcast rate

    const drawColumn = (canvas: HTMLCanvasElement | null, level: number) => {
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.clearRect(0, 0, 14, 144);

      const litCount = Math.round(level * TOTAL_SEGMENTS);
      const segmentHeight = 8;
      const gap = 2;
      const totalH = TOTAL_SEGMENTS * (segmentHeight + gap) - gap;
      const offsetY = 3;

      for (let i = 0; i < TOTAL_SEGMENTS; i++) {
        const y = offsetY + totalH - (i + 1) * (segmentHeight + gap) + gap;
        const isLit = i < litCount;

        if (isLit) {
          if (i >= 12) ctx.fillStyle = "#f43f5e"; // Rose 500
          else if (i >= 9) ctx.fillStyle = "#fbbf24"; // Amber 400
          else ctx.fillStyle = "#34d399"; // Emerald 400
        } else {
          ctx.fillStyle = "rgba(30, 41, 59, 0.4)"; // Dark unlit
        }

        ctx.fillRect(0, y, 14, segmentHeight);
      }
    };

    const render = (now: number) => {
      // Idle sleep: if no audio is playing and meter decayed to 0, stop loop to save 100% CPU/GPU!
      if (activeCount === 0 && currentL < 0.01 && currentR < 0.01) {
        drawColumn(canvasLRef.current, 0);
        drawColumn(canvasRRef.current, 0);
        return; // Do NOT schedule next frame!
      }

      if (now - lastTick >= FRAME_MS) {
        lastTick = now;
        const raw = audioEngine.getMasterLevels();
        // Studio Ballistic Response: Instant peak attack + Smooth gliding decay (IEC 60268-10 standard)
        currentL = raw.left > currentL ? raw.left : currentL * 0.92;
        currentR = raw.right > currentR ? raw.right : currentR * 0.92;

        drawColumn(canvasLRef.current, currentL);
        drawColumn(canvasRRef.current, currentR);
      }

      animId = requestAnimationFrame(render);
    };

    animId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(animId);
  }, [activeCount]);

  const handleBatchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      onBatchAudioFiles(Array.from(e.target.files));
      e.target.value = "";
    }
  };


  // Interactive Custom Vertical Fader Pointer Controls
  const updateFaderFromY = (clientY: number) => {
    if (!faderRef.current) return;
    const rect = faderRef.current.getBoundingClientRect();
    const clampedY = Math.max(rect.top, Math.min(rect.bottom, clientY));
    const ratio = 1 - (clampedY - rect.top) / rect.height;
    const next = Math.max(0, Math.min(1, Math.round(ratio * 100) / 100));
    onMasterVolumeChange(next);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    updateFaderFromY(e.clientY);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.buttons === 1) {
      updateFaderFromY(e.clientY);
    }
  };

  return (
    <aside className="master-console-aside w-72 bg-slate-950 border-l border-slate-800/90 flex flex-col justify-between gap-3 p-3.5 shadow-2xl select-none flex-shrink-0 overflow-y-auto">
      {/* Top Group: Status & Playback Mode */}
      <div className="top-group space-y-3.5">
        {/* Active Playing Badge */}
        <div className="status-badge flex items-center justify-between px-3 py-2 bg-slate-900/90 rounded-xl border border-slate-800">
          <span className="text-[11px] font-bold tracking-wider uppercase text-slate-400">
            Trạng thái
          </span>
          <div className="flex items-center gap-2">
            <span
              className={`w-2.5 h-2.5 rounded-full transition-colors ${
                activeCount > 0
                  ? "bg-emerald-400 shadow-sm shadow-emerald-400/50"
                  : "bg-slate-600"
              }`}
            />
            <span className="font-mono text-xs font-black text-slate-100">
              {activeCount}/{totalSlots} ACTIVE
            </span>
          </div>
        </div>

        {/* EventLink Ecosystem Status Card */}
        <EcosystemStatusCard loadedSlotsCount={loadedSlotsCount} />

        {/* Playback Mode (Đa âm vs Độc quyền) */}
        <div className="mode-box p-2.5 bg-slate-900/70 rounded-xl border border-slate-800/80">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
              <SlidersHorizontal className="w-3.5 h-3.5 text-blue-400" />
              Chế độ phát
            </span>
            <span className="text-[10px] font-mono text-slate-400">
              {exclusiveMode ? "Độc quyền" : "Đa âm"}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-1.5 bg-slate-950 p-1 rounded-lg border border-slate-800">
            <button
              onClick={() => onToggleExclusiveMode(false)}
              className={`flex items-center justify-center gap-1.5 py-1.5 rounded-md text-xs font-bold transition-all cursor-pointer ${
                !exclusiveMode
                  ? "bg-blue-600 text-white shadow-sm shadow-blue-900"
                  : "text-slate-400 hover:text-slate-200"
              }`}
              title="Phát đa âm: Cho phép nhiều bài hát và hiệu ứng phát chồng lên nhau"
            >
              <Layers className="w-3 h-3" />
              <span>Đa âm</span>
            </button>
            <button
              onClick={() => onToggleExclusiveMode(true)}
              className={`flex items-center justify-center gap-1.5 py-1.5 rounded-md text-xs font-bold transition-all cursor-pointer ${
                exclusiveMode
                  ? "bg-amber-600 text-white shadow-sm shadow-amber-900"
                  : "text-slate-400 hover:text-slate-200"
              }`}
              title="Phát độc quyền: Bấm bài mới sẽ tự động Fade Out và dừng bài cũ"
            >
              <Radio className="w-3 h-3" />
              <span>Độc quyền</span>
            </button>
          </div>
        </div>

        {/* Fade Duration Slider (With Non-Passive Wheel Scroll support) */}
        <div
          ref={fadeAreaRef}
          title={`Fade Out: ${(fadeDurationMs / 1000).toFixed(1)}s (Lăn con lăn chuột để tăng/giảm 0.1s, giữ Shift chỉnh 0.05s)`}
          className="fade-box p-2.5 bg-slate-900/70 rounded-xl border border-slate-800/80 cursor-pointer select-none"
        >
          <div className="flex items-center justify-between text-xs mb-1.5">
            <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
              <Sliders className="w-3.5 h-3.5 text-indigo-400" />
              Fade Out
            </span>
            <span className="font-mono font-bold text-indigo-400">
              {(fadeDurationMs / 1000).toFixed(1)}s
            </span>
          </div>
          <input
            type="range"
            min="200"
            max="4000"
            step="100"
            value={fadeDurationMs}
            onChange={(e) => onFadeDurationChange(parseInt(e.target.value, 10))}
            onPointerUp={(e) => e.currentTarget.blur()}
            className="w-full h-1.5 bg-slate-950 rounded-lg appearance-none cursor-pointer accent-indigo-500"
          />
        </div>

        {/* Middle Group: Vertical Master Fader & Stereo VU Meter */}
        <div className="fader-card p-3 bg-slate-900/90 rounded-2xl border border-slate-800 flex flex-col items-center">
          <div className="w-full flex items-center justify-between mb-2.5 px-1">
            <span className="text-[11px] font-black uppercase tracking-wider text-slate-300 flex items-center gap-1">
              <Volume2 className="w-3.5 h-3.5 text-blue-400" />
              Master
            </span>
            <span className="font-mono text-xs font-black text-blue-400">
              {Math.round(masterVolume * 100)}%
            </span>
          </div>

          {/* Fader & Dual Stereo VU Meter Section with Dual dB Scales */}
          <div
            ref={masterFaderAreaRef}
            onWheel={handleMasterFaderWheel}
            title={`Master Volume: ${Math.round(masterVolume * 100)}% (Lăn con lăn chuột, kéo thả hoặc bấm phím ↑ / ↓)`}
            className="flex items-center justify-center gap-2 py-1 w-full px-1 cursor-pointer select-none"
          >
            {/* Left dB Scale */}
            <div className="flex flex-col items-end gap-1 select-none pointer-events-none">
              <span className="text-[9px] font-mono font-bold text-slate-500">dB</span>
              <div className="flex flex-col justify-between h-36 py-1">
                {DB_SCALE_MARKS.map((mark) => (
                  <div key={`l-${mark.label}`} className="flex items-center gap-1">
                    <span className={`text-[8px] font-mono font-bold leading-none ${mark.color}`}>
                      {mark.label}
                    </span>
                    <span className="w-1.5 h-[1px] bg-slate-700" />
                  </div>
                ))}
              </div>
            </div>

            {/* Left Channel Canvas VU Meter */}
            <div className="flex flex-col items-center gap-1 pointer-events-none">
              <span className="text-[9px] font-mono font-bold text-slate-300">L</span>
              <canvas
                ref={canvasLRef}
                width={14}
                height={144}
                className="bg-slate-950 rounded-md border border-slate-800 h-36 w-3.5 shadow-inner pointer-events-none"
              />
            </div>

            {/* Custom Cross-Platform Studio Hardware Vertical Fader */}
            <div
              ref={faderRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              className="relative flex flex-col items-center justify-center h-36 w-11 cursor-pointer select-none group/fader touch-none"
            >
              {/* Center Reference Ticks */}
              <div className="absolute inset-y-2 w-full flex flex-col justify-between items-center pointer-events-none opacity-40">
                <div className="w-5 h-[1px] bg-amber-400/80" />
                <div className="w-4 h-[1px] bg-slate-600" />
                <div className="w-4 h-[1px] bg-slate-600" />
                <div className="w-4 h-[1px] bg-slate-700" />
              </div>

              {/* Fader Track Slot */}
              <div className="relative w-2.5 h-full bg-slate-950 rounded-full border border-slate-800 shadow-inner overflow-hidden flex flex-col justify-end">
                {/* Active Level Fill Bar */}
                <div
                  className="w-full bg-gradient-to-t from-blue-600 via-cyan-400 to-indigo-400 rounded-full transition-all duration-75"
                  style={{ height: `${masterVolume * 100}%` }}
                />
              </div>

              {/* Hardware Metallic Fader Cap / Knob */}
              <div
                className="absolute w-8 h-5 rounded-md bg-gradient-to-b from-slate-100 via-slate-300 to-slate-400 border border-white/90 shadow-md shadow-black/90 flex flex-col items-center justify-center transition-all duration-75 pointer-events-none group-hover/fader:scale-105"
                style={{
                  bottom: `calc(${masterVolume * 100}% - 10px)`
                }}
              >
                <div className="w-5 h-0.5 bg-blue-600 rounded-full mb-0.5" />
                <div className="flex gap-0.5">
                  <div className="w-0.5 h-1.5 bg-slate-600/70 rounded-xs" />
                  <div className="w-0.5 h-1.5 bg-slate-600/70 rounded-xs" />
                  <div className="w-0.5 h-1.5 bg-slate-600/70 rounded-xs" />
                </div>
              </div>
            </div>

            {/* Right Channel Canvas VU Meter */}
            <div className="flex flex-col items-center gap-1 pointer-events-none">
              <span className="text-[9px] font-mono font-bold text-slate-300">R</span>
              <canvas
                ref={canvasRRef}
                width={14}
                height={144}
                className="bg-slate-950 rounded-md border border-slate-800 h-36 w-3.5 shadow-inner pointer-events-none"
              />
            </div>

            {/* Right dB Scale */}
            <div className="flex flex-col items-start gap-1 select-none pointer-events-none">
              <span className="text-[9px] font-mono font-bold text-slate-500">dB</span>
              <div className="flex flex-col justify-between h-36 py-1">
                {DB_SCALE_MARKS.map((mark) => (
                  <div key={`r-${mark.label}`} className="flex items-center gap-1">
                    <span className="w-1.5 h-[1px] bg-slate-700" />
                    <span className={`text-[8px] font-mono font-bold leading-none ${mark.color}`}>
                      {mark.label}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div className="fader-shortcut-hint text-[10px] text-slate-400 font-mono mt-2 tracking-tight text-center">
            Phím tắt: Mũi tên <span className="text-blue-400 font-bold">↑</span> /{" "}
            <span className="text-blue-400 font-bold">↓</span>
          </div>
        </div>

        {/* Playlist Auto-Next Player Card */}
        <PlaylistPanel {...playlistProps} />
      </div>

      {/* Action Tools & Bottom Panic Stop */}
      <div className="bottom-group space-y-2.5 pt-3 border-t border-slate-800/80">
        {/* Sort Slots by Keypress Button */}
        <button
          type="button"
          onClick={onSortByKeymap}
          title="Sắp xếp lại vị trí các ô nhạc theo thứ tự phím tắt (1 → 9 → 0 → Q → P...)"
          className="bottom-action-btn w-full flex items-center justify-center gap-2 px-3 py-3 bg-violet-600/20 hover:bg-violet-600/30 text-violet-200 border border-violet-500/40 rounded-xl text-xs font-bold shadow-sm transition-all active:scale-98 cursor-pointer min-h-[46px] focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-400"
        >
          <ArrowUpDown className="w-4 h-4 text-violet-400" />
          <span>Sắp xếp theo phím tắt</span>
        </button>

        {/* Add Slot Button */}
        <button
          onClick={onAddSlot}
          className="bottom-action-btn w-full flex items-center justify-center gap-2 px-3 py-3 bg-blue-600/20 hover:bg-blue-600/30 text-blue-300 border border-blue-500/40 rounded-xl text-sm font-bold shadow-md shadow-blue-950/30 transition-all active:scale-98 cursor-pointer min-h-[46px]"
        >
          <PlusCircle className="w-4 h-4 text-blue-400" />
          <span> Thêm ô bài hát</span>
        </button>

        {/* Batch Load Files */}
        <button
          onClick={async () => {
            if (onTriggerBatchPickAudio) {
              try {
                const handled = await onTriggerBatchPickAudio();
                if (handled) return;
              } catch {
                // Fallback to browser file input
              }
            }
            batchAudioInputRef.current?.click();
          }}
          title="Chọn nhiều file nhạc để nạp nhanh (MP3, WAV, FLAC, OGG, M4A, AAC)"
          className="bottom-action-btn w-full flex items-center justify-center gap-2 px-3 py-3 bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-800 hover:border-slate-700 rounded-xl text-xs font-bold transition-colors cursor-pointer min-h-[46px]"
        >
          <FolderPlus className="w-4 h-4 text-indigo-400" />
          <span>Nạp nhiều file nhạc</span>
        </button>

        {/* Save & Load Presets */}
        <div className="grid grid-cols-2 gap-2">
          <button
            onClick={onSavePreset}
            title="Lưu gói Show (.pmshow kèm nhạc, gọn nhẹ gửi qua Zalo/Drive)"
            className="bottom-action-btn flex items-center justify-center gap-1.5 px-2.5 py-3 bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-800 hover:border-slate-700 rounded-xl text-xs font-bold transition-colors cursor-pointer min-h-[46px]"
          >
            <Save className="w-4 h-4 text-emerald-400" />
            <span>Lưu Preset</span>
          </button>
          <button
            onClick={async () => {
              if (onTriggerLoadPreset) {
                try {
                  const handled = await onTriggerLoadPreset();
                  if (handled) return;
                } catch {
                  // Fallback to file input
                }
              }
              fileInputRef.current?.click();
            }}
            title="Mở file Show (.pmshow hoặc .json cũ)"
            className="bottom-action-btn flex items-center justify-center gap-1.5 px-2.5 py-3 bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-800 hover:border-slate-700 rounded-xl text-xs font-bold transition-colors cursor-pointer min-h-[46px]"
          >
            <FolderOpen className="w-4 h-4 text-amber-400" />
            <span>Mở Preset</span>
          </button>
        </div>

        {/* Reset / New Show Button */}
        <button
          onClick={onResetAll}
          title="Làm mới toàn bộ danh sách bài hát để chuẩn bị cho Show mới"
          className="bottom-action-btn w-full flex items-center justify-center gap-2 px-3 py-3 bg-slate-900 hover:bg-slate-800 text-slate-200 hover:text-cyan-300 border border-slate-800 hover:border-slate-700 rounded-xl text-xs font-bold transition-colors cursor-pointer min-h-[46px]"
        >
          <RotateCcw className="w-4 h-4 text-cyan-400" />
          <span>Tạo Show mới</span>
        </button>

        {/* Panic Stop Button - Mouse Click ONLY */}
        <button
          onClick={onPanicStop}
          title="Dừng toàn bộ bài hát trên sân khấu (Chỉ kích hoạt bằng click chuột)"
          className="bottom-stop-btn w-full flex items-center justify-center gap-2 py-3 px-4 rounded-xl font-mono font-black text-xs uppercase tracking-wider bg-gradient-to-r from-rose-600 via-red-600 to-rose-700 hover:from-rose-500 hover:to-red-600 text-white shadow-xl shadow-rose-950/80 ring-2 ring-rose-500/50 hover:ring-rose-400 active:scale-95 transition-all cursor-pointer min-h-[46px]"
        >
          <AlertOctagon className="w-4 h-4 text-white" />
          <span>STOP</span>
        </button>

        {/* Hidden File Inputs */}
        <input
          ref={fileInputRef}
          type="file"
          accept=".json"
          className="hidden"
          onChange={onLoadPreset}
        />
        <input
          ref={batchAudioInputRef}
          type="file"
          multiple
          accept="audio/*,.mp3,.wav,.ogg,.flac,.m4a,.aac"
          className="hidden"
          onChange={handleBatchChange}
        />
      </div>
    </aside>
  );
};
