"""KinoPixel — KinoSuite Retro Handheld Game Creation Studio entry point."""
from __future__ import annotations

import sys
import os
import ctypes

from PySide6.QtCore import Qt
from PySide6.QtGui import QIcon
from PySide6.QtWidgets import QApplication

from kinopixel.icons import make_app_pixmap
from kinopixel.mainwindow import KinoPixelWindow
from kinopixel.theme import KINOPIXEL_DARK_THEME


def main() -> int:
    QApplication.setHighDpiScaleFactorRoundingPolicy(Qt.HighDpiScaleFactorRoundingPolicy.PassThrough)
    if sys.platform == "win32":
        try:
            ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("KinoSuite.KinoPixel.Desktop.1")
        except OSError:
            pass
    app = QApplication(sys.argv)
    app.setApplicationName("KinoPixel")
    app.setOrganizationName("KinoSuite")
    app.setStyleSheet(KINOPIXEL_DARK_THEME)
    icon_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "kinopixel.ico")
    app.setWindowIcon(QIcon(icon_path) if os.path.isfile(icon_path) else QIcon(make_app_pixmap(64)))

    initial_files = [a for a in sys.argv[1:] if not a.startswith("-")]
    win = KinoPixelWindow(initial_files=initial_files)
    win.setWindowIcon(app.windowIcon())
    win.show()
    return app.exec()


if __name__ == "__main__":
    raise SystemExit(main())
