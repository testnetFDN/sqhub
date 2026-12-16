#!/usr/bin/env python3
"""SubQ Hub - a small GTK window around the local dashboard."""
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
gi.require_version("WebKit2", "4.1")
from gi.repository import Gdk, GLib, Gtk, WebKit2  # noqa: E402

def gateway_url():
    base = os.environ.get("XDG_CONFIG_HOME") or os.path.join(os.path.expanduser("~"), ".config")
    try:
        with open(os.path.join(base, "sqhub", "config.json"), encoding="utf-8") as f:
            g = (json.load(f) or {}).get("gateway") or {}
        return "http://%s:%d" % (g.get("host") or "127.0.0.1", int(g.get("port") or 18080))
    except Exception:
        return "http://127.0.0.1:18080"


URL = gateway_url() + "/"


def app_icon():
    installed = "/usr/share/icons/hicolor/scalable/apps/sqhub.svg"
    if os.path.exists(installed):
        return installed
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    local = os.path.join(here, "assets", "app-icon.svg")
    return local if os.path.exists(local) else ""


def gateway_up():
    try:
        with urllib.request.urlopen(URL + "health", timeout=1.5) as r:
            return r.status == 200
    except Exception:
        return False


def sqhub_command():
    exe = shutil.which("sqhub")
    if exe:
        return [exe, "serve"]
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return ["node", os.path.join(here, "bin", "sqhub.mjs"), "serve"]


def ensure_gateway():
    if gateway_up():
        return
    subprocess.Popen(
        sqhub_command(),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        stdin=subprocess.DEVNULL,
        start_new_session=True,
    )
    for _ in range(40):
        if gateway_up():
            return
        time.sleep(0.5)


class Window(Gtk.Window):
    def __init__(self):
        super().__init__(title="SubQ Hub")
        self.set_default_size(1000, 780)
        icon = app_icon()
        if icon:
            try:
                self.set_icon_from_file(icon)
            except Exception:
                pass
        view = WebKit2.WebView()
        settings = view.get_settings()
        settings.set_enable_developer_extras(True)
        view.load_uri(URL)
        self.add(view)
        self.connect("destroy", Gtk.main_quit)


def main():
    GLib.set_prgname("sqhub")
    Gdk.set_program_class("sqhub")
    Gtk.Window.set_default_icon_name("sqhub")
    ensure_gateway()
    win = Window()
    win.show_all()
    Gtk.main()
    return 0


if __name__ == "__main__":
    sys.exit(main())
