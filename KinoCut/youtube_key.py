"""Keep the API key encrypted for the current Windows user."""

import ctypes
from ctypes import wintypes
import os
from pathlib import Path
import tempfile

_session_key = ""


class DataBlob(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("data", ctypes.c_void_p)]


def _protect(value, decrypt=False):
    if os.name != "nt":
        raise OSError("Saving the YouTube key requires Windows.")
    crypt = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    function = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    function.argtypes = [ctypes.POINTER(DataBlob), ctypes.c_void_p, ctypes.c_void_p,
                         ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(DataBlob)]
    function.restype = wintypes.BOOL
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    kernel.LocalFree.restype = ctypes.c_void_p
    buffer = ctypes.create_string_buffer(value)
    source = DataBlob(len(value), ctypes.addressof(buffer))
    result = DataBlob()
    # CRYPTPROTECT_UI_FORBIDDEN prevents an authentication prompt from the local server.
    if not function(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(result)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(result.data, result.size)
    finally:
        if decrypt:
            ctypes.memset(result.data, 0, result.size)
        kernel.LocalFree(result.data)


def _path():
    return Path(os.environ.get("LOCALAPPDATA", Path.home())) / "KinoCut" / "youtube-key.dat"


def load():
    if os.name != "nt":
        return _session_key or os.environ.get("KINOCUT_YOUTUBE_KEY","")
    try:
        return _protect(_path().read_bytes(), decrypt=True).decode("ascii")
    except (OSError, UnicodeError):
        return ""


def save(key):
    global _session_key
    if os.name != "nt":
        _session_key = key
        return
    encrypted = _protect(key.encode("ascii"))
    target = _path()
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as staged:
        try:
            staged.write(encrypted)
            staged.close()
            Path(staged.name).replace(target)
        finally:
            staged.close()
            Path(staged.name).unlink(missing_ok=True)
