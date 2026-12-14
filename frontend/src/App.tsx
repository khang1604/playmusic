import React, { useState, useEffect, useCallback, useRef } from "react";
import { Music, RotateCcw, AlertTriangle } from "lucide-react";
import { DeckCard } from "./components/deck/DeckCard";
import { MasterConsole } from "./components/controls/MasterConsole";
import { audioEngine, isTauriRuntime } from "./features/audio/audioEngine";
import { useEventLinkBridge } from "./features/eventlink/useEventLinkBridge";
import { usePlaylistController } from "./features/playlist/usePlaylistController";
import { useCardDragReorder } from "./hooks/useCardDragReorder";
import { DEFAULT_KEYMAPS, reorderSlots, sortSlotsByKeymap } from "./utils/slotSorting";
import {
  DEFAULT_SLOT_COUNT,
  isLegacyPlaceholderLabel,
  normalizeLoadedSlots,
  resolveSlotDisplayLabel,
  stripAudioExtension
} from "./utils/slotLabel";
import { logger } from "./utils/logger";
import {
  saveSlotAudio,
  getSlotAudio,
  deleteSlotAudio,
  clearAllSlotAudio,
  findAudioByFileName,
  blobToBase64,
  base64ToArrayBuffer
} from "./utils/audioStorage";
import {
  pickNativeAudioFiles,
  pickShowBundleNative,
  saveShowBundleNative
} from "./utils/tauriShowBridge";
import { buildStreamingPresetBlob } from "./utils/presetSerializer";
import { DeckSlotSchema, EventPresetSchema, type DeckSlotConfig } from "./types";

function generateDefaultSlots(count = DEFAULT_SLOT_COUNT): DeckSlotConfig[] {
  return Array.from({ length: count }, (_, index) => {
    const id = index + 1;
    return {
      id,
      keymap: DEFAULT_KEYMAPS[index] || `${id}`,
      label: "",
      fileName: null,
      filePath: null,
      fileUrl: null,
      audioBase64: null,
      durationSeconds: 0,
      cueInSeconds: 0,
      cueOutSeconds: 0,
      volume: 1.0,
      isMuted: false,
      isLooping: false,
      color: "slate",
      isPinnedToMiniDeck: false
    };
  });
}

interface RestoredAudioResult {
  durationSeconds: number;
  filePath?: string | null;
}

/**
 * Attempt to restore audio for a slot:
 * - Tauri desktop (Rust Native Engine): loads directly from disk / local cache via
 *   `audioEngine.loadAudioPath` (zero JS PCM, zero IndexedDB duplication), with one-time
 *   IndexedDB migration fallback for shows upgraded from v2.1.0.
 * - Standalone Web Browser: restores from IndexedDB into Web Audio API.
 */
async function restoreAudioForSlot(
  slot: DeckSlotConfig,
  presetParentDir?: string
): Promise<RestoredAudioResult | null> {
  const isRustNative = audioEngine.getBackendMode() === "rust-native";

  if (isRustNative) {
    // Candidate A: slot.filePath (local disk or app_cache_dir)
    if (slot.filePath) {
      try {
        const loaded = await audioEngine.loadAudioPath(
          slot.id,
          slot.filePath,
          slot.fileName || `slot_${slot.id}`,
          slot.cueInSeconds,
          slot.cueOutSeconds ?? 0
        );
        return {
          durationSeconds: loaded.durationSeconds,
          filePath: loaded.cachedPath || slot.filePath
        };
      } catch {
        logger.debug(
          `Could not load stored filePath '${slot.filePath}' for slot #${slot.id}`
        );
      }
    }

    // Candidate B: Same directory as preset file (presetParentDir + slot.fileName)
    if (presetParentDir && slot.fileName) {
      try {
        const sep = presetParentDir.includes("\\") ? "\\" : "/";
        const candidate = `${presetParentDir}${sep}${slot.fileName}`;
        const loaded = await audioEngine.loadAudioPath(
          slot.id,
          candidate,
          slot.fileName,
          slot.cueInSeconds,
          slot.cueOutSeconds ?? 0
        );
        return {
          durationSeconds: loaded.durationSeconds,
          filePath: loaded.cachedPath || candidate
        };
      } catch {
        // Not in preset folder
      }
    }

    // Candidate C: One-time guarded migration from v2.1.0 IndexedDB cache into Rust disk cache
    try {
      const cached = await getSlotAudio(slot.id);
      if (
        cached &&
        slot.fileName &&
        cached.fileName.toLowerCase().trim() === slot.fileName.toLowerCase().trim()
      ) {
        const arrayBuf = await cached.blob.arrayBuffer();
        const loaded = await audioEngine.loadAudioBuffer(
          slot.id,
          arrayBuf,
          cached.fileName
        );
        await deleteSlotAudio(slot.id);
        return {
          durationSeconds: loaded.durationSeconds,
          filePath: loaded.cachedPath || slot.filePath
        };
      }
    } catch (idbErr) {
      logger.warn(`IndexedDB migration read failed for slot #${slot.id}`, idbErr);
    }

    return null;
  }

  // Standalone Web Browser fallback: restore from IndexedDB into Web Audio API
  try {
    const cached = await getSlotAudio(slot.id);
    if (cached) {
      const arrayBuf = await cached.blob.arrayBuffer();
      const loaded = await audioEngine.loadAudioBuffer(
        slot.id,
        arrayBuf,
        cached.fileName
      );
      return { durationSeconds: loaded.durationSeconds };
    }
  } catch (idbErr) {
    logger.warn(`IndexedDB read failed for slot #${slot.id}`, idbErr);
  }

  return null;
}

export const App: React.FC = () => {
  const [eventName, setEventName] = useState(() => {
    return localStorage.getItem("playmusic_session_event") || "Ubuntu Stage Show 01";
  });
  const [masterVolume, setMasterVolume] = useState(1.0);
  const [fadeDurationMs, setFadeDurationMs] = useState(1000);
  const [exclusiveMode, setExclusiveMode] = useState(() => {
    return localStorage.getItem("playmusic_session_exclusive") === "true";
  });

  const [slots, setSlots] = useState<DeckSlotConfig[]>(() => {
    try {
      const saved = localStorage.getItem("playmusic_session_slots");
      if (saved) {
        const parsed: unknown = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const validated = parsed
            .map((item) => DeckSlotSchema.safeParse(item))
            .filter((res): res is { success: true; data: DeckSlotConfig } => res.success)
            .map((res) => res.data);
          if (validated.length > 0) {
            return normalizeLoadedSlots(validated, DEFAULT_SLOT_COUNT);
          }
        }
      }
    } catch {
      // Fallback
    }
    return generateDefaultSlots(DEFAULT_SLOT_COUNT);
  });

  const [activeCount, setActiveCount] = useState(0);
  const [batchLoadingProgress, setBatchLoadingProgress] = useState<{
    current: number;
    total: number;
    fileName: string;
  } | null>(null);
  const [showResetModal, setShowResetModal] = useState(false);
  const [sessionKey, setSessionKey] = useState(0);
  const [isBrowserAudioBlocked, setIsBrowserAudioBlocked] = useState(() =>
    audioEngine.isAudioBlockedByBrowser()
  );

  useEffect(() => {
    return audioEngine.subscribeAudioBlocked((blocked) => {
      setIsBrowserAudioBlocked(blocked);
    });
  }, []);

  const relinkAudioInputRef = useRef<HTMLInputElement>(null);
  const slotsRef = useRef(slots);
  slotsRef.current = slots;

  const playlist = usePlaylistController({
    slots,
    fadeDurationMs,
    exclusiveMode
  });

  useEventLinkBridge({
    eventName,
    masterVolume,
    fadeDurationMs,
    slots,
    onRemotePlayTrigger: playlist.notifyManualSlotTrigger,
    onRemoteStopTrigger: playlist.notifyManualSlotStop,
    onRemotePanic: playlist.disarmPlaylist
  });

  const handleSortByKeymap = useCallback(() => {
    setSlots((prev) => sortSlotsByKeymap(prev));
    logger.info("Slots sorted by keymap order");
  }, []);

  const handleReorderSlots = useCallback((sourceSlotId: number, targetSlotId: number) => {
    setSlots((prev) => reorderSlots(prev, sourceSlotId, targetSlotId));
  }, []);

  const cardDrag = useCardDragReorder(handleReorderSlots);

  // Sync slots to localStorage (always strip audioBase64 to prevent RAM/storage bloat)
  useEffect(() => {
    try {
      const compactSlots = slots.map((s) =>
        s.audioBase64 ? { ...s, audioBase64: null } : s
      );
      localStorage.setItem("playmusic_session_slots", JSON.stringify(compactSlots));
    } catch {
      // Quota exceeded safe ignore
    }
  }, [slots]);

  // Sync eventName to localStorage
  useEffect(() => {
    try {
      localStorage.setItem("playmusic_session_event", eventName);
    } catch {
      // Ignore
    }
  }, [eventName]);

  // Sync exclusiveMode to engine and storage
  useEffect(() => {
    audioEngine.setExclusiveMode(exclusiveMode);
    try {
      localStorage.setItem("playmusic_session_exclusive", `${exclusiveMode}`);
    } catch {
      // Ignore
    }
  }, [exclusiveMode]);

  // On initial mount: sync engine and restore audio buffers
  useEffect(() => {
    async function restoreStartupAudio() {
      // Sync engine parameters
      slots.forEach((s) => {
        audioEngine.setCueIn(s.id, s.cueInSeconds);
        audioEngine.setCueOut(s.id, s.cueOutSeconds ?? 0);
        audioEngine.setVolume(s.id, s.volume);
        audioEngine.setLoop(s.id, s.isLooping);
        if (s.isMuted) {
          audioEngine.setMute(s.id, true);
        }
      });
      audioEngine.setMasterVolume(masterVolume);
      audioEngine.setExclusiveMode(exclusiveMode);

      const slotsWithAudio = slots.filter((s) => Boolean(s.fileName));
      if (slotsWithAudio.length === 0) return;

      logger.info(`Đang nạp lại âm thanh cho ${slotsWithAudio.length} slot...`);
      for (const slot of slotsWithAudio) {
        try {
          const restored = await restoreAudioForSlot(slot);
          if (restored) {
            setSlots((prev) =>
              prev.map((s) =>
                s.id === slot.id
                  ? {
                      ...s,
                      label: resolveSlotDisplayLabel(s),
                      durationSeconds: restored.durationSeconds,
                      filePath: restored.filePath ?? s.filePath,
                      audioBase64: null
                    }
                  : s
              )
            );
          }
        } catch (err) {
          logger.warn(`Failed to restore audio on startup for slot #${slot.id}`, err);
        }
      }
    }

    restoreStartupAudio();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Poll active count smoothly
  useEffect(() => {
    const interval = setInterval(() => {
      setActiveCount(audioEngine.getActivePlayingCount());
    }, 200);
    return () => clearInterval(interval);
  }, []);

  // Update master volume in engine
  const handleMasterVolumeChange = (vol: number) => {
    const clamped = Math.max(0, Math.min(1, vol));
    setMasterVolume(clamped);
    audioEngine.setMasterVolume(clamped);
  };

  // Toggle Exclusive / Polyphonic playback mode
  const handleToggleExclusiveMode = (enabled: boolean) => {
    setExclusiveMode(enabled);
    audioEngine.setExclusiveMode(enabled);
  };

  // Update slot configuration
  const handleUpdateSlot = (slotId: number, updated: Partial<DeckSlotConfig>) => {
    setSlots((prev) =>
      prev.map((s) => (s.id === slotId ? { ...s, ...updated } : s))
    );
    if (updated.cueInSeconds !== undefined) {
      audioEngine.setCueIn(slotId, updated.cueInSeconds);
    }
    if (updated.cueOutSeconds !== undefined) {
      audioEngine.setCueOut(slotId, updated.cueOutSeconds);
    }
    if (updated.volume !== undefined) {
      audioEngine.setVolume(slotId, updated.volume);
    }
    if (updated.isLooping !== undefined) {
      audioEngine.setLoop(slotId, updated.isLooping);
    }
  };

  // Add new slot manually
  const handleAddSlot = () => {
    setSlots((prev) => {
      const nextId = prev.length > 0 ? Math.max(...prev.map((s) => s.id)) + 1 : 1;
      const nextKeymap = DEFAULT_KEYMAPS[prev.length] || "";
      const newSlot: DeckSlotConfig = {
        id: nextId,
        keymap: nextKeymap,
        label: "",
        fileName: null,
        filePath: null,
        fileUrl: null,
        audioBase64: null,
        durationSeconds: 0,
        cueInSeconds: 0,
        cueOutSeconds: 0,
        volume: 1.0,
        isMuted: false,
        isLooping: false,
        color: "slate",
        isPinnedToMiniDeck: false
      };
      return [...prev, newSlot];
    });
  };

  // Unload audio from a slot while preserving slot position and hotkey
  const handleUnloadSlotAudio = (slotId: number) => {
    playlist.removeDeletedSlotFromPlaylist(slotId);
    audioEngine.stop(slotId, 0);
    audioEngine.removeChannel(slotId);

    setSlots((prev) =>
      prev.map((s) =>
        s.id === slotId
          ? {
              ...s,
              label: "",
              fileName: null,
              filePath: null,
              fileUrl: null,
              audioBase64: null,
              durationSeconds: 0,
              cueInSeconds: 0,
              cueOutSeconds: 0,
              volume: 1.0,
              isMuted: false,
              isLooping: false,
              color: "slate"
            }
          : s
      )
    );

    void deleteSlotAudio(slotId).catch((err) =>
      logger.warn(`Failed to delete cached audio for slot #${slotId}`, err)
    );
    logger.info(`Unloaded audio and reset slot #${slotId}`);
  };

  // Delete a slot
  const handleDeleteSlot = (slotId: number) => {
    if (slotsRef.current.length <= 1) {
      alert("Bàn điều khiển cần giữ lại ít nhất 1 ô bài hát.");
      return;
    }

    playlist.removeDeletedSlotFromPlaylist(slotId);
    audioEngine.stop(slotId, 0);
    audioEngine.removeChannel(slotId);
    setSlots((prev) => prev.filter((s) => s.id !== slotId));

    void deleteSlotAudio(slotId).catch((err) =>
      logger.warn(`Failed to delete cached audio for deleted slot #${slotId}`, err)
    );
  };

  // Emergency Panic Stop All (MOUSE CLICK ONLY)
  const handlePanicStop = useCallback(() => {
    playlist.disarmPlaylist();
    audioEngine.panicMuteAll(fadeDurationMs);
  }, [fadeDurationMs, playlist]);

  // Global Keyboard Event Dispatcher
  // Space and Escape keys are strictly removed for stage safety!
  // ArrowUp / ArrowDown control Master Volume.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore when user is typing in text fields
      const target = e.target as HTMLInputElement;
      const isTextInput =
        target &&
        (target.tagName === "TEXTAREA" ||
          target.isContentEditable ||
          (target.tagName === "INPUT" &&
            ["text", "search", "password", "number", "email"].includes(target.type)));

      if (isTextInput) {
        return;
      }

      // Master Volume Keyboard Control: Arrow Up/Down (5% coarse, Shift+Arrow 1% fine)
      if (e.key === "ArrowUp") {
        e.preventDefault();
        const delta = e.shiftKey ? 0.01 : 0.05;
        handleMasterVolumeChange(
          Math.min(1, Math.round((masterVolume + delta) * 100) / 100)
        );
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const delta = e.shiftKey ? 0.01 : 0.05;
        handleMasterVolumeChange(
          Math.max(0, Math.round((masterVolume - delta) * 100) / 100)
        );
        return;
      }

      // Match slot by hotkey
      const pressedKey = e.key.toUpperCase();
      const matchedSlot = slots.find(
        (s) => s.keymap.toUpperCase() === pressedKey
      );

      if (matchedSlot) {
        e.preventDefault();
        if (audioEngine.getSlotStatus(matchedSlot.id) !== "playing") {
          playlist.notifyManualSlotTrigger(matchedSlot.id);
        }
        audioEngine.togglePlayPause(matchedSlot.id, fadeDurationMs);
        logger.debug(`Key '${pressedKey}' triggered slot #${matchedSlot.id}`);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [slots, fadeDurationMs, masterVolume, playlist]);

  const createExpandedSlot = (workingSlots: DeckSlotConfig[]): DeckSlotConfig => {
    const nextId =
      workingSlots.length > 0 ? Math.max(...workingSlots.map((s) => s.id)) + 1 : 1;
    const nextKeymap = DEFAULT_KEYMAPS[workingSlots.length] || "";
    return {
      id: nextId,
      keymap: nextKeymap,
      label: "",
      fileName: null,
      filePath: null,
      fileUrl: null,
      audioBase64: null,
      durationSeconds: 0,
      cueInSeconds: 0,
      cueOutSeconds: 0,
      volume: 1.0,
      isMuted: false,
      isLooping: false,
      color: "slate",
      isPinnedToMiniDeck: false
    };
  };

  const applySlotAudioLoadResult = (
    targetSlot: DeckSlotConfig,
    fileName: string,
    filePath: string | null,
    durationSeconds: number
  ) => {
    const cleanLabel = stripAudioExtension(fileName);
    setSlots((prev) => {
      const exists = prev.some((s) => s.id === targetSlot.id);
      if (exists) {
        return prev.map((s) =>
          s.id === targetSlot.id
            ? {
                ...s,
                fileName,
                filePath,
                audioBase64: null,
                label: cleanLabel,
                cueOutSeconds: 0,
                durationSeconds
              }
            : s
        );
      }
      return [
        ...prev,
        {
          ...targetSlot,
          fileName,
          filePath,
          audioBase64: null,
          label: cleanLabel,
          cueOutSeconds: 0,
          durationSeconds
        }
      ];
    });
  };

  /**
   * Batch Loads Multiple Audio Files into Slots with AUTO-EXPANSION
   * 1. Smart Relink: Matches dropped files to existing preset slots with matching fileName/label
   * 2. Sequential Population: Loads unmatched files and dynamically expands slots if files exceed capacity
   */
  const handleBatchLoadFiles = async (startSlotIndex: number, rawFiles: File[]) => {
    const audioFiles = rawFiles.filter(
      (f) =>
        f.type.startsWith("audio/") ||
        /\.(mp3|wav|ogg|flac|m4a|aac)$/i.test(f.name)
    );

    if (audioFiles.length === 0) {
      alert("Không tìm thấy tệp âm thanh hợp lệ (.mp3, .wav, .ogg, .flac, .m4a, .aac).");
      return;
    }

    const useIndexedDb = audioEngine.getBackendMode() === "web-audio";
    logger.info(`Bắt đầu xử lý ${audioFiles.length} file âm thanh`);

    const currentSlots = slotsRef.current;
    const unmatchedFiles: File[] = [];
    const matchedSlotIds = new Set<number>();
    let relinkCount = 0;

    // Step 1: Smart Relinking only when caller drops into window/missing-relink (never overwrite explicit single-card pick!)
    const allowRelink = startSlotIndex === 0 && audioFiles.length > 1;
    for (let i = 0; i < audioFiles.length; i++) {
      const file = audioFiles[i];
      const fileNameLower = file.name.toLowerCase();
      const cleanBaseName = stripAudioExtension(file.name).toLowerCase();
      const filePath = (file as unknown as { path?: string }).path || null;

      const targetSlot = allowRelink
        ? currentSlots.find(
            (s) =>
              !matchedSlotIds.has(s.id) &&
              s.fileName &&
              (s.fileName.toLowerCase() === fileNameLower ||
                s.label.toLowerCase() === cleanBaseName)
          )
        : undefined;

      if (targetSlot) {
        matchedSlotIds.add(targetSlot.id);
        relinkCount++;
        setBatchLoadingProgress({
          current: i + 1,
          total: audioFiles.length,
          fileName: `Khớp nhạc: ${resolveSlotDisplayLabel(targetSlot)}`
        });

        try {
          const loaded = await audioEngine.loadAudioFile(targetSlot.id, file);
          if (useIndexedDb) {
            await saveSlotAudio(targetSlot.id, file);
          }
          setSlots((prev) =>
            prev.map((s) =>
              s.id === targetSlot.id
                ? {
                    ...s,
                    fileName: file.name,
                    filePath: loaded.cachedPath || filePath || s.filePath,
                    audioBase64: null,
                    label: isLegacyPlaceholderLabel(s.label)
                      ? stripAudioExtension(file.name)
                      : s.label,
                    durationSeconds: loaded.durationSeconds
                  }
                : s
            )
          );
        } catch (err) {
          logger.error(`Lỗi khi nạp file ${file.name} cho slot #${targetSlot.id}`, err);
        }
      } else {
        unmatchedFiles.push(file);
      }
    }

    // Step 2: Populate remaining files sequentially using functional updates (safe against stale closures)
    if (unmatchedFiles.length > 0) {
      const workingSlots = [...slotsRef.current];

      for (let i = 0; i < unmatchedFiles.length; i++) {
        const file = unmatchedFiles[i];
        const filePath = (file as unknown as { path?: string }).path || null;
        const targetIndex = startSlotIndex + i;

        while (targetIndex >= workingSlots.length) {
          workingSlots.push(createExpandedSlot(workingSlots));
        }

        const targetSlot = workingSlots[targetIndex];
        setBatchLoadingProgress({
          current: relinkCount + i + 1,
          total: audioFiles.length,
          fileName: file.name
        });

        try {
          audioEngine.setCueOut(targetSlot.id, 0);
          const loaded = await audioEngine.loadAudioFile(targetSlot.id, file);
          if (useIndexedDb) {
            await saveSlotAudio(targetSlot.id, file);
          }
          applySlotAudioLoadResult(
            targetSlot,
            file.name,
            loaded.cachedPath || filePath || targetSlot.filePath,
            loaded.durationSeconds
          );
        } catch (err) {
          logger.error(`Lỗi khi nạp file ${file.name} cho slot #${targetSlot.id}`, err);
        }
      }
    }

    setBatchLoadingProgress(null);

    if (relinkCount > 0) {
      logger.info(`Đã tự động khớp lại ${relinkCount} bài nhạc vào đúng preset slots.`);
    }
  };

  // Handle Native File Picker Paths directly in Rust
  const handleLoadNativePaths = async (paths: string[], explicitStartIdx?: number) => {
    try {
      const audioExtensions = [".mp3", ".wav", ".ogg", ".flac", ".m4a", ".aac"];
      const audioPaths = paths.filter((p) => {
        const lower = p.toLowerCase();
        return audioExtensions.some((ext) => lower.endsWith(ext));
      });

      if (audioPaths.length === 0) return;

      const workingSlots = [...slotsRef.current];
      const firstEmptyIdx = workingSlots.findIndex((s) => !s.fileName);
      const startIdx =
        explicitStartIdx !== undefined
          ? explicitStartIdx
          : firstEmptyIdx >= 0
          ? firstEmptyIdx
          : 0;

      setBatchLoadingProgress({
        current: 0,
        total: audioPaths.length,
        fileName: "Đang nạp file qua Rust Audio Engine..."
      });

      for (let i = 0; i < audioPaths.length; i++) {
        const filePath = audioPaths[i];
        const fileName = filePath.split(/[/\\]/).pop() || `Track_${i + 1}`;
        const targetIndex = startIdx + i;

        while (targetIndex >= workingSlots.length) {
          workingSlots.push(createExpandedSlot(workingSlots));
        }

        const targetSlot = workingSlots[targetIndex];
        setBatchLoadingProgress({
          current: i + 1,
          total: audioPaths.length,
          fileName
        });

        try {
          audioEngine.setCueOut(targetSlot.id, 0);
          const loaded = await audioEngine.loadAudioPath(
            targetSlot.id,
            filePath,
            fileName,
            targetSlot.cueInSeconds,
            0
          );
          applySlotAudioLoadResult(
            targetSlot,
            fileName,
            loaded.cachedPath || filePath,
            loaded.durationSeconds
          );
        } catch (err) {
          logger.error(`Lỗi khi nạp file ${filePath}`, err);
        }
      }

      setBatchLoadingProgress(null);
    } catch (err) {
      logger.error("Native file picker load error", err);
      setBatchLoadingProgress(null);
    }
  };

  const handleTriggerNativePickFiles = async (startSlotId?: number): Promise<boolean> => {
    if (!isTauriRuntime()) return false;
    try {
      const selectedPaths = await pickNativeAudioFiles();
      if (selectedPaths === null) return false;
      if (selectedPaths.length > 0) {
        const explicitIdx =
          startSlotId !== undefined
            ? slotsRef.current.findIndex((s) => s.id === startSlotId)
            : undefined;
        await handleLoadNativePaths(
          selectedPaths,
          explicitIdx !== undefined && explicitIdx >= 0 ? explicitIdx : undefined
        );
      }
      return true;
    } catch (err) {
      logger.warn("Native pick_audio_files unavailable, falling back to browser file input", err);
      return false;
    }
  };

  // Prevent browser/webview navigation when files are dropped onto the window
  const preventFileNavigationDrop = (e: React.DragEvent) => {
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "none";
    }
  };

  // Save Event Show:
  // - Tauri Desktop -> streams lightweight `.pmshow` ZIP bundle on disk in Rust (0 MB JS RAM, no Base64)
  // - Web Browser -> falls back to self-contained JSON preset
  const handleSavePreset = async () => {
    try {
      const cleanEventName = eventName.trim() || "PlayMusic Show";
      const safeName = cleanEventName.toLowerCase().replace(/[^a-z0-9]/gi, "_") || "show";

      if (isTauriRuntime()) {
        const cleanSlots = slots.map((slot) => ({ ...slot, audioBase64: null }));
        const presetData = {
          version: "2.2.0",
          eventName: cleanEventName,
          createdAt: new Date().toISOString(),
          slots: cleanSlots,
          masterVolume,
          fadeDurationMs,
          exclusiveMode,
          playlistSlotIds: playlist.playlistSlotIds,
          playlistLoop: playlist.playlistLoop
        };
        const validated = EventPresetSchema.parse(presetData);
        const jsonContent = JSON.stringify(validated, null, 2);

        setBatchLoadingProgress({
          current: 1,
          total: 1,
          fileName: "Đang đóng gói Show (.pmshow) trên ổ đĩa..."
        });

        try {
          const saved = await saveShowBundleNative(`${safeName}.pmshow`, jsonContent);
          setBatchLoadingProgress(null);
          if (saved) {
            const detail =
              saved.format === "pmshow"
                ? `\n• Đã đóng gói ${saved.embeddedCount} bài nhạc vào 1 file duy nhất (gửi thẳng qua Zalo/Drive).` +
                  (saved.missingCount > 0
                    ? `\n• Lưu ý: ${saved.missingCount} ô chưa có file nguồn trên đĩa.`
                    : "")
                : "\n• Đã lưu file cấu hình metadata (.json).";
            alert(`Đã lưu Show thành công tại:\n${saved.path}${detail}`);
            logger.info(`Show saved via Rust bundler: ${saved.path}`, saved);
          } else {
            logger.info("User cancelled show save dialog");
          }
          return;
        } catch (tauriErr) {
          setBatchLoadingProgress(null);
          const errorDetail =
            tauriErr instanceof Error ? tauriErr.message : String(tauriErr);
          logger.error("Rust save_show_bundle failed", tauriErr);
          alert(`Không thể đóng gói file .pmshow:\n${errorDetail}`);
          return;
        }
      }

      // Browser Fallback: package audio sequentially into a chunked Blob without hitting V8 max string limits
      const presetBlob = await buildStreamingPresetBlob({
        preset: {
          version: "2.2.1",
          eventName: cleanEventName,
          createdAt: new Date().toISOString(),
          slots,
          masterVolume,
          fadeDurationMs,
          exclusiveMode,
          playlistSlotIds: playlist.playlistSlotIds,
          playlistLoop: playlist.playlistLoop
        },
        loadSlotAudioBase64: async (slotId) => {
          const cached = await getSlotAudio(slotId);
          if (cached?.blob) {
            return await blobToBase64(cached.blob);
          }
          return null;
        },
        onSlotProgress: (current, total, fileName) => {
          setBatchLoadingProgress({
            current,
            total,
            fileName: `Đóng gói preset (${current}/${total}): ${fileName}`
          });
        }
      });

      setBatchLoadingProgress(null);

      const filename = `${safeName}_preset.json`;

      if ("showSaveFilePicker" in window) {
        try {
          const handle = await (window as unknown as {
            showSaveFilePicker: (options: unknown) => Promise<{
              createWritable: () => Promise<{
                write: (data: string | Blob) => Promise<void>;
                close: () => Promise<void>;
              }>;
            }>;
          }).showSaveFilePicker({
            suggestedName: filename,
            types: [
              {
                description: "PlayMusic Event Preset (*.json)",
                accept: { "application/json": [".json"] }
              }
            ]
          });
          const writable = await handle.createWritable();
          await writable.write(presetBlob);
          await writable.close();
          logger.info(`Preset saved via showSaveFilePicker: ${filename}`);
          return;
        } catch (pickerErr: unknown) {
          if ((pickerErr as { name?: string })?.name === "AbortError") {
            return;
          }
          logger.warn("showSaveFilePicker failed, falling back to blob anchor", pickerErr);
        }
      }

      const url = URL.createObjectURL(presetBlob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      logger.info(`Preset saved: ${filename}`);
    } catch (err) {
      setBatchLoadingProgress(null);
      const errorDetail = err instanceof Error ? err.message : String(err);
      logger.error("Preset saving error", err);
      alert(`Không thể lưu cấu hình preset:\n${errorDetail}`);
    }
  };

  // Relink missing audio files from a user-selected folder
  const handleRelinkFromFolder = async (currentSlots: DeckSlotConfig[]) => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const chosenFolder = await invoke<string | null>("pick_audio_folder");
      if (!chosenFolder) return;

      const files = await invoke<[string, string][]>("scan_folder_audio_files", {
        folderPath: chosenFolder
      });

      if (!files || files.length === 0) {
        alert("Không tìm thấy file âm thanh nào (.mp3, .wav, .flac, .ogg, .m4a, .aac) trong thư mục đã chọn.");
        return;
      }

      const fileMap = new Map<string, string>();
      for (const [name, path] of files) {
        fileMap.set(name.toLowerCase().trim(), path);
      }

      setBatchLoadingProgress({
        current: 0,
        total: currentSlots.length,
        fileName: "Đang kết nối lại các bài nhạc..."
      });

      let matchedCount = 0;
      const updatedSlots = [...currentSlots];

      for (let i = 0; i < currentSlots.length; i++) {
        const slot = currentSlots[i];
        if (!slot.fileName) continue;

        const targetPath = fileMap.get(slot.fileName.toLowerCase().trim());
        if (targetPath) {
          setBatchLoadingProgress({
            current: matchedCount + 1,
            total: currentSlots.length,
            fileName: `Nạp: ${slot.fileName}`
          });

          try {
            const loaded = await audioEngine.loadAudioPath(
              slot.id,
              targetPath,
              slot.fileName,
              slot.cueInSeconds,
              slot.cueOutSeconds ?? 0
            );

            const idx = updatedSlots.findIndex((s) => s.id === slot.id);
            if (idx !== -1) {
              updatedSlots[idx] = {
                ...updatedSlots[idx],
                label: resolveSlotDisplayLabel(updatedSlots[idx]),
                filePath: loaded.cachedPath || targetPath,
                audioBase64: null,
                durationSeconds: loaded.durationSeconds
              };
            }
            matchedCount++;
          } catch (loadErr) {
            logger.warn(`Failed to load relinked audio file ${targetPath}`, loadErr);
          }
        }
      }

      setSlots(updatedSlots);
      setBatchLoadingProgress(null);
      await new Promise((r) => setTimeout(r, 100));

      alert(
        `Đã kết nối thành công ${matchedCount} bài nhạc từ thư mục!\n` +
        `Tất cả bài hát đã sẵn sàng phát trên sân khấu.`
      );
    } catch (err) {
      logger.error("Folder relinking error", err);
      setBatchLoadingProgress(null);
    }
  };

  // Apply parsed preset data to state and restore audio
  const applyPresetData = async (rawJson: unknown, presetParentDir?: string) => {
    try {
      const parsed = EventPresetSchema.parse(rawJson);
      const isRustNative = audioEngine.getBackendMode() === "rust-native";
      const rawSanitizedSlots = isRustNative
        ? parsed.slots.map((s) => ({ ...s, audioBase64: null }))
        : parsed.slots;
      const sanitizedSlots = normalizeLoadedSlots(rawSanitizedSlots, rawSanitizedSlots.length);

      audioEngine.resetAllChannels();
      setEventName(parsed.eventName);
      setMasterVolume(parsed.masterVolume);
      audioEngine.setMasterVolume(parsed.masterVolume);
      setFadeDurationMs(parsed.fadeDurationMs);
      setExclusiveMode(parsed.exclusiveMode);
      audioEngine.setExclusiveMode(parsed.exclusiveMode);
      setSlots(sanitizedSlots);
      playlist.applyPresetPlaylist(parsed.playlistSlotIds ?? [], parsed.playlistLoop ?? true);

      // Update audio engine settings per slot
      sanitizedSlots.forEach((s) => {
        audioEngine.setVolume(s.id, s.volume);
        audioEngine.setLoop(s.id, s.isLooping);
        audioEngine.setCueIn(s.id, s.cueInSeconds);
        audioEngine.setCueOut(s.id, s.cueOutSeconds ?? 0);
        audioEngine.setMute(s.id, s.isMuted);
      });

      logger.info(`Preset loaded: ${parsed.eventName}`);

      const slotsWithAudio = sanitizedSlots.filter((s) => Boolean(s.fileName));
      let restoredCount = 0;

      if (slotsWithAudio.length > 0) {
        setBatchLoadingProgress({
          current: 0,
          total: slotsWithAudio.length,
          fileName: "Đang khôi phục các bài nhạc..."
        });

        for (let i = 0; i < slotsWithAudio.length; i++) {
          const slot = slotsWithAudio[i];
          setBatchLoadingProgress({
            current: i + 1,
            total: slotsWithAudio.length,
            fileName: `Nạp: ${slot.fileName || slot.label}`
          });

          // Desktop Rust mode: files from `.pmshow` or legacy `.json` are already on disk cache
          if (isRustNative) {
            try {
              const restored = await restoreAudioForSlot(slot, presetParentDir);
              if (restored) {
                restoredCount++;
                setSlots((prev) =>
                  prev.map((s) =>
                    s.id === slot.id
                      ? {
                          ...s,
                          durationSeconds: restored.durationSeconds,
                          filePath: restored.filePath ?? s.filePath,
                          audioBase64: null
                        }
                      : s
                  )
                );
                continue;
              }
            } catch (restoreErr) {
              logger.warn(`Could not restore audio for slot #${slot.id}`, restoreErr);
            }
            continue;
          }

          // Browser fallback: Priority 1 — embedded audioBase64
          if (slot.audioBase64) {
            try {
              const arrayBuf = await base64ToArrayBuffer(slot.audioBase64);
              const loaded = await audioEngine.loadAudioBuffer(
                slot.id,
                arrayBuf,
                slot.fileName || `slot_${slot.id}`
              );
              const blob = new Blob([arrayBuf]);
              await saveSlotAudio(slot.id, blob, slot.fileName || `slot_${slot.id}`);
              restoredCount++;
              setSlots((prev) =>
                prev.map((s) =>
                  s.id === slot.id
                    ? { ...s, durationSeconds: loaded.durationSeconds, audioBase64: null }
                    : s
                )
              );
              continue;
            } catch (err) {
              logger.warn(`Failed to decode embedded audioBase64 for slot #${slot.id}`, err);
            }
          }

          // Browser fallback: Priority 2 — IndexedDB by fileName
          if (slot.fileName) {
            try {
              const cached = await findAudioByFileName(slot.fileName);
              if (cached && cached.blob) {
                const arrayBuf = await cached.blob.arrayBuffer();
                const loaded = await audioEngine.loadAudioBuffer(
                  slot.id,
                  arrayBuf,
                  slot.fileName
                );
                await saveSlotAudio(slot.id, cached.blob, slot.fileName);
                restoredCount++;
                setSlots((prev) =>
                  prev.map((s) =>
                    s.id === slot.id
                      ? { ...s, durationSeconds: loaded.durationSeconds, audioBase64: null }
                      : s
                  )
                );
                continue;
              }
            } catch (err) {
              logger.debug(`findAudioByFileName failed for slot #${slot.id}`, err);
            }
          }
        }

        setBatchLoadingProgress(null);
      }

      await new Promise((r) => setTimeout(r, 100));

      const totalExpected = slotsWithAudio.length;
      if (totalExpected === 0) {
        alert(`Đã nạp Show "${parsed.eventName}" thành công!`);
      } else if (restoredCount === totalExpected) {
        alert(
          `Đã nạp Show "${parsed.eventName}" thành công!\nTất cả ${restoredCount}/${totalExpected} bài nhạc đã sẵn sàng phát.`
        );
      } else {
        const missingCount = totalExpected - restoredCount;

        if (isTauriRuntime()) {
          const wantPickFolder = confirm(
            `Đã nạp cấu hình Show "${parsed.eventName}"!\n` +
            `• Đã khôi phục: ${restoredCount}/${totalExpected} bài\n` +
            `• Chưa có file âm thanh: ${missingCount} bài\n\n` +
            `Bạn có muốn chọn thư mục chứa các file nhạc để PlayMusic tự động kết nối lại toàn bộ không?`
          );
          if (wantPickFolder) {
            await handleRelinkFromFolder(sanitizedSlots);
          }
        } else {
          const wantPickFiles = confirm(
            `Đã nạp cấu hình preset "${parsed.eventName}"!\n` +
            `• Đã khôi phục: ${restoredCount}/${totalExpected} bài\n` +
            `• Chưa có file âm thanh: ${missingCount} bài\n\n` +
            `Bạn có muốn chọn các file nhạc (.mp3, .wav) từ máy tính để PlayMusic tự động gắn vào đúng các ô không?`
          );
          if (wantPickFiles) {
            relinkAudioInputRef.current?.click();
          }
        }
      }
    } catch (err) {
      logger.error("Failed to parse preset file", err);
      setBatchLoadingProgress(null);
      await new Promise((r) => setTimeout(r, 100));
      alert("File Show không đúng định dạng. Vui lòng kiểm tra lại file .pmshow hoặc .json.");
    }
  };

  // Trigger Open Show: Native OS file picker (.pmshow & legacy .json) in Tauri with browser fallback
  const handleTriggerLoadPreset = async (): Promise<boolean> => {
    if (isTauriRuntime()) {
      try {
        const res = await pickShowBundleNative();
        if (res) {
          const [jsonContent, parentDir] = res;
          const raw: unknown = JSON.parse(jsonContent);
          await applyPresetData(raw, parentDir);
          return true;
        }
        return true; // User cancelled file dialog
      } catch (err) {
        logger.error("Tauri pick_show_bundle failed", err);
        alert("Không thể mở file Show (.pmshow / .json). Vui lòng kiểm tra lại file!");
        return true;
      }
    }
    return false;
  };

  // Browser Fallback: Load Event Preset via <input type="file">
  const handleLoadPreset = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async (event) => {
      try {
        const rawJson = JSON.parse(event.target?.result as string);
        await applyPresetData(rawJson);
      } catch (err) {
        logger.error("Failed to parse preset file", err);
        alert("File preset không đúng định dạng. Vui lòng kiểm tra lại cấu trúc file JSON.");
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  };

  /**
   * Reset All for a New Show
   * Clears all channels, caches, and restores 20 clean default slots
   */
  const handleConfirmResetAll = async () => {
    try {
      // 1. Immediately silence any active audio
      audioEngine.panicMuteAll(0);
      audioEngine.resetAllChannels();
      audioEngine.setDuckRatio(1.0, 0);

      // 2. Clear localStorage & legacy IndexedDB session cache
      localStorage.removeItem("playmusic_session_slots");
      localStorage.removeItem("playmusic_session_event");
      await clearAllSlotAudio();

      // 4. Reset slots to fresh default 10 slots
      const freshSlots = generateDefaultSlots(DEFAULT_SLOT_COUNT);
      setSlots(freshSlots);
      playlist.resetPlaylistAll();
      setEventName("Show mới");
      setSessionKey((prev) => prev + 1);
      setActiveCount(0);
      setShowResetModal(false);
      logger.info("Workspace reset for a new show successfully");
    } catch (err) {
      logger.error("Failed to reset show", err);
    }
  };

  const playlistOrderMap = new Map<number, number>(
    playlist.playlistSlotIds.map((id, idx) => [id, idx + 1])
  );
  const slotByIdMap = new Map(slots.map((s) => [s.id, s]));
  const playlistItems = playlist.playlistSlotIds
    .map((id) => slotByIdMap.get(id))
    .filter((s): s is DeckSlotConfig => Boolean(s))
    .map((s) => ({
      id: s.id,
      label: resolveSlotDisplayLabel(s) || `Phím ${s.keymap || s.id}`,
      keymap: s.keymap,
      hasAudio: Boolean(s.fileName)
    }));
  const hasAnyLoadedAudio = slots.some((s) => Boolean(s.fileName));
  const draggingSlot =
    cardDrag.dragState.draggingSlotId !== null
      ? slotByIdMap.get(cardDrag.dragState.draggingSlotId) ?? null
      : null;

  return (
    <div
      onDragOver={preventFileNavigationDrop}
      onDrop={preventFileNavigationDrop}
      className="relative flex flex-col h-screen w-screen bg-slate-950 text-slate-100 overflow-hidden font-sans select-none"
    >
      {/* Floating Card Drag Ghost Pill */}
      {draggingSlot && (
        <div
          className="pointer-events-none fixed z-50 flex items-center gap-2 px-3 py-1.5 rounded-lg bg-slate-900/95 border border-cyan-400/70 shadow-2xl text-xs font-semibold text-slate-100 backdrop-blur-sm max-w-[240px]"
          style={{
            left: cardDrag.dragState.pointerX + 14,
            top: cardDrag.dragState.pointerY + 14
          }}
        >
          <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 font-mono font-bold text-cyan-300 flex-shrink-0">
            {draggingSlot.keymap}
          </span>
          <span className="truncate">
            {resolveSlotDisplayLabel(draggingSlot) || "Trống"}
          </span>
        </div>
      )}
      {/* Batch Loading Progress Toast */}
      {batchLoadingProgress && (
        <div className="fixed bottom-12 left-6 z-50 flex items-center gap-3 px-4 py-3 bg-slate-900 border border-blue-500/80 rounded-xl shadow-2xl animate-in slide-in-from-bottom-5">
          <div className="w-5 h-5 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
          <div>
            <div className="text-xs font-bold text-white flex items-center gap-2">
              <Music className="w-3.5 h-3.5 text-blue-400" />
              <span>
                Đang xử lý âm thanh ({batchLoadingProgress.current}/{batchLoadingProgress.total})
              </span>
            </div>
            <div className="text-[11px] text-slate-400 truncate max-w-[240px]">
              {batchLoadingProgress.fileName}
            </div>
          </div>
        </div>
      )}

      {/* Top Header Row (Logo + Title + Event Name) */}
      {isBrowserAudioBlocked && (
        <div
          role="alert"
          onClick={() => void audioEngine.unlockAudio()}
          className="flex items-center justify-between gap-3 px-5 py-2 bg-amber-500/20 border-b border-amber-500/60 text-amber-200 text-xs font-bold cursor-pointer flex-shrink-0"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0" />
            <span>
              Trình duyệt đang tạm khóa loa ở tab nền — Bấm 1 lần vào đây để mở khóa âm thanh và tự phát tiếp bài vừa chọn!
            </span>
          </span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void audioEngine.unlockAudio();
            }}
            className="px-3 py-1 rounded-lg bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-[11px] flex-shrink-0 cursor-pointer"
          >
            Mở khóa loa
          </button>
        </div>
      )}
      <header className="app-header flex items-center justify-between px-5 py-2.5 bg-slate-950 border-b border-slate-800/80 select-none flex-shrink-0">
        <div className="flex items-center gap-3">
          <img
            src="/logo.svg"
            alt="PlayMusic Studio Logo"
            className="w-8 h-8 rounded-lg shadow-lg shadow-blue-500/20 hover:scale-105 transition-transform"
          />
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-sm font-black tracking-wider uppercase bg-gradient-to-r from-white via-slate-200 to-slate-400 bg-clip-text text-transparent">
                PlayMusic Pro
              </h1>
            </div>
            <p className="text-[10px] text-slate-500 font-mono tracking-tight">
              RUST STREAMING AUDIO &amp; EVENTLINK WORKSTATION
            </p>
          </div>
        </div>

        {/* Event Name Input */}
        <div className="flex items-center gap-2 bg-slate-900/90 px-3 py-1.5 rounded-xl border border-slate-800">
          <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">
            Show:
          </span>
          <input
            type="text"
            value={eventName}
            onChange={(e) => setEventName(e.target.value)}
            placeholder="Tên sự kiện / Kịch bản show..."
            className="text-xs font-semibold bg-transparent text-slate-100 focus:outline-none w-56 sm:w-72"
          />
        </div>
      </header>

      {/* Main Workspace: Left Responsive Launchpad Grid + Right Master Mixer Column */}
      <div className="flex flex-1 overflow-hidden min-h-0 min-w-0">
        {/* Left/Center Launchpad Grid: Option A Container Query auto-responsive (1 to 5 cols) */}
        <main className="launchpad-container flex-1 p-2.5 sm:p-3 overflow-y-auto min-h-0 min-w-0">
          <div
            onClickCapture={cardDrag.handleClickCapture}
            className="launchpad-grid max-w-[1920px] mx-auto"
          >
            {slots.map((slot) => (
              <DeckCard
                key={`${sessionKey}-${slot.id}`}
                config={slot}
                fadeDurationMs={fadeDurationMs}
                playlistOrder={playlistOrderMap.get(slot.id) ?? null}
                isPlaylistCurrent={
                  playlist.isPlaylistActive && playlist.activePlaylistSlotId === slot.id
                }
                isDragging={cardDrag.dragState.draggingSlotId === slot.id}
                isDragOver={cardDrag.dragState.dragOverSlotId === slot.id}
                onCardPointerDown={cardDrag.handleCardPointerDown}
                onTogglePlaylist={() => playlist.toggleSlotInPlaylist(slot.id)}
                onTriggerPlay={playlist.notifyManualSlotTrigger}
                onTriggerStop={playlist.notifyManualSlotStop}
                onUpdateConfig={(updated) => handleUpdateSlot(slot.id, updated)}
                onLoadFiles={(startId, files) => {
                  const idx = slots.findIndex((s) => s.id === startId);
                  handleBatchLoadFiles(idx >= 0 ? idx : 0, files);
                }}
                onTriggerNativePickFiles={(startId) => handleTriggerNativePickFiles(startId)}
                onUnloadAudio={handleUnloadSlotAudio}
                onDeleteSlot={handleDeleteSlot}
              />
            ))}
          </div>
        </main>

        {/* Right Master Mixer Console Strip */}
        <MasterConsole
          masterVolume={masterVolume}
          onMasterVolumeChange={handleMasterVolumeChange}
          fadeDurationMs={fadeDurationMs}
          onFadeDurationChange={setFadeDurationMs}
          activeCount={activeCount}
          totalSlots={slots.length}
          exclusiveMode={exclusiveMode}
          onToggleExclusiveMode={handleToggleExclusiveMode}
          onPanicStop={handlePanicStop}
          onSavePreset={handleSavePreset}
          onLoadPreset={handleLoadPreset}
          onTriggerLoadPreset={handleTriggerLoadPreset}
          onTriggerBatchPickAudio={() => handleTriggerNativePickFiles()}
          onBatchAudioFiles={(files) => {
            const firstEmptyIdx = slots.findIndex((s) => !s.fileName);
            handleBatchLoadFiles(firstEmptyIdx >= 0 ? firstEmptyIdx : 0, files);
          }}
          onAddSlot={handleAddSlot}
          onSortByKeymap={handleSortByKeymap}
          onResetAll={() => setShowResetModal(true)}
          playlistProps={{
            items: playlistItems,
            hasAnyLoadedAudio,
            isPlaylistActive: playlist.isPlaylistActive,
            isCurrentPlaying: playlist.isCurrentPlaying,
            activePlaylistSlotId: playlist.activePlaylistSlotId,
            playlistLoop: playlist.playlistLoop,
            onTogglePlayPause: playlist.togglePlaylistPlayPause,
            onPrev: playlist.playPrev,
            onNext: playlist.playNext,
            onStopPlaylist: playlist.stopPlaylist,
            onToggleLoop: () => playlist.setPlaylistLoop(!playlist.playlistLoop),
            onSelectSlot: playlist.selectAndPlaySlot,
            onMoveSlot: playlist.moveSlotInPlaylist,
            onRemoveSlot: playlist.toggleSlotInPlaylist,
            onSyncByKeymapOrder: playlist.syncPlaylistByKeymapOrder,
            onAddAllLoadedSlots: playlist.addAllLoadedSlots,
            onClearPlaylist: playlist.clearPlaylist
          }}
        />
      </div>

      {/* Footer Signature */}
      <footer className="app-footer px-5 py-2 bg-slate-950 border-t border-slate-900/80 flex items-center justify-center text-[11px] text-slate-500 font-mono select-none flex-shrink-0">
        <span>Developed by <span className="text-slate-300 font-semibold">Khangdev</span></span>
      </footer>

      {/* Reset / New Show Confirmation Modal */}
      {showResetModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 animate-in fade-in duration-150">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-start gap-3.5">
              <div className="p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-400 flex-shrink-0">
                <AlertTriangle className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-base font-bold text-white">
                  Tạo Show mới?
                </h3>
                <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                  Thao tác này sẽ dừng toàn bộ âm thanh, dọn sạch dữ liệu bài hát và khôi phục về <span className="text-slate-200 font-semibold">{DEFAULT_SLOT_COUNT} ô trống mặc định</span> để bạn setup kịch bản cho show tiếp theo.
                </p>
              </div>
            </div>

            <div className="p-3 bg-slate-950/80 rounded-xl border border-slate-800/80 text-[11px] text-slate-400 leading-normal">
              💡 <span className="font-semibold text-slate-300">Gợi ý:</span> Nếu bạn muốn tái sử dụng danh sách bài hát hiện tại, hãy bấm <span className="text-emerald-400 font-semibold">Lưu Preset</span> ở cột bên phải trước khi Reset!
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setShowResetModal(false)}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 transition-colors cursor-pointer"
              >
                Hủy bỏ
              </button>
              <button
                type="button"
                onClick={handleConfirmResetAll}
                className="flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold text-white bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 shadow-lg shadow-cyan-900/40 transition-all cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Xác nhận tạo Show mới</span>
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Hidden Multi-Audio Relink File Input */}
      <input
        ref={relinkAudioInputRef}
        type="file"
        multiple
        accept="audio/*,.mp3,.wav,.ogg,.flac,.m4a,.aac"
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            handleBatchLoadFiles(0, Array.from(e.target.files));
            e.target.value = "";
          }
        }}
      />
    </div>
  );
};
