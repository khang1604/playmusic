#!/usr/bin/env bash
# ==============================================================================
# PlayMusic Studio - Ubuntu 24.04 / 26.04 LTS System Setup & Dependency Script
# ==============================================================================
set -euo pipefail

echo "============================================================"
echo " PlayMusic Studio - Ubuntu Environment Setup"
echo "============================================================"

# Check for root / sudo
if [ "$EUID" -ne 0 ]; then
  echo "[!] Please run with sudo: sudo bash scripts/setup-ubuntu.sh"
  exit 1
fi

REAL_USER="${SUDO_USER:-$USER}"
USER_HOME=$(getent passwd "$REAL_USER" | cut -d: -f6)

echo "[*] Updating Ubuntu package lists..."
apt-get update -y

echo "[*] Detecting Ubuntu audio & library package versions..."
# Ubuntu 24.04/26.04 64-bit time_t transition compatibility (libasound2t64 vs libasound2)
if apt-cache show libasound2t64 &>/dev/null; then
  ASOUND_PKG="libasound2t64"
else
  ASOUND_PKG="libasound2"
fi

if apt-cache show libfuse2t64 &>/dev/null; then
  FUSE2_PKG="libfuse2t64"
elif apt-cache show libfuse2 &>/dev/null; then
  FUSE2_PKG="libfuse2"
else
  FUSE2_PKG=""
fi

echo "[*] Installing required audio, graphical & system libraries..."
apt-get install -y \
  build-essential \
  curl \
  wget \
  file \
  nodejs \
  npm \
  libssl-dev \
  libasound2-dev \
  "$ASOUND_PKG" \
  pipewire-audio \
  pipewire-pulse \
  libwebkit2gtk-4.1-dev \
  libwebkit2gtk-4.1-0 \
  libjavascriptcoregtk-4.1-dev \
  libjavascriptcoregtk-4.1-0 \
  libgtk-3-dev \
  libayatana-appindicator3-dev \
  librsvg2-dev \
  fuse3 \
  $FUSE2_PKG

echo "[*] Ensuring user '${REAL_USER}' is in the 'audio' group..."
usermod -aG audio "$REAL_USER" || true

# Register Desktop Entry & Application Icons if they exist (isolated as playmusic-pro so v2.0 stays untouched)
LOGO_SRC="$(dirname "$0")/../frontend/public/logo.svg"
if [ -f "$LOGO_SRC" ]; then
  echo "[*] Installing PlayMusic Pro system application icons..."
  cp "$LOGO_SRC" /usr/share/pixmaps/playmusic-pro.svg || true
  mkdir -p /usr/share/icons/hicolor/scalable/apps
  cp "$LOGO_SRC" /usr/share/icons/hicolor/scalable/apps/playmusic-pro.svg || true
  gtk-update-icon-cache -f -t /usr/share/icons/hicolor 2>/dev/null || true
fi

DESKTOP_SRC="$(dirname "$0")/playmusic.desktop"
if [ -f "$DESKTOP_SRC" ]; then
  echo "[*] Installing PlayMusic Pro desktop shortcut..."
  cp "$DESKTOP_SRC" /usr/share/applications/playmusic-pro.desktop
  chmod +x /usr/share/applications/playmusic-pro.desktop
  update-desktop-database || true

  # Copy to user Desktop if exists
  if [ -d "${USER_HOME}/Desktop" ]; then
    cp "$DESKTOP_SRC" "${USER_HOME}/Desktop/playmusic-pro.desktop"
    chown "${REAL_USER}:${REAL_USER}" "${USER_HOME}/Desktop/playmusic-pro.desktop"
    chmod +x "${USER_HOME}/Desktop/playmusic-pro.desktop"
    # Allow launching on GNOME
    sudo -u "$REAL_USER" gio set "${USER_HOME}/Desktop/playmusic-pro.desktop" metadata::trusted true 2>/dev/null || true
  fi
fi

echo "============================================================"
echo " [SUCCESS] Ubuntu setup completed successfully!"
echo " You can now install PlayMusic Pro via: sudo apt install ./PlayMusic*pro*.deb"
echo " Or run the AppImage: chmod +x PlayMusic*.AppImage && ./PlayMusic*.AppImage"
echo "============================================================"
