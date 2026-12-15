#!/usr/bin/env bash
# Install SubQ Hub for the current user only - no root, no .deb.
#   ./scripts/install-user.sh             install (or refresh)
#   ./scripts/install-user.sh --uninstall remove everything it installed
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="$HOME/.local/bin"
APPS="$HOME/.local/share/applications"
ICONS="$HOME/.local/share/icons/hicolor"
PIXMAPS="$HOME/.local/share/pixmaps"
ENTRY="$APPS/sqhub.desktop"
SIZES="16 24 32 48 64 72 96 128 256 512"

if [ "${1:-}" = "--uninstall" ]; then
  rm -f "$BIN/sqhub-desktop" "$ENTRY" "$PIXMAPS/sqhub.svg" "$ICONS/scalable/apps/sqhub.svg"
  for s in $SIZES; do rm -f "$ICONS/${s}x${s}/apps/sqhub.png"; done
  # the CLI is a symlink into this project: keep it unless it points here
  if [ -L "$BIN/sqhub" ] && [ "$(readlink "$BIN/sqhub")" = "$ROOT/bin/sqhub.mjs" ]; then rm -f "$BIN/sqhub"; fi
  gtk-update-icon-cache -f "$ICONS" >/dev/null 2>&1 || true
  update-desktop-database "$APPS" >/dev/null 2>&1 || true
  echo "SubQ Hub removed for $USER"
  exit 0
fi

mkdir -p "$BIN" "$APPS" "$PIXMAPS" "$ICONS/scalable/apps"

# the CLI: a symlink, so edits in the project are live
ln -sf "$ROOT/bin/sqhub.mjs" "$BIN/sqhub"

# the desktop window
cat > "$BIN/sqhub-desktop" <<EOF
#!/bin/sh
exec python3 "$ROOT/desktop/sqhub_desktop.py" "\$@"
EOF
chmod 0755 "$BIN/sqhub-desktop"

# icons: scalable SVG plus PNGs at every size a menu may ask for
cp "$ROOT/assets/app-icon.svg" "$ICONS/scalable/apps/sqhub.svg"
cp "$ROOT/assets/app-icon.svg" "$PIXMAPS/sqhub.svg"
python3 - "$ROOT/assets/app-icon.svg" "$ICONS" "$SIZES" <<'PY'
import os, sys, gi
gi.require_version("GdkPixbuf", "2.0")
from gi.repository import GdkPixbuf
src, base = sys.argv[1], sys.argv[2]
for size in (int(s) for s in sys.argv[3].split()):
    d = os.path.join(base, f"{size}x{size}", "apps")
    os.makedirs(d, exist_ok=True)
    GdkPixbuf.Pixbuf.new_from_file_at_size(src, size, size).savev(
        os.path.join(d, "sqhub.png"), "png", [], []
    )
PY

cat > "$ENTRY" <<EOF
[Desktop Entry]
Name=SubQ Hub
Comment=Local SubQ model gateway: harnesses and providers
Exec=$BIN/sqhub-desktop
TryExec=$BIN/sqhub-desktop
Icon=sqhub
Terminal=false
Type=Application
Categories=Development;Utility;
StartupNotify=true
StartupWMClass=sqhub
EOF
chmod 0644 "$ENTRY"

gtk-update-icon-cache -f "$ICONS" >/dev/null 2>&1 || true
update-desktop-database "$APPS" >/dev/null 2>&1 || true
echo "SubQ Hub installed for $USER"
echo "  app:    $ENTRY"
echo "  window: $BIN/sqhub-desktop"
echo "  cli:    $BIN/sqhub"
