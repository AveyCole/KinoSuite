import base64
from array import array
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import logging
import math
import mimetypes
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
from threading import Lock, Thread
from http.client import HTTPException
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from weakref import WeakSet
from urllib.parse import unquote, urlsplit
import wave
import webbrowser
import excavator
import project_files
import youtube_key
from kino_remote import PhoneRemote

ROOT = Path(__file__).resolve().parent


def executable(name):
    helper_dir = os.environ.get("KINOCUT_HELPERS")
    if helper_dir:
        helper = Path(helper_dir) / name
        if helper.is_file():
            return str(helper)
    bundled = ROOT / (name + (".exe" if os.name == "nt" else ""))
    if bundled.is_file():
        return str(bundled)
    path = shutil.which(name)
    if path:
        return path
    brew = Path("/opt/homebrew/bin") / name
    return str(brew) if sys.platform == "darwin" and brew.is_file() else None


FFMPEG = executable("ffmpeg")
FFPROBE = executable("ffprobe")
TOKEN = secrets.token_urlsafe(24)
LOCAL_ACCESS_COOKIE = None
FACE_DETECTOR_FACTORY = None
MEDIA = {}
REMOVED_MEDIA = set()
PREVIEW = {}
PREVIEW_JOBS = {}
PREVIEW_LOCK = Lock()
GENIE_SEGMENTS = {}
GENIE_SEGMENT_LOCK = Lock()
GENIE_PREVIEW_WORKERS = ThreadPoolExecutor(max_workers=min(3, max(1, (os.cpu_count() or 2)//2)))
PHONE_IMPORTS = {}
PHONE_IMPORT_LOCK = Lock()
EXCAVATION_RESULTS = {}
THUMBNAILS = {}
TIMELINE_ART_LOCK = Lock()
JOBS = {}
PHONE_REMOTE = PhoneRemote()
MAC_RELAY = None
if sys.platform == "darwin":
    from pocket_relay import PocketRelay

    MAC_RELAY = PocketRelay()
COMPOSITORS = {}
LIBRARY_LOCK = Lock()
FX_PRESET_LOCK = Lock()
SIZE_OPTIONS = {(1080, 1920), (1920, 1080), (1080, 1080), (720, 1280)}
CREATE_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)
MP4_FPS = 30
AUDIO_RATE = 48000
JOIN_SAMPLES = 288  # Six milliseconds on each side of a cut.
AUDIO_LIMITER = "alimiter=limit=.98:attack=3:release=35:level=0:latency=1"
PNG_HEADER = b"\x89PNG\r\n\x1a\n"
PNG_END = b"\x00\x00\x00\x00IEND\xaeB\x60\x82"
EDIT_REQUEST_BYTES = 16 * 1024**2
TIMELINE_MAX_SECONDS = 86400
CHILD_LOCK = Lock()
CHILDREN = WeakSet()
CHILD_JOB = None
STOPPING = False


def spawn(args, **options):
    with CHILD_LOCK:
        if STOPPING:
            raise OSError("KinoCut is closing.")
        process = subprocess.Popen(args, creationflags=CREATE_FLAGS, **options)
        CHILDREN.add(process)
        try:
            if CHILD_JOB is not None:
                CHILD_JOB.add(process)
        except OSError:
            process.kill()
            process.wait()
            raise
        return process


def stop_children():
    global STOPPING
    with CHILD_LOCK:
        STOPPING = True
        active = list(CHILDREN)
        if CHILD_JOB is not None:
            CHILD_JOB.close()
        for process in active:
            if process.poll() is None:
                try:
                    process.kill()
                except PermissionError:
                    if process.poll() is None:
                        raise
        for process in active:
            process.wait()


def run(args, timeout=None, **options):
    with spawn(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, **options) as process:
        try:
            output, error = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()
            raise
        if process.returncode:
            raise ValueError(error.strip()[-1800:] or "FFmpeg could not process the video.")
        return output


def add_media(path, name, pinned=False, audio_ok=False):
    info = json.loads(run([FFPROBE, "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)]))
    video = next((s for s in info["streams"] if s["codec_type"] == "video" and
                  not s.get("disposition", {}).get("attached_pic")), None)
    audio = next((s for s in info["streams"] if s["codec_type"] == "audio"), None)
    if video is None and (not audio_ok or audio is None):
        raise ValueError("Choose a file that contains video or audio." if audio_ok else "Choose a file that contains video.")
    stream = video or audio
    def duration_of(*values):
        for value in values:
            try:
                seconds = float(value)
                if math.isfinite(seconds) and seconds > 0:
                    return seconds
            except (ValueError,TypeError):
                pass
        return 0

    duration = duration_of(info["format"].get("duration"),stream.get("duration"))
    sticker = video is not None and path.suffix.lower() in (".png",".gif") and video["codec_name"] in ("png","gif")
    if sticker:
        duration = duration or 3
    if not math.isfinite(duration) or duration < 1 / MP4_FPS:
        raise ValueError("This file has no usable duration.")
    width, height = stream.get("width",0), stream.get("height",0)
    for side in stream.get("side_data_list", []):
        if abs(int(side.get("rotation", 0))) % 180 == 90:
            width, height = height, width
            break
    id_ = secrets.token_hex(12)
    audio_duration = duration_of(audio.get("duration"),duration) if audio else 0
    data = dict(id=id_, name=name, duration=duration, width=width, height=height,
                audio=audio is not None, audioDuration=audio_duration,
                kind="sticker" if sticker else "video" if video else "audio", pinned=pinned)
    MEDIA[id_] = (path, data, stream["index"], stream["codec_name"])
    return data


def library_folder():
    override = os.environ.get("KINOCUT_LIBRARY_DIR")
    if override:
        return Path(override)
    if sys.platform == "darwin":
        return Path.home() / "Library/Application Support/KinoCut/Media"
    return Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "KinoCut" / "Media"


def library_removal_marker(path):
    key = hashlib.sha256(os.fsencode(path.resolve())).hexdigest()
    return library_folder() / ".removed" / key


def fx_presets():
    presets = {}
    for path in (library_folder()/".fx-presets").glob("*.json"):
        try:
            entry = json.loads(path.read_text(encoding="utf-8"))
            presets[entry["name"]] = entry["settings"]
        except (FileNotFoundError,ValueError,TypeError,KeyError):
            continue
    return presets


def save_fx_preset(name, settings):
    if not isinstance(name,str) or not name.strip() or len(name.strip()) > 80 or not isinstance(settings,dict):
        raise ValueError("Enter a preset name up to 80 characters.")
    if any(type(value) not in (str,int,float,bool) for value in settings.values()):
        raise ValueError("Invalid Temporal Loom preset.")
    name = name.strip()
    with FX_PRESET_LOCK:
        folder = library_folder()/".fx-presets"
        folder.mkdir(parents=True,exist_ok=True)
        target = folder/(hashlib.sha256(name.encode()).hexdigest()+".json")
        staged = folder/(secrets.token_hex(12)+".tmp")
        try:
            staged.write_text(json.dumps({"name":name,"settings":settings},ensure_ascii=False),encoding="utf-8")
            staged.replace(target)
        finally:
            staged.unlink(missing_ok=True)
        return fx_presets()


def keep_resample(job):
    # Each resample has its own directory so duplicate names and concurrent
    # KinoCut sessions can keep independent files without overwriting.
    folder = library_folder() / secrets.token_hex(12)
    filename = job["name"]
    if Path(filename).is_reserved():
        filename = "_" + filename
    target = folder / filename
    folder.mkdir(parents=True)
    try:
        partial = folder / "rendering.tmp"
        shutil.copyfile(job["path"], partial)
        partial.replace(target)
        media = add_media(target, job["name"])
        media["library"] = True
        return media
    except (OSError, ValueError):
        shutil.rmtree(folder, ignore_errors=True)
        raise


def number(value, low, high):
    value = float(value)
    if not math.isfinite(value) or not low <= value <= high:
        raise ValueError("An edit value is out of range.")
    return value


def atempo(speed):
    stages = []
    while speed < 0.5:
        stages.append(0.5)
        speed /= 0.5
    while speed > 2:
        stages.append(2)
        speed /= 2
    stages.append(speed)
    return ",".join(f"atempo={s:.8f}" for s in stages)


def validate(body, folder, allow_empty=False, max_clips=None):
    width, height = body["size"]
    if (width, height) not in SIZE_OPTIONS:
        raise ValueError("Choose a supported frame size.")
    count = len(body["clips"])
    if not count and not allow_empty:
        raise ValueError("Add a clip to the timeline.")
    if max_clips is not None and count > max_clips:
        raise ValueError(f"This preview supports up to {max_clips} clips.")
    clips, overlays = [], []
    end_frame = 0
    timeline = 0
    for clip in body["clips"]:
        path, media, stream, _ = MEDIA[clip["asset"]]
        if media.get("kind") != "video":
            raise ValueError("Only video clips belong on the Video lane.")
        start = number(clip["start"], 0, media["duration"])
        end = number(clip["end"], start, media["duration"])
        speed = number(clip["speed"], 0.1, 8)
        left, top, right, bottom = [number(value, 0, 0.95) for value in clip["crop"]]
        if left + right > 0.951 or top + bottom > 0.951 or end - start < 0.02:
            raise ValueError("A clip is too short or cropped too far.")
        x, y = round(left * media["width"]), round(top * media["height"])
        w = max(2, round((1 - right) * media["width"]) - x)
        h = max(2, round((1 - bottom) * media["height"]) - y)
        timeline += (end - start) / speed
        next_frame = max(end_frame + 1, round(timeline * MP4_FPS))
        stretch = clip.get("stretch") is True
        focus = clip.get("reframe") or []
        if not isinstance(focus,list) or len(focus) > 120:
            raise ValueError("Invalid reframe track.")
        if focus:
            focus = [[number(t,0,TIMELINE_MAX_SECONDS),number(px,0,1),number(py,0,1)] for t,px,py in focus]
            if any(a[0] >= b[0] for a,b in zip(focus,focus[1:])):
                raise ValueError("Reframe points must be in timeline order.")
        focus = [[(t-start)/speed,(px*media["width"]-x)/w,(py*media["height"]-y)/h] for t,px,py in focus]
        sound = (number(clip.get("volume",100),0,100)/100,number(clip.get("fadeIn",0),0,30),number(clip.get("fadeOut",0),0,30))
        clips.append((path,media["audio"],stream,start,end-start,speed,(w,h,x,y),stretch,focus,sound,end_frame,next_frame))
        end_frame = next_frame
    compositor = body.get("loom") is True
    for i, overlay in enumerate([] if compositor else body["overlays"]):
        start = number(overlay["start"],0,TIMELINE_MAX_SECONDS)
        end = number(overlay["end"],start,TIMELINE_MAX_SECONDS)
        png = base64.b64decode(overlay["png"], validate=True)
        if not png.startswith(b"\x89PNG\r\n\x1a\n") or len(png) > 5_000_000:
            raise ValueError("An overlay image is invalid.")
        file = folder / f"text{i:03}.png"
        file.write_bytes(png)
        overlays.append((start, end, file))
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", str(body.get("name", ""))).strip(" .")
    name = re.sub(r"\.mp4$", "", name, flags=re.I)[:100] or "KinoCut export"
    return width, height, clips, overlays, name + ".mp4", compositor


def validate_audio_lane(lane):
    if not isinstance(lane,list):
        raise ValueError("The Audio lane is invalid.")
    spans = []
    for clip in lane:
        path, item, _, _ = MEDIA[clip["asset"]]
        if not item["audio"]:
            raise ValueError("An Audio lane clip has no audio.")
        start = number(clip["start"],0,item["audioDuration"])
        end = number(clip["end"],start,item["audioDuration"])
        at = number(clip["at"],0,TIMELINE_MAX_SECONDS)
        if end-start < .01999 or at+end-start > TIMELINE_MAX_SECONDS:
            raise ValueError("An Audio lane clip is too short or too far down the timeline.")
        spans.append((at,path,start,end))
    joined = []
    for at,path,start,end in sorted(spans,key=lambda span:span[0]):
        if joined:
            before,source,lo,hi = joined[-1]
            gap = at - (before+hi-lo)
            if gap < -.00001:
                raise ValueError("Audio lane clips overlap.")
            if abs(gap) <= .00001 and source == path and abs(hi-start) <= .00001:
                joined[-1] = before,source,lo,end
                continue
        joined.append((at,path,start,end))
    return joined


def extend_video_to_audio(clips, audio_lane, width, height):
    if not audio_lane:
        return
    at,_,start,end = audio_lane[-1]
    frames = math.ceil((at+end-start)*MP4_FPS-.000001)
    first = clips[-1][-1] if clips else 0
    if frames > first:
        clips.append((None,False,0,0,(frames-first)/MP4_FPS,1,(width,height,0,0),False,first,frames))


def track_gains(body):
    settings = body.get("mix",{})
    if not isinstance(settings,dict):
        raise ValueError("The track mixer settings are invalid.")
    return number(settings.get("video",1),0,1),number(settings.get("audio",1),0,1)


def validate_automation(edit):
    curves = edit.get("automation",{})
    if not isinstance(curves,dict):
        raise ValueError("The fade curves are invalid.")
    tracks = {}
    for lane in ("video","audio","text"):
        points = curves.get(lane,[])
        if not isinstance(points,list) or len(points) > 256:
            raise ValueError("Use at most 256 points per fade curve.")
        tracks[lane] = []
        last = -1
        for point in points:
            at = number(point["at"],0,TIMELINE_MAX_SECONDS)
            if at <= last:
                raise ValueError("Fade points must be in timeline order.")
            tracks[lane].append({"at":at,"value":number(point["value"],0,1)})
            last = at
    return tracks


def apply_audio_curve(pcm, points, encoding):
    if not points:
        return
    anchors = list({round(point["at"]*AUDIO_RATE):point["value"] for point in points}.items())
    frame_size = 4 if encoding == "h" else 8
    frames = pcm.stat().st_size//frame_size
    sections = [(0,anchors[0][0],anchors[0][1],anchors[0][1])]
    sections.extend((start,end,lo,hi) for (start,lo),(end,hi) in zip(anchors,anchors[1:]))
    sections.append((anchors[-1][0],frames,anchors[-1][1],anchors[-1][1]))
    with pcm.open("r+b") as file:
        for start,end,lo,hi in sections:
            if start >= min(end,frames) or lo == hi == 1:
                continue
            slope = (hi-lo)/(end-start)
            file.seek(start*frame_size)
            limit = min(end,frames)
            for offset in range(start,limit,16384):
                count = min(16384,limit-offset)
                if lo == hi == 0:
                    file.write(bytes(count*frame_size))
                    continue
                raw = file.read(count*frame_size)
                samples = array(encoding,raw)
                for index in range(count):
                    gain = lo+(offset+index-start)*slope
                    for channel in (2*index,2*index+1):
                        value = samples[channel]*gain
                        samples[channel] = round(value) if encoding == "h" else value
                file.seek(-len(raw),os.SEEK_CUR)
                file.write(samples.tobytes())


def mix_audio_lane(pcm, lane, frames, gain, curve=(), duck=False):
    limit = frames * (AUDIO_RATE // MP4_FPS)
    layer = pcm.with_name("audio-lane.f32")
    with layer.open("wb") as target:
        for at,path,start,end in lane:
            position = round(at*AUDIO_RATE)
            count = min(round((end-start)*AUDIO_RATE),limit-position)
            if count <= 0:
                continue
            fade = min(JOIN_SAMPLES,count//2)
            audio = (f"aresample={AUDIO_RATE},aformat=sample_fmts=flt:channel_layouts=stereo,"
                     f"apad,atrim=end_sample={count},asetpts=PTS-STARTPTS,"
                     f"afade=ns={fade},afade=t=out:ss={count-fade}:ns={fade},volume={gain:.8f}")
            args = [FFMPEG,"-v","error","-nostdin","-ss",f"{start:.8f}","-i",str(path),
                    "-map","0:a:0","-af",audio,"-f","f32le","-"]
            target.seek(position*8)
            with spawn(args,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as source:
                shutil.copyfileobj(source.stdout,target,256*1024)
                if source.wait() or target.tell() != (position+count)*8:
                    raise ValueError(f"Could not decode the audio in {path.name}.")
    if not layer.stat().st_size:
        layer.unlink()
        return
    apply_audio_curve(layer,curve,"f")
    output = pcm.with_name("mixed.pcm")
    layout = ["-ar",str(AUDIO_RATE),"-ac","2"]
    mixing = "[0:a][1:a]"
    if duck:
        mixing = ("[0:a]asplit[voice][key];"
                  f"[1:a]apad=whole_len={limit}[bed];"
                  "[bed][key]sidechaincompress=threshold=0.028:ratio=7:attack=12:release=260[ducked];"
                  "[voice][ducked]")
    run([FFMPEG,"-v","error","-nostdin","-y","-f","s16le",*layout,"-i",str(pcm),
         "-f","f32le",*layout,"-i",str(layer),"-filter_complex",
         f"{mixing}amix=inputs=2:duration=first:normalize=0:dropout_transition=0,{AUDIO_LIMITER}[mix]",
         "-map","[mix]","-f","s16le",str(output)])
    if output.stat().st_size != limit*4:
        raise ValueError("The mixed audio length did not match the timeline.")
    output.replace(pcm)
    layer.unlink()


def align_transcript_pauses(words, wav, duration):
    # Whisper can put an entire short word in the silence between sentences.
    # Only use long pauses near a sentence break as acoustic anchors.
    if not words:
        return
    with spawn([FFMPEG, "-hide_banner", "-nostdin", "-i", str(wav), "-af",
                "silencedetect=n=-42dB:d=0.32", "-f", "null", "-"],
               stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) as process:
        try:
            _, log = process.communicate(timeout=60)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()
            return
    starts = re.findall(rb"silence_start: ([\d.]+)", log)
    ends = re.findall(rb"silence_end: ([\d.]+)", log)
    pauses = [(float(lo),float(hi)) for lo,hi in zip(starts,ends)]
    breaks = [0] + [i for i in range(1,len(words)) if re.search(r"[.!?]$",words[i-1]["text"])]
    for first, stop in zip(breaks,breaks[1:] + [len(words)]):
        old_start = words[first]["start"]
        anchor_end = min(duration, words[stop-1]["end"])
        for lo,hi in pauses:
            if lo <= old_start < hi <= old_start + .75 and hi + .05 < anchor_end:
                if first:
                    previous = words[first-1]
                    if previous["start"] + .02 < lo < previous["end"]:
                        previous["end"] = lo
                scale = (anchor_end-hi)/(anchor_end-old_start)
                for word in words[first:stop]:
                    word["start"] = hi + (word["start"]-old_start)*scale
                    word["end"] = hi + (word["end"]-old_start)*scale
                break
    if pauses and pauses[-1][1] >= duration - .02:
        trailing = pauses[-1][0]
        if words[-1]["start"] + .02 < trailing < words[-1]["end"]:
            words[-1]["end"] = trailing


def transcribe_clip(job, folder, path, start, length):
    try:
        engine = ROOT / "whisper"
        if not (engine / "whisper-cli.exe").is_file() and not getattr(sys,"frozen",False):
            cached = Path(os.environ.get("LOCALAPPDATA","")) / "KinoCut/BuildTools/Whisper"
        else:
            cached = engine
        cli = cached / "whisper-cli.exe"
        if not cli.is_file():
            cli = cached / "Release/whisper-cli.exe"
        model = cached / "ggml-tiny.en.bin"
        local_cli = os.environ.get("KINOCUT_WHISPER") or executable("whisper-cli")
        if not cli.is_file() and local_cli:
            cli = Path(local_cli)
        local_model = os.environ.get("KINOCUT_WHISPER_MODEL")
        if not model.is_file() and local_model:
            model = Path(local_model).expanduser()
        if not cli.is_file() or not model.is_file():
            raise ValueError("The local Whisper engine is missing. Open the packaged KinoCut build.")
        job.update(message="Preparing audio…",progress=None)
        wav = folder / "speech.wav"
        output = folder / "transcript"
        try:
            run([FFMPEG,"-v","error","-nostdin","-ss",f"{start:.8f}","-i",str(path),"-t",f"{length:.8f}",
                 "-map","0:a:0","-ar","16000","-ac","1","-c:a","pcm_s16le",str(wav)],
                timeout=max(60,min(600,length*2)))
        except subprocess.TimeoutExpired:
            raise ValueError("Preparing audio timed out. Try a shorter clip.") from None
        with wave.open(str(wav),"rb") as audio:
            seconds = audio.getnframes() / audio.getframerate()
            if not seconds:
                raise ValueError("There is no audio in this part of the clip.")
        job.update(message="Loading Whisper…")
        args = [str(cli),"-m",str(model),"-f",str(wav),"-l","en","-ng","-pp","-oj","-of",str(output),
                "-ml","1","-sow","-wt","0.10","-t",str(min(8,os.cpu_count() or 2))]
        with spawn(args,cwd=cli.parent,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE) as process:
            def read_progress():
                for line in process.stderr:
                    match = re.search(rb"progress\s*=\s*(\d+)\s*%",line)
                    if match:
                        percent = max(job.get("progress") or 0,min(99,int(match[1])))
                        job.update(message="Transcribing speech…",progress=percent)
            reader = Thread(target=read_progress,daemon=True)
            reader.start()
            timed_out = False
            try:
                process.wait(timeout=1800)
            except subprocess.TimeoutExpired:
                timed_out = True
                process.kill()
                process.wait()
            finally:
                reader.join()
            if timed_out:
                raise ValueError("Transcription timed out. Try a shorter clip.")
            if process.returncode:
                raise ValueError("The local Whisper engine could not transcribe this clip.")
        job.update(message="Preparing timed words…",progress=99)
        data = json.loads(output.with_suffix(".json").read_text(encoding="utf-8"))
        words = []
        for entry in data["transcription"]:
            text = entry["text"].strip()
            if not text:
                continue
            offsets = entry["offsets"]
            start_at = min(seconds,max(0,offsets["from"]/1000))
            end_at = min(seconds,max(start_at,offsets["to"]/1000))
            words.append({"text":text,"start":start_at,"end":end_at})
        spoken = []
        cue_end = None
        pending_cue = []
        for word in words:
            text = word["text"]
            if cue_end is None and text[:1] in ("[", "("):
                cue_end = "]" if text.startswith("[") else ")"
            if cue_end:
                pending_cue.append(word)
                if cue_end in text:
                    cue_end = None
                    pending_cue.clear()
                elif len(pending_cue) >= 8:
                    spoken.extend(pending_cue)
                    pending_cue.clear()
                    cue_end = None
                continue
            spoken.append(word)
        words = spoken + pending_cue
        align_transcript_pauses(words,wav,seconds)
        alignment_dir = Path(os.environ.get("KINOCUT_WORD_ALIGNMENT", str(ROOT / "word-alignment")))
        if words and (alignment_dir / "model.onnx").is_file():
            from word_alignment import align_words
            job.update(message="Aligning words to audio…", progress=99)
            try:
                align_words(words,wav,seconds,alignment_dir)
            except Exception:
                logging.getLogger(__name__).exception("Word alignment failed; using Whisper timings")
        job.update(state="done",progress=100,words=words[:15000])
    except (ValueError,OSError,KeyError,EOFError,wave.Error) as exc:
        job.update(state="error",error=str(exc))
    finally:
        shutil.rmtree(folder,ignore_errors=True)


def analyze_clip(path, stream, start, length, mode, threshold):
    args = [FFMPEG,"-hide_banner","-nostdin","-ss",f"{start:.8f}","-i",str(path),"-t",f"{length:.8f}"]
    if mode == "silence":
        args += ["-map","0:a:0","-vn","-af",f"asetpts=PTS-STARTPTS,silencedetect=n=-40dB:d={threshold:.3f}"]
    else:
        args += ["-map",f"0:{stream}","-an","-vf",
                 f"scale=320:-2,setpts=PTS-STARTPTS,select=gt(scene\\,{threshold:.3f}),showinfo"]
    with spawn(args+["-f","null","-"],stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,
               text=True,encoding="utf-8",errors="replace") as process:
        try:
            _, log = process.communicate(timeout=300)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
            raise ValueError("Analysis timed out. Try a shorter clip.") from None
        if process.returncode:
            raise ValueError("FFmpeg could not analyze this clip.")
    if mode == "scenes":
        return [float(t) for t in re.findall(r"pts_time:\s*([\d.]+)",log) if 0 < float(t) < length][:1000]
    intervals = []
    silence = None
    for kind,value in re.findall(r"silence_(start|end):\s*(-?[\d.]+)",log):
        if kind == "start":
            silence = max(0,float(value))
        elif silence is not None:
            intervals.append([silence,min(length,float(value))])
            silence = None
    if silence is not None:
        intervals.append([silence,length])
    return intervals[:1000]


def timeline_art(workspace, asset, audio):
    path, info, video_stream, _ = MEDIA[asset]
    output = workspace / (asset + ("-wave.png" if audio else "-strip.jpg"))
    with TIMELINE_ART_LOCK:
        if output.is_file():
            return output
        staged = output.with_stem(output.stem + "-working")
        args = [FFMPEG,"-v","error","-nostdin","-y","-i",str(path)]
        if audio:
            args += ["-filter_complex","[0:a:0]aformat=channel_layouts=mono,showwavespic=s=768x44:colors=0x5fb8ad[v]",
                     "-map","[v]"]
        else:
            rate = 8/max(.033,info["duration"])
            args += ["-map",f"0:{video_stream}","-vf",
                     f"fps={rate:.10f}:start_time=0,scale=96:54:force_original_aspect_ratio=decrease,"
                     "pad=96:54:(ow-iw)/2:(oh-ih)/2,setsar=1,tile=8x1"]
        try:
            run(args+["-frames:v","1","-threads","1","-update","1",str(staged)])
            staged.replace(output)
            return output
        finally:
            staged.unlink(missing_ok=True)


def detect_beats(path, start, length):
    rate, block = 4000, 40
    args = [FFMPEG,"-v","error","-nostdin","-ss",f"{start:.8f}","-i",str(path),"-t",f"{length:.8f}",
            "-map","0:a:0","-af","highpass=f=42,lowpass=f=240","-ar",str(rate),"-ac","1","-f","s16le","-"]
    energy = []
    with spawn(args,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as decoder:
        while raw := decoder.stdout.read(block*2):
            samples = array("h",raw)
            energy.append(math.log1p(sum(abs(value) for value in samples)/len(samples)))
        if decoder.wait():
            raise ValueError("Could not analyze beats in the source audio.")
    novelty = [0] + [max(0,b-a) for a,b in zip(energy,energy[1:])]
    if len(novelty) < 220 or max(novelty,default=0) < .1:
        return []
    # Correlate attacks over plausible beat intervals, then pick the strongest phase.
    section = novelty[:18000]
    weight = lambda lag: sum(a*b for a,b in zip(section,section[lag:])) / (len(section)-lag)
    lag = max(range(33,101),key=lambda lag: weight(lag)*(1-.003*abs(lag-50)))
    if weight(lag) < .08 * weight(0):
        return []
    score = [sum(novelty[phase::lag]) for phase in range(lag)]
    phase = max(range(lag),key=score.__getitem__)
    return [round(index*block/rate,4) for index in range(phase,len(novelty),lag)][:1000]


def face_detector(width,height):
    if FACE_DETECTOR_FACTORY is not None:
        return FACE_DETECTOR_FACTORY(width,height)
    try:
        import cv2
        import numpy as np
    except ImportError:
        raise ValueError("Face detection needs OpenCV. Use Track for 9:16 to pick the subject manually.") from None
    front = cv2.CascadeClassifier(cv2.data.haarcascades+"haarcascade_frontalface_default.xml")
    profile = cv2.CascadeClassifier(cv2.data.haarcascades+"haarcascade_profileface.xml")

    def detect(raw, width, height, profiles):
        frame = cv2.equalizeHist(np.frombuffer(raw,dtype=np.uint8).reshape(height,width))
        options = dict(scaleFactor=1.12,minNeighbors=4,minSize=(18,18))
        faces = [(x+w/2,y+h/2,w,h) for x,y,w,h in front.detectMultiScale(frame,**options)]
        if not faces and profiles:
            faces.extend((x+w/2,y+h/2,w,h) for x,y,w,h in profile.detectMultiScale(frame,**options))
            mirror = cv2.flip(frame,1)
            faces.extend((width-x-w/2,y+h/2,w,h) for x,y,w,h in profile.detectMultiScale(mirror,**options))
        return faces

    return detect


def track_visible_face(path, stream, start, length, portrait, anchor=None, progress=None):
    width,height = (360,640) if portrait else (640,360)
    rate = 8
    try:
        detect = face_detector(width,height)
    except ValueError:
        if anchor is not None:
            return None
        raise
    frame_size = width*height
    args = [FFMPEG,"-v","error","-nostdin","-ss",f"{start:.8f}","-i",str(path),
            "-t",f"{length:.8f}","-map",f"0:{stream}","-an",
            "-vf",f"fps={rate}:start_time=0,scale={width}:{height}",
            "-pix_fmt","gray","-c:v","rawvideo","-threads:v","1","-f","rawvideo","-"]
    points = []
    last = pending = None
    vx = vy = 0
    index = -1
    with spawn(args,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as decoder:
        while len(raw := decoder.stdout.read(frame_size)) == frame_size:
            index += 1
            if progress and index % 4 == 0:
                progress(index/(rate*length))
            boxes = detect(raw,width,height,True)
            if last is None:
                if anchor is not None:
                    ax,ay = anchor[0]*width,anchor[1]*height
                    boxes = [box for box in boxes if abs(box[0]-ax) <= .64*box[2]
                             and abs(box[1]-ay) <= .64*box[3]]
                if not boxes and (anchor is not None or index >= rate*2):
                    decoder.kill()
                    decoder.wait()
                    return None
                if not boxes:
                    continue
                x,y,w,h = max(boxes,key=lambda box:box[2]*box[3])
                points.append([0,x/width,y/height])
            else:
                frame,lx,ly,lw = last
                gap = index-frame
                px,py = lx+vx*min(gap,2),ly+vy*min(gap,2)
                candidates = [(math.hypot(x-px,y-py)+lw*abs(math.log(w/lw)),x,y,w,h)
                              for x,y,w,h in boxes if .5*lw <= w <= 2.1*lw
                              and math.hypot(x-px,y-py) <= min(width*.44,lw*(1.1+.55*gap))]
                if not candidates:
                    pending = None
                    continue
                _,x,y,w,h = min(candidates)
                if gap >= 3:
                    if pending is None or math.hypot(x-pending[0],y-pending[1]) > max(20,w):
                        pending = (x,y)
                        continue
                    if gap > rate*1.5:
                        points.append([(index-2)/rate,lx/width,ly/height])
                pending = None
                vx,vy = .55*vx+.45*(x-lx)/gap,.55*vy+.45*(y-ly)/gap
                points.append([index/rate,x/width,y/height])
            last = (index,x,y,w)
        if decoder.wait():
            raise ValueError("The video could not be decoded through the selected section.")
    if len(points) < 2:
        return None
    return points, index/rate-points[-1][0] >= .375


def track_subject(path, stream, start, length, x, y, portrait=False, face=False, overlay=False, progress=None):
    if length < .04:
        raise ValueError("Move the playhead earlier so there is video left to track.")
    width,height = (144,256) if portrait else (256,144)
    rate = 12 if length >= .2 else 24
    detect = face_detector(width,height) if face else None
    args = [FFMPEG,"-v","error","-nostdin","-ss",f"{start:.8f}","-i",str(path),
            "-t",f"{length:.8f}","-map",f"0:{stream}","-an",
            "-vf",f"fps={rate}:start_time=0,scale={width}:{height}",
            "-pix_fmt","gray","-c:v","rawvideo","-threads:v","1","-f","rawvideo","-"]
    rx,ry = round(x*(width-1)),round(y*(height-1))
    # Keep the picked anchor even at the frame edge. Use the visible part
    # of its neighborhood, with a wider patch for smooth surfaces.
    left,right = 0,width-1
    top,bottom = 0,height-1

    def pattern_offsets(spacing):
        return [(dx*spacing,dy*spacing) for dy in range(-2,3) for dx in range(-2,3)]

    def samples(frame,cx,cy,offsets):
        return [frame[min(bottom,max(top,cy+dy))*width + min(right,max(left,cx+dx))]
                for dx,dy in offsets]

    def normalize(values):
        mean = sum(values)/len(values)
        centered = [v-mean for v in values]
        magnitude = math.sqrt(sum(v*v for v in centered))
        return [v/magnitude for v in centered] if magnitude >= 12 else None

    points = []
    missed = 0
    face_width = None
    recovery = None
    vx = vy = 0
    with spawn(args,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as decoder:
        size = width*height
        frame = decoder.stdout.read(size)
        if len(frame) != size:
            decoder.wait()
            raise ValueError("No video frames could be decoded at the playhead. Try an earlier frame.")
        if detect:
            faces = detect(frame,width,height,True)
            skipped = 0
            while not faces and skipped < rate*2:
                frame = decoder.stdout.read(size)
                if len(frame) != size:
                    break
                skipped += 1
                if skipped % 3 == 0:
                    faces = detect(frame,width,height,True)
            if not faces:
                decoder.kill()
                decoder.wait()
                raise ValueError("No face found near the playhead. Try a clearer frame or use Track for 9:16.")
            fx,fy,face_width,_ = max(faces,key=lambda box:box[2]*box[3])
            rx,ry = round(fx),round(fy)
        else:
            skipped = 0
        original = None
        for spacing in (3,5,7) if face else (2,4,6):
            original = normalize(samples(frame,rx,ry,pattern_offsets(spacing)))
            if original:
                break
        if not original:
            decoder.kill()
            decoder.wait()
            raise ValueError("This area has too little detail. Pick an edge or a textured spot on the subject.")
        offsets_by_scale = {scale:pattern_offsets(scale) for scale in range(1,15)}
        linear_by_scale = {scale:[dy*width+dx for dx,dy in offsets]
                           for scale,offsets in offsets_by_scale.items()}
        recent = original
        stable = original
        points.append([0,rx/right,ry/bottom])
        frame_index = skipped
        while len(frame := decoder.stdout.read(size)) == size:
            frame_index += 1
            if progress and frame_index % 6 == 0:
                progress(frame_index/(rate*length))
            px = min(right,max(left,round(rx+vx)))
            py = min(bottom,max(top,round(ry+vy)))
            radius = min(39,16+missed*5)

            def score(cx,cy,scale):
                margin = scale*2
                if margin <= cx < width-margin and margin <= cy < height-margin:
                    center = cy*width+cx
                    values = [frame[center+offset] for offset in linear_by_scale[scale]]
                else:
                    values = samples(frame,cx,cy,offsets_by_scale[scale])
                magnitude = sum(value*value for value in values)-sum(values)**2/len(values)
                if magnitude < 144:
                    return (-2,-2,cx,cy,scale)
                norm = math.sqrt(magnitude)
                fixed = sum(a*b for a,b in zip(values,original))/norm
                anchor = sum(a*b for a,b in zip(values,stable))/norm
                confidence = max(fixed,anchor)
                if missed < rate:
                    adaptive = sum(a*b for a,b in zip(values,recent))/norm
                    confidence = max(confidence,.2*confidence+.8*adaptive)
                distance_weight = .005 if overlay else .002
                rank = confidence-distance_weight*math.hypot(cx-px,cy-py)-.025*abs(scale-spacing)
                return rank,confidence,cx,cy,scale

            if missed >= rate and frame_index % 3:
                missed += 1
                continue
            whole_frame = missed >= rate//2 and frame_index % 3 == 0
            x_range = range(0,width,2) if whole_frame else range(max(left,px-radius),min(right,px+radius)+1,3)
            y_range = range(0,height,2) if whole_frame else range(max(top,py-radius),min(bottom,py+radius)+1,3)
            def best(entry):
                if not whole_frame:
                    return entry[0]
                return entry[1]-.001*min(100,math.hypot(entry[2]-px,entry[3]-py))

            def search(scales):
                coarse = [score(cx,cy,scale) for scale in scales for cy in y_range for cx in x_range]
                coarse.sort(key=best,reverse=True)
                nearby = {(cx,cy,scale) for _,_,sx,sy,scale in coarse[:5]
                          for cy in range(max(top,sy-2),min(bottom,sy+2)+1)
                          for cx in range(max(left,sx-2),min(right,sx+2)+1)}
                nearby.update((px,py,scale) for scale in scales)
                return max((score(*candidate) for candidate in nearby),key=best),coarse

            winner,coarse = search([spacing])
            threshold = .55 if not missed else .66
            if winner[1] < (.78 if whole_frame else .73):
                alternate = sorted({max(1,round(spacing*.72)),min(14,round(spacing*1.38)),
                                    max(1,spacing-1),min(14,spacing+1)}-{spacing})
                # Long gaps are searched at one alternate scale per pass.
                if whole_frame:
                    alternate = [alternate[(frame_index//3)%len(alternate)]]
                candidate,others = search(alternate)
                winner = max(winner,candidate,key=best)
                coarse.extend(others)
            _,confidence,cx,cy,next_spacing = winner
            trusted_face = False
            if detect and (frame_index % 6 == 0 or (confidence < threshold and frame_index % 3 == 0)):
                boxes = detect(frame,width,height,confidence < threshold)
                candidates = []
                for fx,fy,w,h in boxes:
                    if not .5*face_width <= w <= 2*face_width:
                        continue
                    ix,iy = round(fx),round(fy)
                    distance = math.hypot(ix-px,iy-py)
                    scale = min(14,max(1,round(spacing*w/face_width)))
                    _,appearance,_,_,_ = score(ix,iy,scale)
                    if distance <= max(12,.55*face_width) or (missed and appearance >= .68):
                        candidates.append((appearance-.008*distance,ix,iy,w,scale))
                if candidates:
                    _,cx,cy,detected_width,next_spacing = max(candidates)
                    face_width = .8*face_width+.2*detected_width
                    trusted_face = True
            if overlay and not missed and not trusted_face and math.hypot(cx-px,cy-py) > 10 and confidence < .86:
                missed += 1
                continue
            if whole_frame and not trusted_face:
                # Wait for two consistent wide-search matches. A single
                # lookalike after a cut must not drag the entire crop away.
                competing = max((value for _,value,qx,qy,_ in coarse
                                 if math.hypot(qx-cx,qy-cy) >= 12),default=-1)
                near_last = math.hypot(cx-px,cy-py) <= 42
                if overlay:
                    matched = (near_last and confidence >= .72) or (
                        confidence >= .86 and confidence-competing >= .07
                    )
                else:
                    matched = (near_last and confidence >= .72) or (
                        confidence >= .78 and confidence-competing >= .05
                    )
                if not matched or recovery is None or math.hypot(cx-recovery[0],cy-recovery[1]) > 22:
                    recovery = (cx,cy) if matched else None
                    missed += 1
                    continue
            if confidence < threshold and not trusted_face:
                missed += 1
                vx *= .6
                vy *= .6
                continue
            if missed >= rate//2:
                # Hold through a long occlusion, then ease into the recovered position.
                hold = (frame_index-2)/rate
                if hold > points[-1][0]:
                    points.append([hold,rx/right,ry/bottom])
            if missed == 0:
                vx,vy = .5*(vx+cx-rx),.5*(vy+cy-ry)
            else:
                vx = vy = 0
            missed = 0
            recovery = None
            rx,ry,spacing = cx,cy,next_spacing
            if trusted_face or confidence >= .83:
                patch = normalize(samples(frame,rx,ry,offsets_by_scale[spacing]))
                if patch:
                    recent = patch if trusted_face else [.75*a+.25*b for a,b in zip(recent,patch)]
                    if trusted_face or (confidence >= .94 and frame_index % rate == 0):
                        stable = patch
            points.append([frame_index/rate,rx/right,ry/bottom])
        if decoder.wait():
            raise ValueError("The video could not be decoded through the selected section.")
    if len(points) < 2:
        raise ValueError("The subject could not be followed from this frame. Try a textured point or a frame where it is clearly visible.")
    return points, missed > 0


def track_clip_job(job, file, stream, start, duration, portrait, face, overlay, x, y):
    def progress(value):
        job["progress"] = max(job.get("progress") or 0,min(99,round(value*100)))

    try:
        length = min(120,duration)
        face_path = None
        if face or overlay:
            job.update(message="Following the face…")
            face_path = track_visible_face(file,stream,start,length,portrait,None if face else (x,y),progress)
        if face and not face_path:
            raise ValueError("No reliable face track. Choose a clearer frame or use Track for 9:16.")
        if face_path:
            points,partial = face_path
        else:
            job.update(message="Following the subject…",progress=0)
            points,partial = track_subject(file,stream,start,length,x,y,portrait=portrait,overlay=overlay,progress=progress)
        job.update(state="done",progress=100,points=points,partial=partial or duration > 120)
    except Exception as exc:
        job.update(state="error",error=str(exc))


def clip_audio(stream, length, speed, audio, samples, gain=1, denoise=False, sound=(1,0,0)):
    # Rebase the padded PCM onto the sample clock before muxing. Irregular
    # source timestamps can otherwise make a time-based cut emit extra samples.
    volume,fade_in,fade_out = sound
    gain *= volume
    budget = f"atrim=end_sample={samples},asetpts=N/SR/TB"
    if fade_in:
        budget += f",afade=ns={max(1,min(samples,round(fade_in*AUDIO_RATE)))}"
    if fade_out:
        span = max(1,min(samples,round(fade_out*AUDIO_RATE)))
        budget += f",afade=t=out:ss={samples-span}:ns={span}"
    budget += "[a]"
    if not audio or not gain:
        return f"anullsrc=r={AUDIO_RATE}:cl=stereo,{budget}"
    timing = f"atrim=duration={length if speed == 1 else length+speed*.06:.8f},asetpts=PTS-STARTPTS"
    if speed != 1:
        timing += "," + atempo(speed)
    if gain != 1:
        timing += f",volume={gain:.8f}"
    timing += f",aresample={AUDIO_RATE}"
    if denoise == "rnnoise":
        timing += ",arnndn=m=denoise.rnnn"
    elif denoise:
        timing += ",afftdn=nr=12:nf=-40"
    if speed != 1:
        timing += "," + AUDIO_LIMITER
    return f"[0:{stream}]{timing},apad,{budget}"


def render_audio_preview(job, folder, clips, loop, device_format, audio_lane=(), gains=(1,1), curves=None, audio_fx=()):
    try:
        curves = curves or {"video":[],"audio":[]}
        denoise,duck,loudness = audio_fx or (False,False,False)
        parts, cache = [], {}
        prefix = [FFMPEG, "-v", "error", "-nostdin", "-y"]
        for index, (path,audio,_,start,length,speed,_,_,*effects,first,last) in enumerate(clips):
            samples = (last-first) * (AUDIO_RATE // MP4_FPS)
            sound = effects[1] if len(effects) > 1 else (1,0,0)
            signature = path, audio, start, length, speed, samples, sound
            wav = cache.get(signature)
            if wav is None:
                wav = folder / f"clip{index:03}.wav"
                cache[signature] = wav
                args = prefix + ["-ss",f"{start:.8f}","-i",str(path)] if audio and gains[0] else prefix[:]
                ff_audio = clip_audio("a:0",length,speed,audio,samples,gains[0],denoise,sound)
                run(args + ["-filter_complex", ff_audio, "-map", "[a]", "-vn", "-c:a", "pcm_s16le",
                            "-ar", str(AUDIO_RATE), "-ac", "2", str(wav)],cwd=folder)
            parts.append(f"file '{wav.name}'\n")
        playlist = folder / "audio.txt"
        playlist.write_text("".join(parts), encoding="ascii")
        output = folder / "preview.wav"
        rate, channels, codec = device_format
        if len(clips) > 1 or loop or (audio_lane and gains[1]) or curves["video"]:
            pcm = folder / "joined.pcm"
            smooth_joins(playlist, pcm, [clip[-1] for clip in clips[:-1]])
            apply_audio_curve(pcm,curves["video"],"h")
            if audio_lane and gains[1]:
                mix_audio_lane(pcm,audio_lane,clips[-1][-1],gains[1],curves["audio"],duck)
            if loop:
                smooth_loop_edges(pcm)
            args = prefix + ["-f", "s16le", "-ar", str(AUDIO_RATE), "-ac", "2", "-i", str(pcm)]
            if device_format == (AUDIO_RATE,2,"pcm_s16le") and pcm.stat().st_size < 0xffff_ff00:
                with pcm.open("rb") as source, wave.open(str(output),"wb") as wav:
                    wav.setparams((2,2,AUDIO_RATE,pcm.stat().st_size//4,"NONE","not compressed"))
                    while chunk := source.read(256*1024):
                        wav.writeframesraw(chunk)
                args = None
        else:
            args = prefix + ["-i", str(folder / "clip000.wav")]
            if device_format == (AUDIO_RATE,2,"pcm_s16le"):
                (folder / "clip000.wav").replace(output)
                args = None
        if args is not None:
            filters = ["pan=mono|c0=.5*c0+.5*c1"] if channels == 1 else []
            if loudness:
                filters.append(loudness_filter(clips[-1][-1]))
            if filters:
                args += ["-af",",".join(filters)]
            run(args + ["-c:a",codec,"-ar",str(rate),str(output)])
        for file in folder.iterdir():
            if file != output:
                file.unlink()
        job.update(state="done", path=output)
    except (OSError, ValueError) as exc:
        job.update(state="error", error=str(exc))
        shutil.rmtree(folder, ignore_errors=True)


def video_geometry(width, height, crop, stretch, fast=False, focus=()):
    w,h,x,y = crop
    scale = f"crop={w}:{h}:{x}:{y}:exact=1"
    if focus:
        cw,ch = min(w,max(2,round(h*width/height))),min(h,max(2,round(w*height/width)))
        offsets = []
        for axis,whole,window in ((1,w,cw),(2,h,ch)):
            if whole == window:
                offsets.append("0")
                continue
            values = [point[axis]*whole-window/2 for point in focus]
            terms = [f"{values[0]:.3f}"]
            for a,b,past,current in zip(focus,focus[1:],values,values[1:]):
                if abs(current-past) > .01:
                    terms.append(f"({current-past:.3f})*clip((t-({a[0]:.5f}))/{b[0]-a[0]:.5f},0,1)")
            offsets.append(f"'clip({'+'.join(terms)},0,{whole-window})'")
        scale += f",crop={cw}:{ch}:{offsets[0]}:{offsets[1]}:exact=1"
    scale += f",scale={width}:{height}"
    if fast:
        scale += ":flags=fast_bilinear"
    if not stretch and not focus:
        scale += (":force_original_aspect_ratio=decrease:force_divisible_by=2,"
                  f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:black")
    return scale + ",setsar=1"


def encode_genie_segment(output, path, stream, start, length, speed, crop, stretch, frames, width, height):
    geometry = video_geometry(width,height,crop,stretch,fast=True)
    pad = f",tpad=stop_mode=clone:stop_duration={frames/MP4_FPS:.8f},fps={MP4_FPS}"
    args = [FFMPEG, "-v", "error", "-nostdin", "-y", "-abort_on", "empty_output_stream",
            "-threads", "3", "-ss"]

    def encode(seek, timing, selection=""):
        run(args + [f"{seek:.8f}", "-i", str(path), "-map", f"0:{stream}", "-vf", timing + geometry + selection + pad,
                    "-filter_threads", "1", "-frames:v", str(frames), "-an", "-c:v", "libx264",
                    "-threads", "2", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-crf", "27",
                    "-video_track_timescale", "90000", str(output)])

    try:
        encode(start, f"trim=duration={length:.8f},setpts=(PTS-STARTPTS)/{speed:.8f},")
    except ValueError as error:
        reason = str(error).lower()
        if not any(message in reason for message in ("no packets", "empty output")) or "error reinitializing" in reason:
            raise
        if start <= 0:
            raise ValueError(f"No video frame is available at the start of {path.name}.") from error
        # An audio tail or a sparse frame stream can leave an accurate seek with no video frames.
        lookback = min(start, 1.0)
        try:
            encode(start - lookback, f"trim=duration={lookback:.8f},",
                   ",reverse,trim=end_frame=1,setpts=PTS-STARTPTS")
        except ValueError as retry:
            raise ValueError(f"No video frame is available around {start:.2f}s in {path.name}.") from retry


def genie_segment(cache, clip, width, height):
    path,_,stream,start,length,speed,crop,stretch,*effects,first,last = clip
    args = (path,stream,round(start,8),round(length,8),speed,crop,stretch,last-first,width,height)
    name = hashlib.sha256(repr(args).encode()).hexdigest() + ".mp4"
    output = cache / name
    with GENIE_SEGMENT_LOCK:
        pending = GENIE_SEGMENTS.get(output)
        if pending is not None and pending.done() and pending.exception() is not None:
            pending = None
        if pending is None:
            pending = GENIE_SEGMENTS[output] = GENIE_PREVIEW_WORKERS.submit(encode_genie_segment, output, *args)
    return output, pending


def render_genie_preview(job, folder, width, height, clips):
    try:
        width, height = (360,640) if width < height else (640,360) if width > height else (480,480)
        cache = folder.parent / "genie-segments"
        cache.mkdir(exist_ok=True)
        segments = [genie_segment(cache, clip, width, height) for clip in clips]
        parts = []
        for index, ((part, pending), clip) in enumerate(zip(segments, clips)):
            pending.result()
            frames = clip[-1] - clip[-2]
            parts.append(f"file '../genie-segments/{part.name}'\nduration {frames/MP4_FPS:.9f}\n")
            job["progress"] = (index+1)*96//len(clips)
        manifest = folder / "preview.txt"
        manifest.write_text("".join(parts),encoding="ascii")
        output = folder / "preview.mp4"
        run([FFMPEG, "-v", "error", "-nostdin", "-y", "-f", "concat", "-safe", "0",
             "-protocol_whitelist", "file", "-i", str(manifest), "-abort_on", "empty_output_stream",
             "-c", "copy", "-movflags", "+faststart", str(output)])
        for file in folder.iterdir():
            if file != output:
                file.unlink()
        job.update(state="done",path=output,progress=100)
    except (OSError,ValueError) as exc:
        job.update(state="error",error=str(exc))
        shutil.rmtree(folder,ignore_errors=True)


def loudness_filter(frames):
    samples = frames * (AUDIO_RATE // MP4_FPS)
    return f"loudnorm=I=-14:TP=-1.5:LRA=11,aresample={AUDIO_RATE},apad,atrim=end_sample={samples}"


def validate_layers(body, duration):
    layers = body.get("videoLayers",[])
    if not isinstance(layers,list) or len(layers) > 32:
        raise ValueError("Use up to 32 clips on the overlay lane.")
    result = []
    for layer in layers:
        path,info,stream,_ = MEDIA[layer["asset"]]
        if info["kind"] != "video":
            raise ValueError("Use video clips on the overlay lane.")
        at = number(layer["at"],0,TIMELINE_MAX_SECONDS)
        start = number(layer["start"],0,info["duration"])
        end = number(layer["end"],start,info["duration"])
        opacity = number(layer.get("opacity",100),0,100)/100
        inset = number(layer.get("mask",0),0,48)/100
        tolerance = number(layer.get("tolerance",16),1,80)/100
        key = layer.get("key","#00ff00")
        blend = layer.get("blend","normal")
        if not isinstance(key,str) or not re.fullmatch(r"#[0-9a-fA-F]{6}",key) or blend not in ("normal","screen","multiply","overlay"):
            raise ValueError("Invalid overlay blend or chroma key.")
        length = min(end-start,duration-at)
        if length >= 1/MP4_FPS and opacity:
            result.append((path,stream,at,start,length,blend,opacity,inset,key if layer.get("keyEnabled") is True else None,tolerance))
    result.sort(key=lambda entry: entry[2])
    if any(a[2]+a[4] > b[2]+.00001 for a,b in zip(result,result[1:])):
        raise ValueError("Overlay clips cannot overlap on the same lane.")
    return result


def render_layers(base, output, layers, width, height, frames, encoder):
    args = [FFMPEG,"-v","error","-nostdin","-y","-filter_complex_threads","2","-i",str(base)]
    filters = ["[0:v]format=gbrp[base0]"]
    expressions = {"screen":"A+B-A*B/255","multiply":"A*B/255",
                   "overlay":"if(lt(A,128),2*A*B/255,255-2*(255-A)*(255-B)/255)"}
    for i,(path,stream,at,start,length,blend,opacity,inset,key,tolerance) in enumerate(layers,1):
        args += ["-ss",f"{start:.8f}","-i",str(path)]
        dx,dy = round(width*inset),round(height*inset)
        crop = f",crop={width-2*dx}:{height-2*dy}:{dx}:{dy}:exact=1"
        chroma = f",colorkey=0x{key[1:]}:{tolerance:.4f}:0.04" if key else ""
        filters.append(f"[{i}:{stream}]trim=duration={length:.8f},setpts=PTS-STARTPTS,"
                       f"fps={MP4_FPS},scale={width}:{height}:force_original_aspect_ratio=decrease,"
                       f"format=rgba,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:black,"
                       f"{chroma.lstrip(',')+',' if chroma else ''}colorchannelmixer=aa={opacity:.6f}"
                       f"{crop},pad={width}:{height}:{dx}:{dy}:black@0,"
                       f"tpad=start_duration={at:.8f}:stop_duration={frames/MP4_FPS:.8f}:color=black@0[layer{i}]")
        bottom = f"base{i-1}"
        if blend != "normal":
            filters.extend([f"[{bottom}]split[lower{i}][under{i}]",
                            f"[layer{i}]split[paint{i}][alpha{i}]",
                            f"[paint{i}]format=gbrp[rgb{i}]",
                            f"[lower{i}][rgb{i}]blend=all_expr='{expressions[blend]}'[blend{i}]",
                            f"[alpha{i}]alphaextract[mask{i}]",
                            f"[blend{i}][mask{i}]alphamerge[layered{i}]"])
            bottom, upper = f"under{i}", f"layered{i}"
        else:
            upper = f"layer{i}"
        filters.append(f"[{bottom}][{upper}]overlay=format=rgb:eof_action=pass,format=gbrp[base{i}]")
    run(args+["-filter_complex",";".join(filters),"-map",f"[base{len(layers)}]","-map","0:a:0",
              "-frames:v",str(frames),*encoder,"-threads","4","-c:a","copy","-movflags","+faststart",str(output)])


def render(id_, job, folder, plan, loop=False, audio_lane=(), gains=(1,1), curves=None, profile="mp4", audio_fx=(), layers=()):
    width, height, clips, overlays, name, compositor = plan
    try:
        curves = curves or {"video":[],"audio":[]}
        denoise,duck,loudness = audio_fx or (False,False,False)
        prores = profile == "prores"
        name = Path(name).with_suffix(".mov").name if prores else name
        video_encoder = ["-c:v","prores_ks","-profile:v","3","-pix_fmt","yuv422p10le"] if prores else [
            "-c:v","libx264","-preset","veryfast","-crf","18","-pix_fmt","yuv420p"]
        audio_encoder = ["-c:a","pcm_s24le"] if prores else ["-c:a","aac","-b:a","192k"]
        if prores:
            job["mime"] = "video/quicktime"
        total_frames = clips[-1][-1]
        parts = []
        for i, (path,audio,stream,start,length,speed,crop,stretch,*effects,first,end) in enumerate(clips):
            job.update(current=i + 1, total=len(clips), progress=round(97 * first / total_frames))
            offset = first / MP4_FPS
            duration = (end - first) / MP4_FPS
            args = [FFMPEG, "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-filter_complex_threads", "2"]
            if path is None:
                args.extend(["-f","lavfi","-i",f"color=black:s={width}x{height}:r={MP4_FPS}"])
            else:
                args.extend(["-ss",f"{start:.8f}","-i",str(path)])
            # Pad to the frame budget when source video ends before its audio.
            video = (f"[0:{stream}]trim=duration={length:.8f},setpts=(PTS-STARTPTS)/{speed:.8f},"
                     f"{video_geometry(width,height,crop,stretch,focus=effects[0] if effects else ())},"
                     f"tpad=stop_mode=clone:stop_duration={duration:.8f},fps={MP4_FPS},"
                     f"format={'yuv422p10le' if prores else 'yuv420p'}[v0]")
            filters = [video]
            count = 0
            for lo, hi, file in overlays:
                if hi <= offset or lo >= offset + duration:
                    continue
                count += 1
                args.extend(["-i", str(file)])
                filters.append(f"[v{count - 1}][{count}:v]overlay=0:0:eof_action=repeat:"
                               f"enable='gte(t,{lo-offset:.8f})*lt(t,{hi-offset:.8f})'[v{count}]")
            samples = (end-first) * (AUDIO_RATE // MP4_FPS)
            sound = effects[1] if len(effects) > 1 else (1,0,0)
            filters.append(clip_audio("a:0",length,speed,audio,samples,gains[0],denoise,sound))
            part = folder / f"clip{i:03}.mov"
            args.extend(["-filter_complex", ";".join(filters), "-map", f"[v{count}]", "-map", "[a]",
                         "-t", f"{duration:.8f}", *video_encoder,
                         "-threads", "4", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2",
                         "-video_track_timescale", "90000", str(part)])
            run(args,cwd=folder)
            parts.append(f"file '{part.name}'\nduration {duration:.9f}\n")
        job.update(progress=98)
        playlist = folder / "clips.txt"
        playlist.write_text("".join(parts), encoding="ascii")
        output = folder / (("base" if compositor else "export") + (".mov" if prores else ".mp4"))
        args = [FFMPEG, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
                "-f", "concat", "-safe", "1", "-i", str(playlist)]
        if len(clips) > 1 or loop or (audio_lane and gains[1]) or curves["video"]:
            audio_file = folder / "joined.pcm"
            smooth_joins(playlist, audio_file, [clip[-1] for clip in clips[:-1]])
            apply_audio_curve(audio_file,curves["video"],"h")
            if audio_lane and gains[1]:
                mix_audio_lane(audio_file,audio_lane,total_frames,gains[1],curves["audio"],duck)
            if loop:
                smooth_loop_edges(audio_file)
            args.extend(["-f", "s16le", "-ar", str(AUDIO_RATE), "-ac", "2", "-i", str(audio_file),
                         "-map", "0:v:0", "-map", "1:a:0"])
        if loudness:
            args += ["-af",loudness_filter(total_frames)]
        run(args + ["-c:v","copy",*audio_encoder,"-movflags","+faststart",str(output)])
        if layers:
            layered = output.with_name("layered"+output.suffix)
            render_layers(output,layered,layers,width,height,total_frames,video_encoder)
            layered.replace(output)
        for file in folder.iterdir():
            if file != output:
                file.unlink()
        if compositor:
            COMPOSITORS[id_] = FrameCompositor(width, height, total_frames, output, prores)
            job.update(state="frames", progress=0, frames=total_frames, ends=[clip[-1] for clip in clips], name=name)
        else:
            job.update(state="done", progress=100, path=output, name=name)
    except (OSError, ValueError) as exc:
        job.update(state="error", error=str(exc))
        shutil.rmtree(folder, ignore_errors=True)


def continuous_join(source):
    """Leave naturally continuous waveforms alone, including aligned periodic cuts."""
    middle = len(source) // 2
    window = min(40,middle // 2)
    for channel in range(2):
        at = middle + channel
        before = source[at-2]
        after = source[at]
        left_slope = before - source[at-4]
        right_slope = source[at+2] - after
        peak = max(abs(value) for value in source[at-window*2:at+window*2:2])
        if peak <= 3:
            continue
        expected = (left_slope + right_slope) * .5
        change = abs(after - before - expected)
        bend = abs(right_slope - left_slope)
        if change > max(7,peak*.04) or bend > max(9,peak*.065):
            return False
    return True


def blend_join(source):
    if continuous_join(source):
        return source.tobytes()
    width = len(source) // 2
    blended = array("h")
    for index in range(width):
        amount = 0.5 - 0.5 * math.cos(math.pi * index / (width - 1))
        opposite = width - index - 1
        first, second = 2 * min(index, opposite), 2 * max(index, opposite)
        for channel in range(2):
            a, b = source[first + channel], source[second + channel]
            blended.append(round(a + (b - a) * amount))
    return blended.tobytes()


def smooth_loop_edges(pcm):
    size = JOIN_SAMPLES * 4
    with pcm.open("r+b") as audio:
        start = audio.read(size)
        audio.seek(-size,os.SEEK_END)
        end = audio.read(size)
        mix = blend_join(array("h",end+start))
        audio.seek(-size,os.SEEK_END)
        audio.write(mix[:size])
        audio.seek(0)
        audio.write(mix[size:])


def smooth_joins(playlist, output, cut_frames):
    """Blend reflected audio across each join without shifting the video or beat grid."""
    frame_bytes = 4  # Stereo signed 16-bit PCM.
    width = JOIN_SAMPLES * 2
    args = [FFMPEG, "-v", "error", "-nostdin", "-f", "concat", "-safe", "1", "-i", str(playlist),
            "-map", "0:a:0", "-c:a", "pcm_s16le", "-f", "s16le", "-"]
    with spawn(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as decoder, output.open("wb") as target:
        cursor = 0
        for frame in cut_frames:
            cut = frame * (AUDIO_RATE // MP4_FPS)
            remaining = (cut - JOIN_SAMPLES - cursor) * frame_bytes
            while remaining:
                chunk = decoder.stdout.read(min(remaining, 256 * 1024))
                if not chunk:
                    raise ValueError("Audio ended before a clip transition.")
                target.write(chunk)
                remaining -= len(chunk)
            source = array("h", decoder.stdout.read(width * frame_bytes))
            if len(source) != width * 2:
                raise ValueError("Audio ended inside a clip transition.")
            target.write(blend_join(source))
            cursor = cut + JOIN_SAMPLES
        shutil.copyfileobj(decoder.stdout, target)
        if decoder.wait():
            raise ValueError("FFmpeg could not read the audio for the clip joins.")


class FrameCompositor:
    def __init__(self, width, height, count, base, prores=False):
        self.width, self.height = width, height
        self.count = count
        self.base = base
        self.output = base.with_name("export" + base.suffix)
        self.encoder = ["-c:v","prores_ks","-profile:v","3","-pix_fmt","yuv422p10le"] if prores else [
            "-c:v","libx264","-preset","veryfast","-crf","18","-pix_fmt","yuv420p"]
        self.max_frame_bytes = width*height*5 + 131072
        self.received = 0
        self.last_read = None
        self.last_write = None
        self.sent = 0
        self.lock = Lock()
        self.writer = None
        self.decoder = None
        self.error_log = None

    def stream(self, handler, index):
        with self.lock:
            if self.last_read is not None and index == self.received-1:
                data = self.last_read
            elif index != self.received or index >= self.count:
                raise ValueError("Unexpected preview frame request.")
            else:
                data = self.read_frame(index)
        handler.send_response(200)
        handler.send_header("Content-Type", "image/png")
        handler.send_header("Cache-Control", "no-store")
        handler.send_header("Content-Length", str(len(data)))
        handler.end_headers()
        handler.wfile.write(data)

    def read_frame(self, index):
        if self.decoder is None:
            self.decoder = spawn(
                [FFMPEG, "-v", "error", "-nostdin", "-threads", "3", "-i", str(self.base), "-map", "0:v:0",
                 "-an","-frames:v",str(self.count),"-c:v","png","-threads","1",
                 "-compression_level","1","-pix_fmt","rgb24","-f","image2pipe","-"],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        pipe = self.decoder.stdout
        data = bytearray(pipe.read(len(PNG_HEADER)))
        if data != PNG_HEADER:
            raise ValueError(f"The export decoder stopped at frame {index} of {self.count}.")
        while True:
            header = pipe.read(8)
            if len(header) != 8:
                raise ValueError("The export decoder returned a truncated PNG.")
            size = int.from_bytes(header[:4],"big") + 4
            if size+len(data)+8 > self.max_frame_bytes:
                raise ValueError("The export decoder returned an oversized PNG.")
            payload = pipe.read(size)
            if len(payload) != size:
                raise ValueError("The export decoder returned a truncated PNG.")
            data.extend(header)
            data.extend(payload)
            if header[4:] == b"IEND":
                break
        if index+1 == self.count:
            self.decoder.stdout.close()
            if self.decoder.wait():
                raise ValueError("The export could not decode its video frames.")
        self.received += 1
        self.last_read = data
        return data

    def write(self, source, size, index):
        with self.lock:
            retry = self.last_write == (index,size)
            if not 0 < size <= self.max_frame_bytes or (index != self.sent and not retry):
                raise ValueError("Unexpected export frame.")
            if not retry and self.sent >= self.count:
                raise ValueError("Too many frames for this export.")
            data = source.read(size)
            if len(data) != size:
                raise ValueError("The frame transfer was interrupted.")
            if not data.startswith(PNG_HEADER) or not data.endswith(PNG_END) or (
                    int.from_bytes(data[16:20],"big"),int.from_bytes(data[20:24],"big")) != (self.width,self.height):
                raise ValueError("The export frame is not a PNG of the expected size.")
            if retry:
                return
            if self.writer is None:
                self.error_log = self.base.with_name("encode.log").open("w+b")
                self.writer = spawn(
                    [FFMPEG,"-v","error","-nostdin","-y","-f","image2pipe","-c:v","png",
                     "-framerate",str(MP4_FPS),"-threads","2","-i","-",
                     "-i", str(self.base), "-map", "0:v:0", "-map", "1:a:0", *self.encoder, "-threads", "4",
                     "-c:a", "copy", "-movflags", "+faststart", str(self.output)], stdin=subprocess.PIPE,
                    stderr=self.error_log)
            self.writer.stdin.write(data)
            self.writer.stdin.flush()
            self.sent += 1
            self.last_write = index,size

    def finish(self):
        with self.lock:
            if self.sent != self.count:
                raise ValueError("Some export frames are missing.")
            self.writer.stdin.close()
            result = self.writer.wait()
            self.error_log.seek(0)
            error = self.error_log.read().decode(errors="replace")
            self.error_log.close()
            if result:
                raise ValueError(error[-1800:] or "MP4 encoding failed.")
            self.base.unlink()
            self.base.with_name("encode.log").unlink(missing_ok=True)
            return self.output

    def cancel(self):
        for process in [self.decoder, self.writer]:
            if process and process.poll() is None:
                process.kill()
                process.wait()
        if self.error_log and not self.error_log.closed:
            self.error_log.close()
        shutil.rmtree(self.base.parent, ignore_errors=True)


def save_project(job, folder, body, selected_media):
    try:
        file = folder / "project.kino"
        project_files.write(file, body, selected_media)
        job.update(state="done",path=file,name=project_files.clean_name(body.get("title",""))+".kino",
                   mime="application/octet-stream",progress=100)
    except (OSError,ValueError) as exc:
        job.update(state="error",error=str(exc))
        shutil.rmtree(folder,ignore_errors=True)


def read_upload(source, size, output):
    with output.open("wb") as target:
        while size:
            block = source.read(min(size,1024*1024))
            if not block:
                raise ValueError("The transfer was interrupted.")
            target.write(block)
            size -= len(block)


def open_project(archive, folder):
    edit, entries = project_files.extract(archive,folder)
    archive.unlink()
    new_ids, media = {}, []
    try:
        for id_, (file, name, credit) in entries.items():
            info = add_media(file,name,audio_ok=True)
            info.update(credit)
            media.append(info)
            new_ids[id_] = info["id"]
        groups = [edit.get("clips",[])]
        if isinstance(edit.get("genie"),dict):
            groups.append(edit["genie"].get("forward",[]))
        for clips in groups:
            if not isinstance(clips,list):
                raise ValueError("This project has an invalid clip list.")
            if clips:
                for clip in clips:
                    clip["asset"] = new_ids[clip["asset"]]
                validate({"clips":clips,"size":edit["size"],"overlays":[]},folder)
                for clip in clips:
                    clip.update(start=float(clip["start"]),end=float(clip["end"]),speed=float(clip["speed"]),
                                crop=[float(edge) for edge in clip["crop"]])
        lane = edit.get("audioClips",[])
        if not isinstance(lane,list):
            raise ValueError("This project has an invalid Audio lane.")
        for clip in lane:
            clip["asset"] = new_ids[clip["asset"]]
        validate_audio_lane(lane)
        layers = edit.get("videoLayers",[])
        if not isinstance(layers,list) or len(layers) > 32:
            raise ValueError("The project has an invalid overlay lane.")
        for layer in layers:
            layer["asset"] = new_ids[layer["asset"]]
        validate_layers(edit,TIMELINE_MAX_SECONDS)
        for overlay in edit.get("overlays",[]):
            if overlay.get("sticker"):
                overlay["sticker"] = new_ids[overlay["sticker"]]
        edit["automation"] = validate_automation(edit)
        for clip in lane:
            clip.update(at=float(clip["at"]),start=float(clip["start"]),end=float(clip["end"]),speed=1)
        return {"project":edit,"media":media}
    except Exception:
        for item in media:
            MEDIA.pop(item["id"],None)
        raise


def download_youtube(job, result, folder, cookie_file=None):
    downloader = ROOT / "downloader" / "yt-dlp.exe"
    deno = downloader.with_name("deno.exe")
    downloader_path = str(downloader) if downloader.is_file() else executable("yt-dlp")
    deno_path = str(deno) if deno.is_file() else (executable("deno") if os.name != "nt" else None)
    if not downloader_path:
        raise ValueError("KinoCut’s YouTube downloader is missing. Reopen the bundled KinoCut executable.")
    video = excavator.youtube_link(result["page"])
    if not video:
        raise ValueError("This result does not point to a YouTube video.")
    args = [downloader_path, "--ignore-config", "--no-playlist", "--no-simulate", "--newline",
            "--progress", "--progress-template", "download:kc:%(progress._percent_str)s",
            "--print", "after_move:kctitle:%(title)j", "--encoding", "utf-8",
            "--socket-timeout", "15", "--retries", "3", "--max-filesize", "2G",
            "--match-filter", "!is_live", "--ffmpeg-location", FFMPEG,
            "-f", "bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b",
            "-S", "res:1080,vcodec:h264,acodec:aac", "--merge-output-format", "mp4",
            "--remux-video", "mp4", "-o", "media.%(ext)s"]
    if deno_path:
        args.extend(["--no-plugin-dirs", "--js-runtimes", f"deno:{deno_path}"])
    if cookie_file:
        args.extend(["--cookies", str(cookie_file)])
    args.extend(["--", "https://www.youtube.com/watch?v=" + video])
    title = result["title"]
    error = ""
    env = {**os.environ, "PYINSTALLER_RESET_ENVIRONMENT": "1"}
    with spawn(args, cwd=folder, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
               stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace") as process:
        for line in process.stdout:
            line = line.strip()
            if progress := re.fullmatch(r"kc:\s*(\d+(?:\.\d+)?)%", line):
                job["progress"] = max(job["progress"], min(95, int(float(progress[1]))))
            elif line.startswith("kctitle:"):
                title = json.loads(line.removeprefix("kctitle:")) or title
            elif line.startswith("ERROR:"):
                error = line.removeprefix("ERROR:").strip()
        if process.wait():
            if any(message in error.casefold() for message in
                   ("sign in to confirm", "sign in to verify", "account cookies are no longer valid")):
                message = ("YouTube rejected that session. Sign in again and export a fresh cookies file."
                           if cookie_file else "YouTube requires sign-in before this video can be imported.")
                raise excavator.YouTubeSignInRequired(message)
            raise ValueError(error or "YouTube download failed.")
    file = folder / "media.mp4"
    if not file.is_file() or not 0 < file.stat().st_size <= excavator.MAX_IMPORT:
        raise ValueError("YouTube did not return an importable MP4 within KinoCut’s 2 GB limit.")
    return file, title


def excavate_video(job, result, folder, cookies=None):
    try:
        if result["provider"] == "YouTube":
            if cookies:
                cookie_file = folder / "youtube-session.txt"
                try:
                    cookie_file.write_bytes(cookies)
                    file, title = download_youtube(job, result, folder, cookie_file)
                finally:
                    cookie_file.unlink(missing_ok=True)
            else:
                file, title = download_youtube(job, result, folder)
        else:
            file = excavator.download(excavator.resolve(result), folder, job)
            title = result["title"]
        name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", title).strip(". ")[:120] or "Video"
        if not name.lower().endswith(file.suffix):
            name += file.suffix
        media = add_media(file, name)
        media.update(source=result["page"], license=result["license"], credit=result["credit"])
        job.update(state="done",media=media,progress=100)
    except excavator.YouTubeSignInRequired as exc:
        job.update(state="error", error=str(exc), youtubeSignIn=True)
        shutil.rmtree(folder, ignore_errors=True)
    except excavator.RateLimited as exc:
        job.update(state="error",error=str(exc),retryAfter=exc.seconds)
        shutil.rmtree(folder,ignore_errors=True)
    except (ValueError,OSError,HTTPException) as exc:
        job.update(state="error",error=str(exc))
        shutil.rmtree(folder,ignore_errors=True)


def preview(job, media_id, output):
    path, _, stream, _ = MEDIA[media_id]
    try:
        run([FFMPEG, "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-threads", "4",
             "-i", str(path), "-map", f"0:{stream}", "-an", "-filter_threads", "2",
             "-vf", "scale='min(640,iw)':'min(640,ih)':flags=fast_bilinear:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1",
             "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-crf", "24",
             "-threads", "4", "-g", "30", "-movflags", "+faststart", str(output)])
        PREVIEW[media_id] = output
        job.update(state="done")
    except (ValueError, OSError) as exc:
        job.update(state="error", error=str(exc))
        output.unlink(missing_ok=True)
        with PREVIEW_LOCK:
            PREVIEW_JOBS.pop(media_id, None)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def response(self, status, data):
        payload = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def serve(self, path, kind, filename=None, ranges=False):
        size = path.stat().st_size
        first, last, status = 0, size - 1, 200
        requested = self.headers.get("Range")
        if ranges and requested:
            match = re.fullmatch(r"bytes=(\d*)-(\d*)", requested)
            if match and any(match.groups()):
                a, b = match.groups()
                if a:
                    first = int(a)
                    last = min(int(b), last) if b else last
                else:
                    first = max(size - int(b), 0)
                status = 206
            if status != 206 or first > last:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
        length = last - first + 1
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(length))
        if ranges:
            self.send_header("Accept-Ranges", "bytes")
        if status == 206:
            self.send_header("Content-Range", f"bytes {first}-{last}/{size}")
        if filename:
            from urllib.parse import quote
            self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{quote(filename)}")
        self.end_headers()
        with path.open("rb") as file:
            file.seek(first)
            while length:
                buf = file.read(min(length, 256 * 1024))
                if not buf:
                    break
                self.wfile.write(buf)
                length -= len(buf)

    def local_request(self):
        if self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}":
            return False
        if LOCAL_ACCESS_COOKIE is None:
            return True
        try:
            cookie = SimpleCookie(self.headers.get("Cookie", "")).get("KinoCutSession")
        except CookieError:
            return False
        return cookie is not None and secrets.compare_digest(cookie.value.encode(), LOCAL_ACCESS_COOKIE.encode())

    def do_GET(self):
        if not self.local_request():
            self.response(403, {"error": "Use the local KinoCut address."})
            return
        path = urlsplit(self.path).path
        try:
            if path == "/api/session":
                self.response(200, dict(token=TOKEN, media=[info for key,(_,info,_,_) in list(MEDIA.items()) if key not in REMOVED_MEDIA],
                                        youtubeKeySaved=bool(youtube_key.load()),fxPresets=fx_presets(),macPocketRelay=MAC_RELAY is not None))
            elif path.startswith("/api/jobs/"):
                job = JOBS[path.split("/")[-1]]
                self.response(200, {key: val for key, val in job.copy().items() if key != "path"})
            elif path.startswith("/api/native-file/") and (ROOT/"window"/"KinoCutNative.exe").is_file():
                if not self.local_request() or self.headers.get("X-Editor-Token") != TOKEN:
                    self.response(403,{"error":"Reload the editor and try again."})
                    return
                _,_,_,kind,id_ = path.split("/")
                if kind == "media":
                    file = PREVIEW.get(id_) or MEDIA[id_][0]
                elif kind in ("audio","download"):
                    job = JOBS[id_]
                    if job.get("state") != "done" or (kind == "audio" and job.get("kind") != "audition"):
                        raise KeyError(id_)
                    file = job["path"]
                else:
                    raise KeyError(kind)
                self.response(200,{"path":str(file.resolve())})
            elif path.startswith("/api/frames/"):
                if not self.local_request() or self.headers.get("X-Editor-Token") != TOKEN:
                    self.response(403, {"error": "Reload the editor and try again."})
                    return
                COMPOSITORS[path.split("/")[-1]].stream(self,int(self.headers.get("X-Frame",-1)))
            elif path.startswith("/api/excavator/thumb/"):
                id_ = path.split("/")[-1]
                hit = EXCAVATION_RESULTS[id_]
                if id_ not in THUMBNAILS:
                    mime,image = excavator.thumbnail_bytes(hit)
                    if len(image) > 1024*1024:
                        raise ValueError("This thumbnail is too large.")
                    if len(THUMBNAILS) >= 64:
                        THUMBNAILS.pop(next(iter(THUMBNAILS),None),None)
                    THUMBNAILS[id_] = mime,image
                mime,image = THUMBNAILS[id_]
                self.send_response(200)
                self.send_header("Content-Type",mime)
                self.send_header("Content-Length",str(len(image)))
                self.send_header("Cache-Control","private, max-age=600")
                self.end_headers()
                self.wfile.write(image)
            elif path.startswith("/genie-preview/"):
                job = JOBS[path.split("/")[-1]]
                if job.get("kind") != "genie-preview":
                    raise KeyError(path)
                self.serve(job["path"], "video/mp4", ranges=True)
            elif path.startswith("/audio/"):
                job = JOBS[path.split("/")[-1]]
                if job.get("kind") != "audition":
                    raise KeyError(path)
                self.serve(job["path"], "audio/wav", ranges=True)
            elif path.startswith("/media/"):
                id_ = path.split("/")[-1]
                file, _, _, _ = MEDIA[id_]
                file = PREVIEW.get(id_, file)
                self.serve(file, mimetypes.guess_type(str(file))[0] or "video/mp4", ranges=True)
            elif path.startswith("/timeline-art/"):
                _,_,kind,asset = path.split("/")
                if kind not in ("strip","wave") or asset not in MEDIA:
                    raise ValueError("Timeline artwork is unavailable.")
                file = timeline_art(self.server.workspace,asset,kind == "wave")
                self.serve(file,"image/png" if kind == "wave" else "image/jpeg")
            elif path.startswith("/api/rendered-preview/"):
                job = JOBS[path.split("/")[-1]]
                if job.get("state") != "done" or not job.get("previewCache"):
                    raise ValueError("Preview is not ready.")
                self.serve(job["path"],"video/mp4",ranges=True)
            elif path.startswith("/download/"):
                job = JOBS[path.split("/")[-1]]
                self.serve(job["path"], job.get("mime","video/mp4"), filename=job["name"], ranges=True)
            else:
                static = {"/": "index.html", "/preview-window":"preview-window.html", "/editor.css": "editor.css", "/editor.js": "editor.js",
                          "/kinocut.png": "kinocut.png", "/grain.png": "grain.png", "/sequence-genie.js": "sequence-genie.js",
                          "/audition.js": "audition.js", "/excavator.js": "excavator.js", "/projects.js": "projects.js",
                          "/phone.js": "phone.js"}
                if re.fullmatch(r"/loom-(variants|extra|rack|organic|transitions|editor)\.js", path):
                    name = path[1:]
                elif re.fullmatch(r"/type-fonts/(catalog\.css|[0-9a-f]+\.woff2)", path):
                    name = path[1:]
                else:
                    name = static[path]
                self.serve(ROOT / name, mimetypes.guess_type(name)[0])
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except (KeyError, FileNotFoundError):
            self.response(404, {"error": "File or job not found."})
        except (ValueError,OSError,HTTPException) as exc:
            self.response(400, {"error":str(exc)})

    def do_POST(self):
        if not self.local_request() or self.headers.get("X-Editor-Token") != TOKEN:
            self.response(403, {"error": "Reload the editor and try again."})
            return
        path = urlsplit(self.path).path
        try:
            size = int(self.headers.get("Content-Length", 0))
            if path == "/api/media":
                if not 0 < size <= 30 * 1024**3:
                    raise ValueError("Each imported video must be under 30 GB.")
                name = Path(unquote(self.headers.get("X-Media-Name", "Media"))).name
                suffix = re.sub(r"[^.A-Za-z0-9]", "", Path(name).suffix[:12])
                file = self.server.workspace / (secrets.token_hex(12) + suffix)
                try:
                    read_upload(self.rfile,size,file)
                    self.response(201, add_media(file,name,audio_ok=True))
                except (ValueError, OSError):
                    file.unlink(missing_ok=True)
                    raise
            elif path.startswith("/api/media/remove/"):
                id_ = path.rsplit("/",1)[-1]
                file,info,_,_ = MEDIA[id_]
                if info.get("pinned") or info.get("library"):
                    marker = library_removal_marker(file)
                    marker.parent.mkdir(parents=True,exist_ok=True)
                    marker.touch()
                REMOVED_MEDIA.add(id_)
                self.response(200,{"removed":True})
            elif path == "/api/pocket-relay" and MAC_RELAY is not None:
                if not 0 < size <= 8192:
                    raise ValueError("Invalid Pocket Relay request.")
                body = json.loads(self.rfile.read(size))
                action = body.get("type")
                if action == "phoneDiscover":
                    result = MAC_RELAY.discover()
                elif action == "pairCode":
                    result = MAC_RELAY.start_pair(body.get("index"))
                elif action == "phoneApprovePair":
                    result = MAC_RELAY.finish_pair()
                elif action == "phoneConnect":
                    result = MAC_RELAY.manual(body.get("link",""))
                elif action in ("phoneList","phoneQueue"):
                    result = MAC_RELAY.list("queue" if action == "phoneQueue" else str(body.get("id","")))
                elif action == "phoneAcknowledge":
                    MAC_RELAY.acknowledge(str(body.get("id","")))
                    result = None
                elif action == "phoneImport":
                    result = MAC_RELAY.pull(str(body.get("id","")),self.server.workspace)
                elif action == "phoneCancel":
                    MAC_RELAY.cancel.set()
                    result = None
                elif action == "phoneDisconnect":
                    MAC_RELAY.cancel.set()
                    MAC_RELAY.connected = None
                    MAC_RELAY.entries.clear()
                    result = None
                else:
                    raise ValueError("Unknown Pocket Relay action.")
                self.response(200,{"result":result})
            elif path.startswith("/api/phone/import/"):
                id_ = path.rsplit("/",1)[-1]
                if not re.fullmatch(r"[0-9a-f]{32}",id_):
                    raise ValueError("This phone transfer is invalid.")
                with PHONE_IMPORT_LOCK:
                    info = PHONE_IMPORTS.get(id_)
                    if info is None:
                        folder = self.server.workspace / ("phone-" + id_)
                        files = list(folder.iterdir())
                        if len(files) != 1 or not files[0].is_file() or files[0].is_symlink():
                            raise ValueError("The phone transfer is incomplete.")
                        file = files[0]
                        try:
                            info = add_media(file,file.name)
                        except (ValueError,OSError):
                            file.unlink(missing_ok=True)
                            folder.rmdir()
                            raise
                        PHONE_IMPORTS[id_] = info
                self.response(201,info)
            elif path == "/api/fx-presets":
                if not 0 < size <= 5 * 1024**2:
                    raise ValueError("The preset is too large.")
                body = json.loads(self.rfile.read(size))
                self.response(200,{"presets":save_fx_preset(body.get("name"),body.get("settings"))})
            elif path == "/api/project/save":
                if not 0 < size <= EDIT_REQUEST_BYTES:
                    raise ValueError("The edit information is too large to save.")
                body = json.loads(self.rfile.read(size))
                ids = body.pop("assets")
                if not isinstance(ids,list) or len(ids) > 512:
                    raise ValueError("Use up to 512 media files per project.")
                sources = {id_:MEDIA[id_] for id_ in ids}
                if sum(source[0].stat().st_size for source in sources.values()) > project_files.MAX_PROJECT:
                    raise ValueError("The portable project exceeds 30 GB.")
                id_ = secrets.token_hex(12)
                folder = self.server.workspace / ("project-" + id_)
                folder.mkdir()
                job = JOBS[id_] = dict(state="rendering",progress=0)
                Thread(target=save_project,args=(job,folder,body,sources),daemon=True).start()
                self.response(202,{"id":id_})
            elif path == "/api/project/open":
                if not 0 < size <= project_files.MAX_PROJECT:
                    raise ValueError("The portable project exceeds 30 GB.")
                folder = self.server.workspace / ("open-" + secrets.token_hex(12))
                folder.mkdir()
                archive = folder / "opening.kino"
                try:
                    read_upload(self.rfile,size,archive)
                    result = open_project(archive,folder)
                except Exception:
                    shutil.rmtree(folder,ignore_errors=True)
                    raise
                self.response(200,result)
            elif path == "/api/excavator/youtube-key":
                if not 0 < size <= 512:
                    raise ValueError("Enter your YouTube Data API key.")
                key = json.loads(self.rfile.read(size))["key"]
                excavator.validate_youtube_key(key)
                youtube_key.save(key)
                self.response(200, {"saved":True})
            elif path == "/api/excavator/search":
                if not 0 < size < 8000:
                    raise ValueError("Enter a search or a public HTTPS address.")
                body = json.loads(self.rfile.read(size))
                query = str(body.get("query","")).strip()
                provider = body.get("provider","all")
                if not query:
                    raise ValueError("Enter a search or a public HTTPS address.")
                video = excavator.youtube_link(query)
                if video:
                    hits = [excavator.item("YouTube video", "YouTube", "https://www.youtube.com/watch?v=" + video,
                                           thumbnail=f"https://i.ytimg.com/vi/{video}/mqdefault.jpg")]
                    notes = []
                elif provider == "youtube":
                    hits, notes = excavator.youtube(query, youtube_key.load()), []
                elif query.startswith("https://") or provider == "page":
                    hits, notes = excavator.scan_site(query,body.get("follow") is True)
                else:
                    hits, notes = excavator.search(query[:200],provider)
                for hit in hits:
                    hit["id"] = secrets.token_hex(12)
                    EXCAVATION_RESULTS[hit["id"]] = hit
                self.response(200,{"items":hits,"notes":notes})
            elif path.startswith("/api/excavator/details/"):
                hit = EXCAVATION_RESULTS[path.split("/")[-1]]
                if not hit["duration"]:
                    hit["duration"] = excavator.media_duration(hit)
                self.response(200,{"duration":hit["duration"]})
            elif path.startswith("/api/excavator/import/"):
                result = EXCAVATION_RESULTS[path.split("/")[-1]]
                cookies = None
                if size:
                    if result["provider"] != "YouTube" or not 0 < size <= excavator.MAX_YOUTUBE_COOKIES:
                        raise ValueError("Choose a YouTube cookies file under 128 KB.")
                    cookies = excavator.youtube_cookies(self.rfile.read(size))
                id_ = secrets.token_hex(12)
                folder = self.server.workspace / ("excavator-" + id_)
                folder.mkdir()
                job = JOBS[id_] = dict(state="rendering",progress=0)
                Thread(target=excavate_video,args=(job,result,folder,cookies),daemon=True).start()
                self.response(202,{"id":id_})
            elif path.startswith("/api/preview/"):
                media_id = path.split("/")[-1]
                file, info, _, codec = MEDIA[media_id]
                native = codec == "h264" and file.suffix.lower() in (".mp4",".m4v") and max(info["width"],info["height"]) <= 1920
                if media_id in PREVIEW or native:
                    self.response(200, {})
                    return
                with PREVIEW_LOCK:
                    id_ = PREVIEW_JOBS.get(media_id)
                    if not id_:
                        id_ = PREVIEW_JOBS[media_id] = secrets.token_hex(12)
                        job = JOBS[id_] = dict(state="rendering")
                        output = self.server.workspace / (media_id + "-preview.mp4")
                        Thread(target=preview, args=(job, media_id, output), daemon=True).start()
                self.response(202, {"id": id_})
            elif path.startswith("/api/library/"):
                job = JOBS[path.split("/")[-1]]
                if job["state"] != "done":
                    raise ValueError("The resample is still rendering.")
                with LIBRARY_LOCK:
                    if "media" not in job:
                        job["media"] = keep_resample(job)
                    result = job["media"]
                self.response(200, result)
            elif path.startswith("/api/composite/"):
                _, _, _, id_, action = path.split("/")
                if action == "finish" and JOBS[id_]["state"] == "done":
                    self.response(200,{})
                    return
                compositor = COMPOSITORS[id_]
                if action == "write":
                    compositor.write(self.rfile, size, int(self.headers.get("X-Frame", -1)))
                    self.response(200, {})
                elif action == "finish":
                    output = compositor.finish()
                    COMPOSITORS.pop(id_, None)
                    JOBS[id_].update(state="done", progress=100, path=output)
                    self.response(200, {})
                elif action == "cancel":
                    COMPOSITORS.pop(id_, None)
                    compositor.cancel()
                    JOBS[id_].update(state="error", error="Export cancelled.")
                    self.response(200, {})
                else:
                    self.response(404, {"error": "Unknown export action."})
            elif path == "/api/genie-preview":
                if not 0 < size <= 120000:
                    raise ValueError("The preview is too large.")
                body = json.loads(self.rfile.read(size))
                id_ = secrets.token_hex(12)
                folder = self.server.workspace / ("visual-" + id_)
                folder.mkdir()
                try:
                    w,h,clips,_,_,_ = validate({**body,"overlays":[]},folder,max_clips=254)
                except Exception:
                    folder.rmdir()
                    raise
                job = JOBS[id_] = dict(state="rendering",kind="genie-preview",progress=0)
                Thread(target=render_genie_preview,args=(job,folder,w,h,clips),daemon=True).start()
                self.response(202,{"id":id_})
            elif path == "/api/audio-preview":
                if not 0 < size <= EDIT_REQUEST_BYTES:
                    raise ValueError("The audition is too large.")
                body = json.loads(self.rfile.read(size))
                device = body.get("device") or {}
                rate = int(number(device.get("rate",AUDIO_RATE),8000,384000))
                channels = int(number(device.get("channels",2),1,64))
                codec = device.get("codec","pcm_s16le")
                if codec not in {"pcm_u8","pcm_s16le","pcm_s24le","pcm_s32le","pcm_f32le","pcm_f64le"}:
                    raise ValueError("The audio output format is unsupported.")
                id_ = secrets.token_hex(12)
                folder = self.server.workspace / ("audition-" + id_)
                folder.mkdir()
                try:
                    lane = validate_audio_lane(body.get("audioClips",[]))
                    gains = track_gains(body)
                    curves = validate_automation(body)
                    w,h,clips,_,_,_ = validate({"size":[720,1280],"overlays":[],"clips":body["clips"]},folder,bool(lane))
                    extend_video_to_audio(clips,lane,w,h)
                except Exception:
                    folder.rmdir()
                    raise
                job = JOBS[id_] = dict(state="rendering", kind="audition")
                Thread(target=render_audio_preview,args=(job,folder,clips,body.get("loop") is True,(rate,channels,codec),lane,gains,curves),daemon=True).start()
                self.response(202, {"id":id_})
            elif path.startswith("/api/discard-preview/"):
                id_ = path.split("/")[-1]
                job = JOBS[id_]
                if not job.get("previewCache") or job["state"] not in ("done","frames"):
                    raise ValueError("Preview is not ready.")
                compositor = COMPOSITORS.pop(id_,None)
                if compositor:
                    compositor.cancel()
                elif "path" in job:
                    shutil.rmtree(job["path"].parent,ignore_errors=True)
                JOBS.pop(id_,None)
                self.response(200,{})
            elif path == "/api/phone-remote/start":
                self.response(200,{"link":PHONE_REMOTE.start()})
            elif path == "/api/phone-remote/stop":
                PHONE_REMOTE.stop()
                self.response(200,{})
            elif path == "/api/phone-remote/drain":
                self.response(200,{"commands":PHONE_REMOTE.drain()})
            elif path in ("/api/analyze-clip","/api/transcribe","/api/beats","/api/track"):
                if not 0 < size <= 4096:
                    raise ValueError("Invalid clip analysis request.")
                body = json.loads(self.rfile.read(size))
                file, media, stream, _ = MEDIA[body["asset"]]
                mode = body.get("mode","transcript")
                if path == "/api/track":
                    if media["kind"] != "video":
                        raise ValueError("Choose a video frame to track.")
                    start = number(body["start"],0,media["duration"])
                    end = number(body["end"],start,media["duration"])
                    if end-start < .04:
                        raise ValueError("Move the playhead earlier so there is video left to track.")
                    face = body.get("face") is True
                    overlay = body.get("overlay") is True
                    x,y = (.5,.5) if face else (number(body["x"],0,1),number(body["y"],0,1))
                    id_ = secrets.token_hex(12)
                    job = dict(state="rendering",message="Reading video…",progress=None)
                    args = (job,file,stream,start,end-start,media["height"] > media["width"],face,overlay,x,y)
                    if body.get("background") is True:
                        JOBS[id_] = job
                        Thread(target=track_clip_job,args=args,daemon=True).start()
                        self.response(202,{"id":id_})
                    else:
                        track_clip_job(*args)
                        if job["state"] == "error":
                            raise ValueError(job["error"])
                        self.response(200,{"points":job["points"],"partial":job["partial"]})
                    return
                if path == "/api/beats":
                    if not media["audio"]:
                        raise ValueError("Choose a clip with source audio.")
                    start = number(body["start"],0,media["duration"])
                    end = number(body["end"],start,media["duration"])
                    self.response(200,{"points":detect_beats(file,start,min(600,end-start))})
                    return
                if path == "/api/transcribe":
                    if not media["audio"]:
                        raise ValueError("Choose a clip with source audio.")
                    start = number(body["start"],0,media["duration"])
                    end = number(body["end"],start,media["duration"])
                    id_ = secrets.token_hex(12)
                    folder = self.server.workspace / ("speech-" + id_)
                    folder.mkdir()
                    job = JOBS[id_] = dict(state="rendering",message="Preparing audio…",progress=None)
                    Thread(target=transcribe_clip,args=(job,folder,file,start,end-start),daemon=True).start()
                    self.response(202,{"id":id_})
                    return
                if media["kind"] != "video" or mode not in ("scenes","silence"):
                    raise ValueError("Choose a video clip to analyze.")
                if mode == "silence" and not media["audio"]:
                    raise ValueError("This clip has no source audio.")
                start = number(body["start"],0,media["duration"])
                end = number(body["end"],start,media["duration"])
                threshold = number(body["threshold"],.1,3)
                self.response(200,{"points":analyze_clip(file,stream,start,end-start,mode,threshold)})
            elif path == "/api/rnnoise-model":
                if not 0 < size <= 4*1024**2:
                    raise ValueError("Select a .rnnn model under 4 MB.")
                data = self.rfile.read(size)
                if not data.startswith(b"rnnoise-nu model file version "):
                    raise ValueError("KinoCut needs an FFmpeg-compatible .rnnn model.")
                (self.server.workspace/"rnnoise-model.rnnn").write_bytes(data)
                self.response(200,{})
            elif path == "/api/export":
                if not 0 < size <= 96 * 1024**2:
                    raise ValueError("The export exceeds the text-overlay size limit.")
                body = json.loads(self.rfile.read(size))
                profile = body.get("profile","mp4")
                if profile not in ("mp4","prores","wav"):
                    raise ValueError("Choose a supported export format.")
                effects = body.get("audioEffects",{})
                if not isinstance(effects,dict):
                    raise ValueError("Invalid export audio settings.")
                audio_fx = tuple(effects.get(key) is True for key in ("denoise","duck","loudness"))
                id_ = secrets.token_hex(12)
                folder = self.server.workspace / id_
                folder.mkdir()
                try:
                    if effects.get("denoise") is True and effects.get("rnnoise") is True:
                        model = self.server.workspace/"rnnoise-model.rnnn"
                        if not model.is_file():
                            raise ValueError("Select an RNNoise model in the export dialog.")
                        shutil.copyfile(model,folder/"denoise.rnnn")
                        audio_fx = ("rnnoise",*audio_fx[1:])
                    lane = validate_audio_lane(body.get("audioClips",[]))
                    gains = track_gains(body)
                    curves = validate_automation(body)
                    plan = validate(body,folder,bool(lane))
                    extend_video_to_audio(plan[2],lane,plan[0],plan[1])
                    layers = validate_layers(body,plan[2][-1][-1]/MP4_FPS) if profile != "wav" else []
                except Exception:
                    shutil.rmtree(folder, ignore_errors=True)
                    raise
                job = JOBS[id_] = dict(state="rendering", progress=0)
                if body.get("previewCache") is True:
                    job["previewCache"] = True
                if profile == "wav":
                    job.update(name=Path(plan[4]).with_suffix(".wav").name,mime="audio/wav")
                    target = render_audio_preview
                    args = (job,folder,plan[2],False,(AUDIO_RATE,2,"pcm_s24le"),lane,gains,curves,audio_fx)
                else:
                    target = render
                    args = (id_,job,folder,plan,body.get("loop") is True,lane,gains,curves,profile,audio_fx,layers)
                Thread(target=target,args=args,daemon=True).start()
                self.response(202, {"id": id_})
            else:
                self.response(404, {"error": "Unknown endpoint."})
        except (ValueError, TypeError, KeyError, OSError, HTTPException) as exc:
            self.response(400, {"error": str(exc)})


def main(window_host=None):
    global CHILD_JOB
    if not FFMPEG or not FFPROBE:
        sys.exit("Install FFmpeg and add ffmpeg and ffprobe to PATH.")
    if os.name == "nt":
        from windows_job import Job
        CHILD_JOB = Job()
    with tempfile.TemporaryDirectory(prefix="kinocut-", ignore_cleanup_errors=True) as workspace:
        port = int(os.environ.get("CUTROOM_PORT", "0"))
        with ThreadingHTTPServer(("127.0.0.1", port), Handler) as server:
            server.workspace = Path(workspace)
            try:
                source = Path.home() / "Downloads" / "Nectarlink" / "20261123_132834.mp4"
                if source.is_file() and not library_removal_marker(source).exists():
                    try:
                        add_media(source, "Sequence Genie footage.mp4", pinned=True)
                    except ValueError:
                        pass
                for resample in sorted(library_folder().glob("*/*.mp4"), key=lambda file: file.name.casefold()):
                    if library_removal_marker(resample).exists():
                        continue
                    try:
                        add_media(resample, resample.name)["library"] = True
                    except (OSError, ValueError):
                        continue
                if "--import-media" in sys.argv:
                    for filename in sys.argv[sys.argv.index("--import-media")+1:]:
                        path = Path(filename).resolve()
                        if path.is_file():
                            try:
                                add_media(path,path.name,pinned=True,audio_ok=True)
                            except (OSError, ValueError) as error:
                                logging.getLogger(__name__).warning("Could not import %s: %s",path.name,error)
                url = f"http://127.0.0.1:{server.server_port}/"
                if sys.stdout:
                    print(f"KinoCut is running at {url}", flush=True)
                if window_host:
                    Thread(target=server.serve_forever,daemon=True).start()
                    try:
                        window_host(url)
                    finally:
                        server.shutdown()
                    return
                if "--no-browser" not in sys.argv:
                    if getattr(sys, "frozen", False) and os.name == "nt":
                        launch_window(server, url)
                    else:
                        webbrowser.open(url)
                server.serve_forever(poll_interval=.1)
            except KeyboardInterrupt:
                pass
            finally:
                PHONE_REMOTE.stop()
                stop_children()
                for compositor in list(COMPOSITORS.values()):
                    compositor.cancel()


def launch_window(server, url):
    import ctypes
    ctypes.windll.kernel32.SetDllDirectoryW(None)
    helper = ROOT / "window" / "KinoCutNative.exe"
    if not helper.is_file():
        helper = ROOT / "window" / "KinoCutWindow.exe"
    window = spawn([str(helper), url, str(server.workspace / "browser")], cwd=server.workspace,
                   stdin=subprocess.PIPE)
    # The window starts after the process is attached to the job.
    with window.stdin as gate:
        gate.write(b"start\n")

    def monitor():
        window.wait()
        server.shutdown()

    Thread(target=monitor, daemon=True).start()


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, SystemExit) as error:
        if os.name == "nt" and getattr(sys, "frozen", False) and "--no-browser" not in sys.argv:
            import ctypes
            ctypes.windll.user32.MessageBoxW(None, str(error), "KinoCut", 16)
        else:
            raise
