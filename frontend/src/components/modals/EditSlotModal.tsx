import React, { useState } from "react";
import { X, Check, Trash2, Pin, Tv } from "lucide-react";
import { useEventLinkState } from "../../features/eventlink/eventlinkStore";
import type { DeckSlotConfig, LinkedLedAction, StageColor } from "../../types";

const STAGE_COLORS: { id: StageColor; name: string; bg: string; border: string }[] = [
  { id: "slate", name: "Slate (Default)", bg: "bg-slate-700", border: "border-slate-500" },
  { id: "blue", name: "Blue (Speech / MC)", bg: "bg-blue-600", border: "border-blue-400" },
  { id: "emerald", name: "Green (Ambience)", bg: "bg-emerald-600", border: "border-emerald-400" },
  { id: "amber", name: "Gold (Fanfare / Award)", bg: "bg-amber-600", border: "border-amber-400" },
  { id: "rose", name: "Red (Alert / Climax)", bg: "bg-rose-600", border: "border-rose-400" },
  { id: "purple", name: "Purple (Performance)", bg: "bg-purple-600", border: "border-purple-400" },
  { id: "cyan", name: "Cyan (SFX / Claps)", bg: "bg-cyan-600", border: "border-cyan-400" },
  { id: "orange", name: "Orange (Intermission)", bg: "bg-orange-600", border: "border-orange-400" }
];

type LedTargetSelection = "none" | "cue" | "trigger" | "blackout";

interface EditSlotModalProps {
  slot: DeckSlotConfig;
  isOpen: boolean;
  onClose: () => void;
  onSave: (updated: Partial<DeckSlotConfig>) => void;
  onDelete?: (slotId: number) => void;
}

const EditSlotModalInner: React.FC<Omit<EditSlotModalProps, "isOpen">> = ({
  slot,
  onClose,
  onSave,
  onDelete
}) => {
  const { ledStageConnected, ledStageSnapshot } = useEventLinkState();

  const [label, setLabel] = useState(slot.label);
  const [keymap, setKeymap] = useState(slot.keymap);
  const [color, setColor] = useState<StageColor>(slot.color);
  const [cueInSeconds, setCueInSeconds] = useState(slot.cueInSeconds);
  const [isPinnedToMiniDeck, setIsPinnedToMiniDeck] = useState<boolean>(
    Boolean(slot.isPinnedToMiniDeck)
  );
  const [ledTarget, setLedTarget] = useState<LedTargetSelection>(
    slot.linkedLedAction?.target ?? "none"
  );
  const [ledTargetId, setLedTargetId] = useState<string>(
    slot.linkedLedAction?.targetId ?? ""
  );
  const [ledMode, setLedMode] = useState<"activate" | "toggle">(
    slot.linkedLedAction?.mode ?? "activate"
  );

  const cues = ledStageConnected && ledStageSnapshot ? ledStageSnapshot.cues : [];
  const triggers =
    ledStageConnected && ledStageSnapshot ? ledStageSnapshot.triggers : [];

  const handleTargetTypeChange = (nextTarget: LedTargetSelection) => {
    setLedTarget(nextTarget);
    if (nextTarget === "cue") {
      setLedTargetId("");
      setLedMode("activate");
    } else if (nextTarget === "trigger") {
      setLedTargetId(triggers[0]?.id ?? "logo");
      setLedMode("activate");
    } else if (nextTarget === "blackout") {
      setLedTargetId("");
      setLedMode("activate");
    }
  };

  const buildSavedLedAction = (): LinkedLedAction | undefined => {
    if (ledTarget === "none") return undefined;
    if (ledTarget === "cue") {
      return {
        target: "cue",
        targetId: ledTargetId.trim() || null,
        mode: "activate"
      };
    }
    if (ledTarget === "trigger") {
      const cleanId = ledTargetId.trim() || "logo";
      return {
        target: "trigger",
        targetId: cleanId,
        mode: ledMode
      };
    }
    return {
      target: "blackout",
      targetId: null,
      mode: ledMode
    };
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSave({
      label: label.trim() || `Slot ${slot.id}`,
      keymap: keymap.trim().toUpperCase(),
      color,
      cueInSeconds: Math.max(0, cueInSeconds),
      isPinnedToMiniDeck,
      linkedLedAction: buildSavedLedAction()
    });
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
      <div className="w-full max-w-md max-h-[92vh] flex flex-col bg-slate-900 border border-slate-700 rounded-xl shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-800 bg-slate-950/50 flex-shrink-0">
          <h3 className="text-base font-bold text-slate-100 flex items-center gap-2">
            Configure Slot #{slot.id}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-5 space-y-4 overflow-y-auto">
          {/* Label Input */}
          <div>
            <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
              Slot Custom Label
            </label>
            <input
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="e.g. MC In, Trao Giai, Fanfare..."
              className="w-full px-3 py-2 bg-slate-950 text-slate-100 rounded-lg border border-slate-700 text-sm focus:border-blue-500 focus:outline-none transition-colors"
              maxLength={40}
            />
          </div>

          {/* Hotkey & Cue In Row */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                Trigger Key
              </label>
              <input
                type="text"
                value={keymap}
                onChange={(e) => setKeymap(e.target.value.slice(-1))}
                className="w-full px-3 py-2 bg-slate-950 text-slate-100 rounded-lg border border-slate-700 text-sm font-mono text-center font-bold uppercase focus:border-blue-500 focus:outline-none transition-colors"
                maxLength={4}
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                Cue In (Seconds)
              </label>
              <input
                type="number"
                min="0"
                step="0.5"
                value={cueInSeconds}
                onChange={(e) => setCueInSeconds(parseFloat(e.target.value) || 0)}
                className="w-full px-3 py-2 bg-slate-950 text-slate-100 rounded-lg border border-slate-700 text-sm font-mono text-center focus:border-blue-500 focus:outline-none transition-colors"
              />
            </div>
          </div>

          {/* Color Coding Palette */}
          <div>
            <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-2">
              Stage Identification Color
            </label>
            <div className="grid grid-cols-4 gap-2">
              {STAGE_COLORS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setColor(c.id)}
                  className={`flex items-center justify-between px-2.5 py-2 rounded-lg border text-xs font-medium transition-all cursor-pointer ${
                    color === c.id
                      ? `${c.bg} text-white border-white ring-2 ring-white/50 shadow-md`
                      : "bg-slate-950/60 text-slate-400 border-slate-800 hover:border-slate-700 hover:text-slate-200"
                  }`}
                >
                  <span className="truncate">{c.name.split(" ")[0]}</span>
                  {color === c.id && <Check className="w-3.5 h-3.5 flex-shrink-0" />}
                </button>
              ))}
            </div>
          </div>

          {/* EventLink Ecosystem Controls (100% Thuần Tiếng Việt) */}
          <div className="pt-3 border-t border-slate-800 space-y-3">
            {/* Pin to LEDStage Mini Deck */}
            <label className="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-slate-950/70 border border-slate-800 cursor-pointer hover:border-slate-700 transition-colors">
              <div className="flex items-start gap-2">
                <Pin className="w-4 h-4 text-cyan-400 mt-0.5 flex-shrink-0" />
                <div>
                  <div className="text-xs font-bold text-slate-100">
                    Ghim lên bảng điều khiển nhanh LEDStage
                  </div>
                  <div className="text-[11px] text-slate-400">
                    Hiển thị ô nhạc này bên phần mềm trình chiếu LED để bấm phát nhanh
                  </div>
                </div>
              </div>
              <input
                type="checkbox"
                checked={isPinnedToMiniDeck}
                onChange={(e) => setIsPinnedToMiniDeck(e.target.checked)}
                className="w-4 h-4 rounded accent-cyan-500 cursor-pointer flex-shrink-0"
              />
            </label>

            {/* Linked LED Action when playing this slot */}
            <div className="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-2.5">
              <label className="flex items-center gap-1.5 text-xs font-bold text-slate-100">
                <Tv className="w-3.5 h-3.5 text-emerald-400 flex-shrink-0" />
                <span>Liên kết lệnh màn LED khi phát ô nhạc này</span>
              </label>

              <select
                value={ledTarget}
                onChange={(e) =>
                  handleTargetTypeChange(e.target.value as LedTargetSelection)
                }
                className="w-full px-3 py-2 bg-slate-900 text-slate-100 rounded-lg border border-slate-700 text-xs font-semibold focus:border-blue-500 focus:outline-none"
              >
                <option value="none">Không liên kết lệnh màn hình LED</option>
                <option value="cue">Chuyển tiết mục trên LEDStage</option>
                <option value="trigger">Kích hoạt nút nhanh trên LEDStage</option>
                <option value="blackout">Tắt đen màn hình LED</option>
              </select>

              {ledTarget === "cue" && (
                <div>
                  <label className="block text-[11px] font-semibold text-slate-300 mb-1">
                    Tiết mục đích trên LEDStage
                  </label>
                  {cues.length > 0 ? (
                    <select
                      value={ledTargetId}
                      onChange={(e) => setLedTargetId(e.target.value)}
                      className="w-full px-3 py-2 bg-slate-900 text-slate-100 rounded-lg border border-slate-700 text-xs focus:border-blue-500 focus:outline-none"
                    >
                      <option value="">Chuyển sang tiết mục kế tiếp</option>
                      {cues.map((cue) => (
                        <option key={cue.id} value={cue.id}>
                          #{cue.index + 1} — {cue.title}
                        </option>
                      ))}
                      {ledTargetId &&
                        !cues.some((cue) => cue.id === ledTargetId) && (
                          <option value={ledTargetId}>
                            Mã tiết mục đã lưu: {ledTargetId}
                          </option>
                        )}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={ledTargetId}
                      onChange={(e) => setLedTargetId(e.target.value)}
                      placeholder="Để trống để chuyển cảnh kế tiếp, hoặc nhập mã tiết mục..."
                      className="w-full px-3 py-2 bg-slate-900 text-slate-100 rounded-lg border border-slate-700 text-xs focus:border-blue-500 focus:outline-none"
                    />
                  )}
                </div>
              )}

              {ledTarget === "trigger" && (
                <div className="space-y-2">
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-300 mb-1">
                      Chọn nút kích nhanh
                    </label>
                    {triggers.length > 0 ? (
                      <select
                        value={ledTargetId}
                        onChange={(e) => setLedTargetId(e.target.value)}
                        className="w-full px-3 py-2 bg-slate-900 text-slate-100 rounded-lg border border-slate-700 text-xs focus:border-blue-500 focus:outline-none"
                      >
                        {triggers.map((trigger) => (
                          <option key={trigger.id} value={trigger.id}>
                            {trigger.label}
                          </option>
                        ))}
                        {ledTargetId &&
                          !triggers.some((t) => t.id === ledTargetId) && (
                            <option value={ledTargetId}>
                              Mã đã lưu: {ledTargetId}
                            </option>
                          )}
                      </select>
                    ) : (
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap gap-1.5">
                          {[
                            { id: "logo", label: "Logo chờ" },
                            { id: "loop", label: "Nền chờ" },
                            { id: "freeze", label: "Đóng băng" }
                          ].map((preset) => (
                            <button
                              key={preset.id}
                              type="button"
                              onClick={() => setLedTargetId(preset.id)}
                              className={`px-2 py-1 rounded-md border text-[11px] font-semibold cursor-pointer ${
                                ledTargetId === preset.id
                                  ? "bg-cyan-600 text-white border-cyan-400"
                                  : "bg-slate-900 text-slate-300 border-slate-700 hover:bg-slate-800"
                              }`}
                            >
                              {preset.label}
                            </button>
                          ))}
                        </div>
                        <input
                          type="text"
                          value={ledTargetId}
                          onChange={(e) => setLedTargetId(e.target.value)}
                          placeholder="Nhập mã nút kích nhanh (ví dụ: logo, freeze)..."
                          className="w-full px-3 py-1.5 bg-slate-900 text-slate-100 rounded-lg border border-slate-700 text-xs font-mono focus:border-blue-500 focus:outline-none"
                        />
                      </div>
                    )}
                  </div>

                  <div>
                    <label className="block text-[11px] font-semibold text-slate-300 mb-1">
                      Chế độ tác động
                    </label>
                    <select
                      value={ledMode}
                      onChange={(e) =>
                        setLedMode(e.target.value as "activate" | "toggle")
                      }
                      className="w-full px-3 py-1.5 bg-slate-900 text-slate-100 rounded-lg border border-slate-700 text-xs focus:border-blue-500 focus:outline-none"
                    >
                      <option value="activate">Kích hoạt ngay</option>
                      <option value="toggle">Đảo trạng thái (Bật / Tắt)</option>
                    </select>
                  </div>
                </div>
              )}

              {ledTarget === "blackout" && (
                <div>
                  <label className="block text-[11px] font-semibold text-slate-300 mb-1">
                    Chế độ tắt đen
                  </label>
                  <select
                    value={ledMode}
                    onChange={(e) =>
                      setLedMode(e.target.value as "activate" | "toggle")
                    }
                    className="w-full px-3 py-1.5 bg-slate-900 text-slate-100 rounded-lg border border-slate-700 text-xs focus:border-blue-500 focus:outline-none"
                  >
                    <option value="activate">Tắt đen ngay</option>
                    <option value="toggle">Đảo trạng thái Tắt đen</option>
                  </select>
                </div>
              )}
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex items-center justify-between gap-2.5 pt-3 border-t border-slate-800">
            {onDelete ? (
              <button
                type="button"
                onClick={() => {
                  if (
                    confirm(
                      `Bạn có chắc chắn muốn xóa Slot #${slot.id} (${slot.label}) không?`
                    )
                  ) {
                    onDelete(slot.id);
                    onClose();
                  }
                }}
                className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold text-rose-400 hover:text-white hover:bg-rose-900/60 border border-rose-900/50 transition-colors cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Xóa ô này</span>
              </button>
            ) : (
              <div />
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg text-sm font-medium text-slate-300 hover:bg-slate-800 transition-colors cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                className="px-5 py-2 rounded-lg text-sm font-bold bg-blue-600 hover:bg-blue-500 text-white shadow-lg shadow-blue-900/30 transition-all active:scale-95 cursor-pointer"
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

export const EditSlotModal: React.FC<EditSlotModalProps> = ({
  slot,
  isOpen,
  onClose,
  onSave,
  onDelete
}) => {
  if (!isOpen) return null;

  return (
    <EditSlotModalInner
      slot={slot}
      onClose={onClose}
      onSave={onSave}
      onDelete={onDelete}
    />
  );
};
