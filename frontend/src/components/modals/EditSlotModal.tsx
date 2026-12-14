import React, { useEffect, useState } from "react";
import { X, Check, Trash2, Eraser, Music } from "lucide-react";
import { resolveSlotDisplayLabel, stripAudioExtension } from "../../utils/slotLabel";
import type { DeckSlotConfig, StageColor } from "../../types";

const STAGE_COLORS: { id: StageColor; name: string; bg: string; border: string; dot: string }[] = [
  { id: "slate", name: "Mặc định", bg: "bg-slate-700", border: "border-slate-500", dot: "bg-slate-400" },
  { id: "blue", name: "Xanh dương", bg: "bg-blue-600", border: "border-blue-400", dot: "bg-blue-500" },
  { id: "emerald", name: "Xanh lá", bg: "bg-emerald-600", border: "border-emerald-400", dot: "bg-emerald-500" },
  { id: "amber", name: "Vàng", bg: "bg-amber-600", border: "border-amber-400", dot: "bg-amber-400" },
  { id: "rose", name: "Đỏ", bg: "bg-rose-600", border: "border-rose-400", dot: "bg-rose-500" },
  { id: "purple", name: "Tím", bg: "bg-purple-600", border: "border-purple-400", dot: "bg-purple-500" },
  { id: "cyan", name: "Cyan", bg: "bg-cyan-600", border: "border-cyan-400", dot: "bg-cyan-400" },
  { id: "orange", name: "Cam", bg: "bg-orange-600", border: "border-orange-400", dot: "bg-orange-500" }
];

interface EditSlotModalProps {
  slot: DeckSlotConfig;
  durationSeconds?: number;
  isOpen: boolean;
  onClose: () => void;
  onSave: (updated: Partial<DeckSlotConfig>) => void;
  onUnloadAudio?: (slotId: number) => void;
  onDelete?: (slotId: number) => void;
}

function formatDurationBadge(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")} (${seconds.toFixed(1)}s)`;
}

export const EditSlotModal: React.FC<EditSlotModalProps> = ({
  slot,
  durationSeconds = 0,
  isOpen,
  onClose,
  onSave,
  onUnloadAudio,
  onDelete
}) => {
  const [label, setLabel] = useState(() => resolveSlotDisplayLabel(slot));
  const [keymap, setKeymap] = useState(slot.keymap);
  const [color, setColor] = useState<StageColor>(slot.color);
  const [cueInInput, setCueInInput] = useState(() => String(slot.cueInSeconds || 0));
  const [cueOutInput, setCueOutInput] = useState(() => String(slot.cueOutSeconds || 0));
  const [validationError, setValidationError] = useState<string | null>(null);

  // Always re-sync modal draft values from the latest slot whenever opened or slot changes
  useEffect(() => {
    if (!isOpen) return;
    setLabel(resolveSlotDisplayLabel(slot));
    setKeymap(slot.keymap);
    setColor(slot.color);
    setCueInInput(String(slot.cueInSeconds || 0));
    setCueOutInput(String(slot.cueOutSeconds || 0));
    setValidationError(null);
  }, [isOpen, slot]);

  if (!isOpen) return null;

  const effectiveDuration = durationSeconds > 0 ? durationSeconds : slot.durationSeconds;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsedIn = parseFloat(cueInInput);
    const parsedOut = parseFloat(cueOutInput);
    const safeCueIn = Math.max(0, Number.isFinite(parsedIn) ? parsedIn : 0);
    let safeCueOut = Math.max(0, Number.isFinite(parsedOut) ? parsedOut : 0);

    if (effectiveDuration > 0 && safeCueIn >= effectiveDuration) {
      setValidationError(
        `Cue In (${safeCueIn}s) phải nhỏ hơn tổng thời lượng bài (${effectiveDuration.toFixed(1)}s).`
      );
      return;
    }

    if (safeCueOut > 0 && safeCueOut <= safeCueIn) {
      setValidationError("Cue Out phải lớn hơn Cue In (hoặc nhập 0 để phát hết bài).");
      return;
    }

    if (effectiveDuration > 0 && safeCueOut >= effectiveDuration) {
      safeCueOut = 0;
    }

    const trimmedLabel = label.trim();
    const resolvedLabel = trimmedLabel
      ? trimmedLabel
      : slot.fileName
      ? stripAudioExtension(slot.fileName)
      : "";

    onSave({
      label: resolvedLabel,
      keymap: keymap.trim().toUpperCase(),
      color,
      cueInSeconds: safeCueIn,
      cueOutSeconds: safeCueOut
    });
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
      <div className="w-full max-w-md bg-slate-900 border border-slate-700 rounded-xl shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800 bg-slate-950/50">
          <h3 className="text-base font-bold text-slate-100 flex items-center gap-2">
            <span>Cài đặt ô phím</span>
            <span className="px-2 py-0.5 rounded bg-slate-800 border border-slate-700 font-mono text-xs text-blue-300">
              {slot.keymap || "?"}
            </span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng cài đặt"
            className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          {/* Loaded Audio File Summary */}
          {slot.fileName && (
            <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-950/90 border border-slate-800 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <Music className="w-3.5 h-3.5 text-emerald-400 flex-shrink-0" />
                <span className="text-slate-300 truncate font-medium" title={slot.fileName}>
                  {slot.fileName}
                </span>
              </div>
              {effectiveDuration > 0 && (
                <span className="font-mono text-[11px] text-slate-400 flex-shrink-0">
                  {formatDurationBadge(effectiveDuration)}
                </span>
              )}
            </div>
          )}

          {/* Label & Hotkey Row */}
          <div className="grid grid-cols-[1fr_92px] gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                Tên hiển thị bài hát
              </label>
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={
                  slot.fileName
                    ? stripAudioExtension(slot.fileName)
                    : "Để trống nếu chưa nạp nhạc..."
                }
                className="w-full px-3 py-2 bg-slate-950 text-slate-100 rounded-lg border border-slate-700 text-sm focus:border-blue-500 focus:outline-none transition-colors"
                maxLength={120}
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                Phím tắt
              </label>
              <input
                type="text"
                value={keymap}
                onChange={(e) => setKeymap(e.target.value.slice(-1))}
                className="w-full px-3 py-2 bg-slate-950 text-slate-100 rounded-lg border border-slate-700 text-sm font-mono text-center font-bold uppercase focus:border-blue-500 focus:outline-none transition-colors"
                maxLength={4}
              />
            </div>
          </div>

          {/* Cue In & Cue Out Row */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                Cue In
              </label>
              <input
                type="number"
                min="0"
                step="0.5"
                value={cueInInput}
                onChange={(e) => {
                  setCueInInput(e.target.value);
                  setValidationError(null);
                }}
                className="w-full px-3 py-2 bg-slate-950 text-blue-300 rounded-lg border border-slate-700 text-sm font-mono text-center font-bold focus:border-blue-500 focus:outline-none transition-colors"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                Cue Out
              </label>
              <input
                type="number"
                min="0"
                step="0.5"
                value={cueOutInput}
                onChange={(e) => {
                  setCueOutInput(e.target.value);
                  setValidationError(null);
                }}
                placeholder="0 = hết bài"
                className="w-full px-3 py-2 bg-slate-950 text-amber-300 rounded-lg border border-slate-700 text-sm font-mono text-center font-bold focus:border-amber-500 focus:outline-none transition-colors"
              />
            </div>
          </div>

          {validationError && (
            <div className="px-3 py-2 rounded-lg bg-rose-950/70 border border-rose-500/60 text-xs text-rose-200 font-medium">
              {validationError}
            </div>
          )}

          {/* Color Coding Palette */}
          <div>
            <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-2">
              Màu nhận diện sân khấu
            </label>
            <div className="grid grid-cols-2 gap-2">
              {STAGE_COLORS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setColor(c.id)}
                  title={c.name}
                  aria-label={c.name}
                  aria-pressed={color === c.id}
                  className={`flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg border text-xs font-medium transition-all cursor-pointer ${
                    color === c.id
                      ? `${c.bg} text-white border-white ring-2 ring-white/50 shadow-md`
                      : "bg-slate-950/60 text-slate-300 border-slate-800 hover:border-slate-700 hover:text-white"
                  }`}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <span
                      className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${c.dot} ${
                        color === c.id ? "ring-2 ring-white/80" : ""
                      }`}
                      aria-hidden="true"
                    />
                    <span className="truncate">{c.name}</span>
                  </span>
                  {color === c.id && <Check className="w-3.5 h-3.5 flex-shrink-0" />}
                </button>
              ))}
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-800">
            <div className="flex items-center gap-1.5">
              {slot.fileName && onUnloadAudio && (
                <button
                  type="button"
                  onClick={() => {
                    if (
                      confirm(
                        `Gỡ bài nhạc "${resolveSlotDisplayLabel(slot) || slot.fileName}" khỏi ô phím ${slot.keymap}? (Thẻ và phím tắt vẫn được giữ nguyên)`
                      )
                    ) {
                      onUnloadAudio(slot.id);
                      onClose();
                    }
                  }}
                  title="Gỡ file nhạc và đưa thẻ này về trạng thái trống ban đầu"
                  className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-semibold text-amber-300 hover:text-white hover:bg-amber-900/60 border border-amber-800/60 transition-colors cursor-pointer"
                >
                  <Eraser className="w-3.5 h-3.5" />
                  <span>Gỡ bài nhạc</span>
                </button>
              )}

              {onDelete && (
                <button
                  type="button"
                  onClick={() => {
                    const title = resolveSlotDisplayLabel(slot) || `phím ${slot.keymap}`;
                    if (confirm(`Bạn có chắc chắn muốn xóa vĩnh viễn thẻ "${title}" không?`)) {
                      onDelete(slot.id);
                      onClose();
                    }
                  }}
                  title="Xóa hẳn thẻ này khỏi bảng điều khiển"
                  className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-semibold text-rose-400 hover:text-white hover:bg-rose-900/60 border border-rose-900/50 transition-colors cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Xóa ô</span>
                </button>
              )}
            </div>

            <div className="flex items-center gap-2 ml-auto">
              <button
                type="button"
                onClick={onClose}
                className="px-3.5 py-2 rounded-lg text-sm font-medium text-slate-300 hover:bg-slate-800 transition-colors cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                className="px-4 py-2 rounded-lg text-sm font-bold bg-blue-600 hover:bg-blue-500 text-white shadow-lg shadow-blue-900/30 transition-all active:scale-95 cursor-pointer"
              >
                Lưu cài đặt
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
