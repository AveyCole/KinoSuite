"""Apple Silicon window for the local KinoCut editor."""
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

if getattr(sys, "frozen", False):
    contents = Path(sys.executable).resolve().parents[1]
    helpers = contents / "Helpers"
    os.environ["KINOCUT_HELPERS"] = str(helpers)
    os.environ["KINOCUT_WHISPER"] = str(helpers / "whisper-cli")
    os.environ["KINOCUT_WHISPER_MODEL"] = str(contents / "Resources/KinoCutTools/ggml-tiny.en.bin")

import editor
import webview


def start_window(url):
    webview.settings["ALLOW_DOWNLOADS"] = True
    webview.create_window("KinoCut",url,width=1270,height=850,min_size=(760,540))
    webview.start(gui="cocoa")


def smoke_test(speech=None):
    import cv2

    assert editor.FFMPEG and editor.FFPROBE
    assert Path(cv2.data.haarcascades, "haarcascade_frontalface_default.xml").is_file()
    assert Path(os.environ["KINOCUT_WHISPER_MODEL"]).is_file()
    with TemporaryDirectory() as folder:
        path = Path(folder) / "check.mp4"
        editor.run([editor.FFMPEG,"-v","error","-f","lavfi","-i","color=blue:size=160x96:rate=30",
                    "-f","lavfi","-i","sine=frequency=500:sample_rate=48000","-t","0.5",
                    "-c:v","libx264","-pix_fmt","yuv420p","-c:a","aac",str(path)])
        media = editor.add_media(path,path.name)
        assert media["width"] == 160 and media["audio"]
        if speech is not None:
            sample = Path(folder) / "speech.mp4"
            editor.run([editor.FFMPEG,"-v","error","-f","lavfi","-i","color=black:size=160x96:rate=30",
                        "-i",str(speech),"-shortest","-c:v","libx264","-pix_fmt","yuv420p","-c:a","aac",str(sample)])
            work = Path(folder) / "transcription"
            work.mkdir()
            job = {}
            editor.transcribe_clip(job,work,sample,0,11)
            assert job.get("state") == "done", job.get("error")
            assert "country" in " ".join(word["text"] for word in job["words"]).casefold(), job
            print("Packaged Whisper transcribed a video into",len(job["words"]),"timed words.")

    for name in ("yt-dlp", "deno"):
        editor.run([editor.executable(name), "--version"])
    editor.run([os.environ["KINOCUT_WHISPER"],"--help"])
    print("Bundled codecs, OpenCV, Whisper and download tools passed.")


if __name__ == "__main__":
    if "--smoke-test" in sys.argv:
        args = sys.argv[sys.argv.index("--smoke-test")+1:]
        smoke_test(Path(args[0]) if args else None)
    else:
        editor.main(window_host=start_window)
