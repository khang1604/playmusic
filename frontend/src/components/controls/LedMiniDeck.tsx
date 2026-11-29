import React, { useState } from "react";
import {
  Tv,
  SkipForward,
  EyeOff,
  Image,
  Settings2,
  Zap,
  Volume1
} from "lucide-react";
import type { QuickTriggerSummary } from "@event-suite/protocol";
import { audioEngine } from "../../features/audio/audioEngine";
import {
  eventLinkStore,
  useEventLinkState
} from "../../features/eventlink/eventlinkStore";
import type { StageColor } from "../../types";
import { LedConnectionModal } from "./LedConnectionModal";

const TRIGGER_COLOR_STYLES: Record<
  StageColor,
  { active: string; idle: string }
> = {
  slate: {
    active: "bg-slate-700 text-white border-slate-400 ring-1 ring-slate-300",
    idle: "bg-slate-900/90 text-slate-200 border-slate-700 hover:bg-slate-800"
  },
  blue: {
    active: "bg-blue-600 text-white border-blue-300 ring-1 ring-blue-300",
    idle: "bg-blue-950/50 text-blue-200 border-blue-800/80 hover:bg-blue-900/50"
  },
  emerald: {
    active: "bg-emerald-600 text-white border-emerald-300 ring-1 ring-emerald-300",
    idle: "bg-emerald-950/50 text-emerald-200 border-emerald-800/80 hover:bg-emerald-900/50"
  },
  amber: {
    active: "bg-amber-500 text-black font-extrabold border-amber-200 ring-1 ring-amber-200",
    idle: "bg-amber-950/50 text-amber-200 border-amber-800/80 hover:bg-amber-900/50"
  },
  rose: {
    active: "bg-rose-600 text-white border-rose-300 ring-1 ring-rose-300",
    idle: "bg-rose-950/50 text-rose-200 border-rose-800/80 hover:bg-rose-900/50"
  },
  purple: {
    active: "bg-purple-600 text-white border-purple-300 ring-1 ring-purple-300",
    idle: "bg-purple-950/50 text-purple-200 border-purple-800/80 hover:bg-purple-900/50"
  },
  cyan: {
    active: "bg-cyan-500 text-black font-extrabold border-cyan-200 ring-1 ring-cyan-200",
    idle: "bg-cyan-950/50 text-cyan-200 border-cyan-800/80 hover:bg-cyan-900/50"
  },
  orange: {
    active: "bg-orange-600 text-white border-orange-300 ring-1 ring-orange-300",
    idle: "bg-orange-950/50 text-orange-200 border-orange-800/80 hover:bg-orange-900/50"
  }
};

function formatCountdown(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

export const LedMiniDeck: React.FC = () => {
  const state = useEventLinkState();
  const [isModalOpen, setIsModalOpen] = useState(false);

  const snapshot = state.ledStageSnapshot;
  const isConnected = state.ledStageConnected && snapshot !== null;
  const isDucked = state.duckRatio < 0.99;

  const handleResetDuck = () => {
    audioEngine.setDuckRatio(1.0, 400);
  };

  const handleGoNextCue = () => {
    eventLinkStore.sendCommand({
      type: "led.cue.command",
      action: "go"
    });
  };

  const handleToggleBlackout = () => {
    if (!snapshot) return;
    eventLinkStore.sendCommand({
      type: "led.blackout.command",
      active: !snapshot.isBlackout
    });
  };

  const handleToggleLogo = () => {
    if (!snapshot) return;
    const logoTrigger = snapshot.triggers.find((t) => t.kind === "logo");
    eventLinkStore.sendCommand({
      type: "led.trigger.command",
      triggerId: logoTrigger ? logoTrigger.id : "logo",
      mode: "toggle"
    });
  };

  const handleQuickTrigger = (trigger: QuickTriggerSummary) => {
    if (trigger.kind === "blackout") {
      eventLinkStore.sendCommand({
        type: "led.blackout.command",
        active: !trigger.active
      });
      return;
    }
    eventLinkStore.sendCommand({
      type: "led.trigger.command",
      triggerId: trigger.id,
      mode: "toggle"
    });
  };

  // Collapsed state when LEDStage is not connected
  if (!isConnected) {
    return (
      <>
        <section
          aria-label="Trạng thái kết nối LEDStage"
          className="led-mini-deck-collapsed flex items-center justify-between gap-2 px-3 py-1.5 bg-slate-950/90 border-b border-slate-800/80 flex-shrink-0"
        >
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={`w-2 h-2 rounded-full flex-shrink-0 ${
                state.transportStatus === "auth_failed"
                  ? "bg-rose-500"
                  : state.config.enabled
                  ? "bg-slate-600"
                  : "bg-slate-700"
              }`}
            />
            <Tv className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
            <span className="text-xs font-semibold text-slate-300 truncate">
              LEDStage: Chưa kết nối
            </span>
            {state.config.mode === "lan" && (
              <span className="hidden sm:inline-block px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-[10px] font-mono text-slate-400">
                Mạng nội bộ {state.config.host}:{state.config.port}
              </span>
            )}
            {state.transportStatus === "auth_failed" && state.authError && (
              <span className="px-2 py-0.5 rounded bg-rose-950/80 border border-rose-700/60 text-[11px] font-semibold text-rose-200 truncate">
                {state.authError}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 flex-shrink-0">
            {isDucked && (
              <button
                type="button"
                onClick={handleResetDuck}
                title="Bấm để khôi phục âm lượng nhạc nền về 100%"
                className="flex items-center gap-1 px-2 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/50 text-[11px] font-bold text-amber-300 transition-colors cursor-pointer"
              >
                <Volume1 className="w-3.5 h-3.5" />
                <span>Nhạc nền {Math.round(state.duckRatio * 100)}%</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setIsModalOpen(true)}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-xs font-semibold text-slate-200 transition-colors cursor-pointer"
            >
              <Settings2 className="w-3.5 h-3.5 text-cyan-400" />
              <span>Cài đặt kết nối</span>
            </button>
          </div>
        </section>

        {isModalOpen && (
          <LedConnectionModal
            initialConfig={state.config}
            authError={state.authError}
            onClose={() => setIsModalOpen(false)}
          />
        )}
      </>
    );
  }

  const extraQuickTriggers = snapshot.triggers
    .filter((t) => t.kind !== "blackout" && t.kind !== "logo")
    .slice(0, 4);

  const isLogoActive =
    snapshot.isLogoActive ||
    Boolean(snapshot.triggers.find((t) => t.kind === "logo")?.active);

  return (
    <>
      <section
        aria-label="Bảng điều khiển nhanh LEDStage"
        className="led-mini-deck-expanded flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-slate-900/95 border-b border-slate-800 flex-shrink-0"
      >
        {/* Left: Live Cue Status */}
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-emerald-950/70 border border-emerald-700/60 flex-shrink-0">
            <span className="w-2 h-2 rounded-full bg-emerald-400" />
            <Tv className="w-3.5 h-3.5 text-emerald-400" />
            <span className="text-[11px] font-bold text-emerald-300">
              LEDStage
            </span>
          </div>

          <div className="min-w-0 flex items-center gap-2">
            <span className="text-xs font-bold text-slate-100 truncate max-w-[260px] lg:max-w-[360px]">
              Đang chiếu: {snapshot.liveCueTitle || "Chưa chọn tiết mục"}
            </span>

            {snapshot.remainingSeconds > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-slate-950 border border-slate-800 font-mono tabular-nums text-[11px] font-bold text-cyan-300 flex-shrink-0">
                -{formatCountdown(snapshot.remainingSeconds)}
              </span>
            )}

            {isDucked && (
              <button
                type="button"
                onClick={handleResetDuck}
                title="Đang tự động giảm nhạc nền theo video LED. Bấm để khôi phục 100%"
                className="flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/50 text-[11px] font-bold text-amber-300 transition-colors cursor-pointer flex-shrink-0"
              >
                <Volume1 className="w-3 h-3" />
                <span>Hạ nền {Math.round(state.duckRatio * 100)}%</span>
              </button>
            )}
          </div>
        </div>

        {/* Right: Stage Controls + Quick Triggers (Blackout separated from GO) */}
        <div className="flex flex-wrap items-center gap-1.5">
          {/* Primary GO LED Cue Button */}
          <button
            type="button"
            onClick={handleGoNextCue}
            title="Chuyển sang tiết mục LED kế tiếp"
            className="led-mini-btn flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow-sm shadow-emerald-950/80 transition-colors cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-300"
          >
            <SkipForward className="w-3.5 h-3.5" />
            <span>Chuyển cảnh LED</span>
          </button>

          {/* Logo Standby Toggle */}
          <button
            type="button"
            onClick={handleToggleLogo}
            title="Bật hoặc tắt màn hình Logo chờ"
            className={`led-mini-btn flex items-center gap-1.5 px-2.5 py-1.5 min-h-[36px] rounded-lg border text-xs font-bold transition-colors cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-400 ${
              isLogoActive
                ? "bg-blue-600 text-white border-blue-300 ring-1 ring-blue-300"
                : "bg-slate-950/90 text-slate-200 border-slate-700 hover:bg-slate-800"
            }`}
          >
            <Image className="w-3.5 h-3.5" />
            <span>Logo chờ</span>
          </button>

          {/* Up to 4 Quick Triggers from ledstage.snapshot */}
          {extraQuickTriggers.map((trigger) => {
            const palette =
              TRIGGER_COLOR_STYLES[trigger.color] || TRIGGER_COLOR_STYLES.slate;
            return (
              <button
                key={trigger.id}
                type="button"
                onClick={() => handleQuickTrigger(trigger)}
                title={`Kích nhanh LED: ${trigger.label}`}
                className={`led-mini-btn flex items-center gap-1 px-2.5 py-1.5 min-h-[36px] rounded-lg border text-xs font-bold transition-colors cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400 ${
                  trigger.active ? palette.active : palette.idle
                }`}
              >
                <Zap className="w-3 h-3 flex-shrink-0" />
                <span className="truncate max-w-[110px]">{trigger.label}</span>
              </button>
            );
          })}

          <span
            aria-hidden="true"
            className="w-px h-5 bg-slate-700/80 mx-0.5 hidden sm:inline-block"
          />

          {/* Separated Blackout Button to prevent accidental clicks near GO */}
          <button
            type="button"
            onClick={handleToggleBlackout}
            title="Tắt đen khẩn cấp màn hình LED"
            className={`led-mini-btn flex items-center gap-1.5 px-2.5 py-1.5 min-h-[36px] rounded-lg border text-xs font-bold transition-colors cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-rose-400 ${
              snapshot.isBlackout
                ? "bg-rose-600 text-white border-rose-300 ring-2 ring-rose-400/70"
                : "bg-slate-950/90 text-rose-300 border-rose-900/70 hover:bg-rose-950/70"
            }`}
          >
            <EyeOff className="w-3.5 h-3.5" />
            <span>Tắt đen</span>
          </button>

          <button
            type="button"
            onClick={() => setIsModalOpen(true)}
            aria-label="Cài đặt kết nối"
            title="Cài đặt kết nối LEDStage"
            className="p-2 min-h-[36px] min-w-[36px] rounded-lg bg-slate-950/80 hover:bg-slate-800 border border-slate-800 text-slate-300 transition-colors cursor-pointer flex items-center justify-center"
          >
            <Settings2 className="w-3.5 h-3.5 text-cyan-400" />
          </button>
        </div>
      </section>

      {isModalOpen && (
        <LedConnectionModal
          initialConfig={state.config}
          authError={state.authError}
          onClose={() => setIsModalOpen(false)}
        />
      )}
    </>
  );
};
