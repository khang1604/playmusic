import { isTauriRuntime } from "../features/audio/types";

export interface BundleSaveResult {
  path: string;
  format: "pmshow" | "json";
  embeddedCount: number;
  missingCount: number;
}

export async function pickNativeAudioFiles(): Promise<string[] | null> {
  if (!isTauriRuntime()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string[]>("pick_audio_files");
}

export async function saveShowBundleNative(
  defaultFilename: string,
  presetJson: string
): Promise<BundleSaveResult | null> {
  if (!isTauriRuntime()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<BundleSaveResult | null>("save_show_bundle", {
    defaultFilename,
    presetJson
  });
}

export async function pickShowBundleNative(): Promise<[string, string] | null> {
  if (!isTauriRuntime()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<[string, string] | null>("pick_show_bundle");
}
