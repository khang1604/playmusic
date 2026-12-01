import React from "react";
import { RefreshCw } from "lucide-react";
import {
  eventLinkStore,
  useEventLinkState
} from "../../features/eventlink/eventlinkStore";

interface EcosystemStatusCardProps {
  loadedSlotsCount: number;
}

export const EcosystemStatusCard: React.FC<EcosystemStatusCardProps> = ({
  loadedSlotsCount
}) => {
  const state = useEventLinkState();
  const isConnected = state.ledStageConnected;

  return (
    <div className="ecosystem-status-card px-3 py-2 bg-slate-900/80 rounded-xl border border-slate-800/90 flex items-center justify-between gap-2">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <span
            className={`w-2 h-2 rounded-full flex-shrink-0 transition-colors ${
              isConnected
                ? "bg-emerald-400 shadow-sm shadow-emerald-400/50"
                : "bg-slate-600"
            }`}
          />
          <span className="text-[11px] font-bold text-slate-200 truncate">
            {isConnected ? "LEDStage: Kết nối" : "LEDStage: Chưa kết nối"}
          </span>
        </div>
        <div className="pl-4 text-[10px] font-mono text-slate-400 mt-0.5">
          {loadedSlotsCount} bài sẵn sàng
        </div>
      </div>

      <button
        type="button"
        onClick={() => eventLinkStore.triggerReconnect()}
        aria-label="Kết nối lại LEDStage"
        title="Kết nối lại LEDStage (127.0.0.1:45720)"
        className="p-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-800 hover:border-slate-700 text-slate-400 hover:text-cyan-300 transition-colors cursor-pointer flex items-center justify-center flex-shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
      >
        <RefreshCw
          className={`w-3.5 h-3.5 ${
            state.transportStatus === "connecting" ? "animate-spin text-cyan-400" : ""
          }`}
        />
      </button>
    </div>
  );
};
