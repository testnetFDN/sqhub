#!/usr/bin/env bash
# Build dist/sqhub_<version>_amd64.deb
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VER="$(node -p "require('$ROOT/package.json').version")"
OUT="$ROOT/dist"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$STAGE/DEBIAN" "$STAGE/opt/sqhub" "$STAGE/usr/bin" \
  "$STAGE/usr/share/applications" "$STAGE/usr/share/icons/hicolor/scalable/apps"

cp -a "$ROOT/bin" "$ROOT/src" "$ROOT/assets" "$ROOT/desktop" "$ROOT/package.json" "$ROOT/README.md" "$STAGE/opt/sqhub/"

cat > "$STAGE/usr/bin/sqhub" <<'EOF'
#!/bin/sh
exec node /opt/sqhub/bin/sqhub.mjs "$@"
EOF
chmod 0755 "$STAGE/usr/bin/sqhub"

cat > "$STAGE/usr/bin/sqhub-desktop" <<'EOF'
#!/bin/sh
exec python3 /opt/sqhub/desktop/sqhub_desktop.py "$@"
EOF
chmod 0755 "$STAGE/usr/bin/sqhub-desktop"

cat > "$STAGE/usr/share/applications/sqhub.desktop" <<'EOF'
[Desktop Entry]
Name=SubQ Hub
Comment=Local SubQ model gateway: harnesses and providers
Exec=/usr/bin/sqhub-desktop
TryExec=/usr/bin/sqhub-desktop
Icon=sqhub
Terminal=false
Type=Application
Categories=Development;Utility;
StartupNotify=true
StartupWMClass=sqhub
EOF

install -m 0644 "$ROOT/assets/app-icon.svg" "$STAGE/usr/share/icons/hicolor/scalable/apps/sqhub.svg"

# PNGs at the usual sizes: some menus only look for bitmap icons
python3 - "$ROOT/assets/app-icon.svg" "$STAGE/usr/share/icons/hicolor" <<'PY'
import os, sys, gi
gi.require_version("GdkPixbuf", "2.0")
from gi.repository import GdkPixbuf
src, base = sys.argv[1], sys.argv[2]
for size in (16, 24, 32, 48, 64, 72, 96, 128, 256, 512):
    d = os.path.join(base, f"{size}x{size}", "apps")
    os.makedirs(d, exist_ok=True)
    GdkPixbuf.Pixbuf.new_from_file_at_size(src, size, size).savev(
        os.path.join(d, "sqhub.png"), "png", [], []
    )
PY

INSTALLED=$(du -sk "$STAGE/opt" | cut -f1)
cat > "$STAGE/DEBIAN/control" <<EOF
Package: sqhub
Version: $VER
Section: utils
Priority: optional
Architecture: amd64
Depends: nodejs (>= 18), python3, python3-gi, gir1.2-gtk-3.0, gir1.2-webkit2-4.1
Installed-Size: $INSTALLED
Maintainer: incsxl <incsxl@localhost>
Description: SubQ Hub - local SubQ model gateway for every harness
 Runs a local OpenAI-compatible gateway with the SubQ models always in the
 list (locked), wires harnesses to it, and gives every model an automatic
 icon. The desktop window shows two menus: Harnesses and Providers.
EOF

mkdir -p "$OUT"
dpkg-deb --build --root-owner-group "$STAGE" "$OUT/sqhub_${VER}_amd64.deb" >/dev/null
echo "built $OUT/sqhub_${VER}_amd64.deb"
