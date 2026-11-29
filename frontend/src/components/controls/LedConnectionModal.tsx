import React, { useState } from "react";
import { X, Wifi, Monitor, Lock, Check } from "lucide-react";
import {
  DEFAULT_EVENTLINK_HOST,
  DEFAULT_EVENTLINK_PORT
} from "@event-suite/protocol";
import {
  eventLinkStore,
  type EventLinkConnectionConfig,
  type EventLinkConnectionMode
} from "../../features/eventlink/eventlinkStore";

interface LedConnectionModalProps {
  initialConfig: EventLinkConnectionConfig;
  authError: string | null;
  onClose: () => void;
}

export const LedConnectionModal: React.FC<LedConnectionModalProps> = ({
  initialConfig,
  authError,
  onClose
}) => {
  const [enabled, setEnabled] = useState<boolean>(initialConfig.enabled);
  const [mode, setMode] = useState<EventLinkConnectionMode>(initialConfig.mode);
  const [host, setHost] = useState<string>(
    initialConfig.mode === "lan" ? initialConfig.host : "192.168.1.10"
  );
  const [port, setPort] = useState<number>(
    initialConfig.port || DEFAULT_EVENTLINK_PORT
  );
  const [pin, setPin] = useState<string>(initialConfig.pin);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    eventLinkStore.updateConfig({
      enabled,
      mode,
      host: mode === "local" ? DEFAULT_EVENTLINK_HOST : host,
      port: port || DEFAULT_EVENTLINK_PORT,
      pin: mode === "lan" ? pin : ""
    });
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
      <div className="w-full max-w-md bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-800 bg-slate-950/70">
          <div className="flex items-center gap-2">
            <Wifi className="w-4 h-4 text-cyan-400" />
            <h3 className="text-sm font-bold text-slate-100">
              Cài đặt kết nối LEDStage
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng hộp thoại cài đặt kết nối"
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          {authError && (
            <div className="px-3 py-2 rounded-lg bg-rose-950/70 border border-rose-700/70 text-xs text-rose-200">
              {authError}
            </div>
          )}

          <label className="flex items-center justify-between p-3 rounded-xl bg-slate-950/80 border border-slate-800 cursor-pointer">
            <div>
              <div className="text-xs font-bold text-slate-100">
                Đồng bộ thời gian thực với LEDStage
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                Tự động nhận lệnh giảm nhạc nền và điều khiển chéo màn hình LED
              </div>
            </div>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="w-4 h-4 rounded accent-cyan-500 cursor-pointer"
            />
          </label>

          <div>
            <span className="block text-xs font-semibold text-slate-300 mb-2">
              Phương thức kết nối
            </span>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setMode("local")}
                className={`flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl border text-xs font-bold transition-colors cursor-pointer ${
                  mode === "local"
                    ? "bg-cyan-600/25 border-cyan-400 text-cyan-200"
                    : "bg-slate-950/70 border-slate-800 text-slate-400 hover:text-slate-200"
                }`}
              >
                <Monitor className="w-3.5 h-3.5" />
                <span>Cùng máy tính</span>
              </button>
              <button
                type="button"
                onClick={() => setMode("lan")}
                className={`flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl border text-xs font-bold transition-colors cursor-pointer ${
                  mode === "lan"
                    ? "bg-blue-600/25 border-blue-400 text-blue-200"
                    : "bg-slate-950/70 border-slate-800 text-slate-400 hover:text-slate-200"
                }`}
              >
                <Wifi className="w-3.5 h-3.5" />
                <span>Mạng nội bộ (LAN)</span>
              </button>
            </div>
          </div>

          {mode === "local" ? (
            <div className="p-3 rounded-xl bg-slate-950/70 border border-slate-800/90 text-xs text-slate-300 leading-relaxed">
              Tự động kết nối với phần mềm <span className="font-bold text-white">LEDStage</span> chạy trên cùng máy tính qua địa chỉ <span className="font-mono text-cyan-300">127.0.0.1:{DEFAULT_EVENTLINK_PORT}</span>.
            </div>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-3 gap-2.5">
                <div className="col-span-2">
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    Địa chỉ máy chiếu LED
                  </label>
                  <input
                    type="text"
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    placeholder="192.168.1.50"
                    className="w-full px-3 py-2 bg-slate-950 text-slate-100 rounded-lg border border-slate-700 text-xs font-mono focus:border-blue-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    Cổng
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={port}
                    onChange={(e) =>
                      setPort(parseInt(e.target.value, 10) || DEFAULT_EVENTLINK_PORT)
                    }
                    className="w-full px-2.5 py-2 bg-slate-950 text-slate-100 rounded-lg border border-slate-700 text-xs font-mono text-center focus:border-blue-500 focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-300 mb-1">
                  <Lock className="w-3.5 h-3.5 text-amber-400" />
                  <span>Mã PIN ghép nối</span>
                </label>
                <input
                  type="password"
                  value={pin}
                  onChange={(e) => setPin(e.target.value)}
                  maxLength={32}
                  placeholder="Nhập mã PIN hiển thị trên LEDStage..."
                  className="w-full px-3 py-2 bg-slate-950 text-slate-100 rounded-lg border border-slate-700 text-xs font-mono focus:border-blue-500 focus:outline-none"
                />
                <p className="text-[11px] text-slate-400 mt-1">
                  Mã PIN chỉ lưu tạm trong phiên hiện tại để bảo vệ an toàn sân khấu.
                </p>
              </div>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-300 hover:bg-slate-800 transition-colors cursor-pointer"
            >
              Đóng
            </button>
            <button
              type="submit"
              className="flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-bold bg-blue-600 hover:bg-blue-500 text-white shadow-lg shadow-blue-950/50 transition-colors cursor-pointer"
            >
              <Check className="w-3.5 h-3.5" />
              <span>Lưu kết nối</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
