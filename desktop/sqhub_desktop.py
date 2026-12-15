#!/usr/bin/env python3
"""SubQ Hub - a small GTK window around the local dashboard."""
import os
import shutil
import subprocess
import sys
import time
import urllib.request

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("WebKit2", "4.1")
from gi.repository import Gtk, WebKit2  # noqa: E402

URL = "http://127.0.0.1:18080/"


def gateway_up():
    try:
        with urllib.request.urlopen("http://127.0.0.1:18080/health", timeout=1.5) as r:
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
        view = WebKit2.WebView()
        settings = view.get_settings()
        settings.set_enable_developer_extras(True)
        view.load_uri(URL)
        self.add(view)
        self.connect("destroy", Gtk.main_quit)


def main():
    ensure_gateway()
    win = Window()
    win.show_all()
    Gtk.main()
    return 0


if __name__ == "__main__":
    sys.exit(main())
