"use strict";

const $ = id => document.getElementById(id);
const canvas = $("preview");
const ctx = canvas.getContext("2d");
const previewFx = createLoomProcessor(ctx,false,true);
const video = document.createElement("video");
video.preload = "auto";
video.muted = true;
video.playsInline = true;
const previewFrame = document.createElement("canvas");
const previewFrameContext = previewFrame.getContext("2d",{alpha:false});
let previewFrameAsset = null;
let previewFrameVersion = 0;
let auditionRunning = false;
let playbackPaintRequest = null;
let lastPlaybackPaint = -Infinity;

function schedulePlaybackPaint() {
  if (playbackPaintRequest !== null) return;
  playbackPaintRequest = requestAnimationFrame(now => {
    playbackPaintRequest = null;
    if (!playing || now-lastPlaybackPaint < 1000/60) return;
    lastPlaybackPaint = now;
    clocks();
    paint();
  });
}
let detachedWindow = null, detachedSource = null, detachedSurface = null;

function paintDetached(source) {
  if (!detachedWindow || detachedWindow.closed || !detachedSurface || source !== detachedSource) return;
  if (detachedSurface.width !== source.width) detachedSurface.width = source.width;
  if (detachedSurface.height !== source.height) detachedSurface.height = source.height;
  detachedSurface.getContext("2d",{alpha:false}).drawImage(source,0,0);
}

window.addEventListener("message",event => {
  if (event.origin !== location.origin || event.source !== detachedWindow || event.data !== "kinocut-preview-ready") return;
  detachedSurface = detachedWindow.document.getElementById("previewScreen");
  paintDetached(detachedSource);
});
nativeAudio?.addEventListener("message",event => {
  if (event.data.type !== "previewWindowError") return;
  detachedWindow = detachedSurface = null;
  $("editStatus").textContent = "Could not open the second monitor preview.";
});
for (const button of document.querySelectorAll("[data-detach]")) {
  button.onclick = () => {
    detachedSource = $(button.dataset.detach);
    if (!detachedWindow || detachedWindow.closed) {
      detachedSurface = null;
      detachedWindow = window.open("/preview-window","kinocut-preview","popup");
    } else {
      paintDetached(detachedSource);
      detachedWindow.focus();
    }
  };
}
for (const button of document.querySelectorAll("[data-fullscreen]")) {
  const stage = $(button.dataset.fullscreen).parentElement;
  button.onclick = () => {
    stage.requestFullscreen().catch(() => { $("editStatus").textContent = "Could not open fullscreen preview."; });
  };
  stage.querySelector(".exit-fullscreen").onclick = () => document.exitFullscreen();
  stage.addEventListener("keydown",event => {
    if (document.fullscreenElement !== stage || event.code !== "Space" || event.repeat || event.target.matches("button")) return;
    event.preventDefault();
    if (button.dataset.fullscreen === "preview") setPlaying(!playing);
    else if (geniePlaying) pauseGenie();
    else playGenie(0);
  });
}

const media = new Map();
const clips = [];
const audioClips = [];
const videoLayers = [];
const trackMix = {video:{volume:100,muted:false},audio:{volume:100,muted:false}};
const automation = {video:[],audio:[],text:[]};
const automationFollow = {video:"",audio:"",text:""};
const overlays = [];
const clipDragType = "application/x-cutroom-clip";
const audioDragType = "application/x-kinocut-audio";
const audioClipDragType = "application/x-kinocut-audio-clip";
const textDragType = "application/x-kinocut-text";
const stickerDragType = "application/x-kinocut-sticker";
let draggedMedia = null;
let movingAudio = null;
let movingText = null;
let movingVideo = null;
const videoReorderType = "application/x-kinocut-reorder";
let selected = null;
let time = 0;
let playing = false;
let editRevision = 0, cachedPreview = null;
let active = null;
let requestSeek = null;
let drag = null;
let trim = null;
let timelineZoom = 1;
const timelineViewport = $("timelineViewport");
let token = "";
let serial = 0;
const undoHistory = [], redoHistory = [];
const markers = [];
let clipClipboard = null, shuttle = 0, shuttleTimer = null;
let undoControl = null;
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const length = clip => (clip.end - clip.start) / clip.speed;
let cropClip = null, cropDrag = null;
const fullFrame = [0,0,0,0];
let trackingTarget = null;
const sliderSpeed = value => Math.round(.1 * 80 ** (value / 1000) * 100) / 100;
const sliderPosition = speed => Math.round(1000 * Math.log(speed / .1) / Math.log(80));
const videoDuration = () => clips.reduce((total, clip) => total + length(clip), 0);
const audioEnd = clip => clip.at + length(clip);
const duration = () => audioClips.reduce((total,clip) => Math.max(total,audioEnd(clip)),videoDuration());
const mixLevels = () => ({video:trackMix.video.muted ? 0 : trackMix.video.volume/100,
  audio:trackMix.audio.muted ? 0 : trackMix.audio.volume/100});
const base = clip => clips.slice(0, clips.indexOf(clip)).reduce((total, item) => total + length(item), 0);
const stamp = t => {
  const ms = Math.round(t * 1000);
  return Math.floor(ms / 60000) + ":" + String(Math.floor(ms / 1000) % 60).padStart(2, "0") +
    "." + String(ms % 1000).padStart(3, "0");
};

function captureEdit() {
  return {data:JSON.stringify({clips,audioClips,videoLayers,overlays,markers,automation,automationFollow,trackMix,
    width:canvas.width,height:canvas.height}),selection:selected?.id,time};
}

function recordEdit(snapshot) {
  editRevision++;
  redoHistory.length = 0;
  $("redoEdit").disabled = true;
  if (undoHistory.at(-1)?.data !== snapshot.data) {
    undoHistory.push(snapshot);
    if (undoHistory.length > 60) undoHistory.shift();
  }
  $("undoEdit").disabled = false;
}

function rememberEdit(control = null) {
  if (control && control === undoControl) return;
  undoControl = control;
  recordEdit(captureEdit());
}

function clearEditHistory() {
  editRevision++;
  undoHistory.length = redoHistory.length = 0;
  $("redoEdit").disabled = true;
  undoControl = null;
  $("undoEdit").disabled = true;
}

function undoEdit(redo = false) {
  if (drag || cropDrag || trim) return;
  undoControl = null;
  const current = captureEdit();
  const source = redo ? redoHistory : undoHistory;
  const destination = redo ? undoHistory : redoHistory;
  while (source.length) {
    const snapshot = source.pop();
    if (snapshot.data === current.data) continue;
    const edit = JSON.parse(snapshot.data);
    if ([...edit.clips,...edit.audioClips,...edit.videoLayers].some(clip => !media.has(clip.asset)) ||
        edit.overlays.some(item => item.sticker && !media.has(item.sticker))) continue;
    destination.push(current);
    editRevision++;
    setPlaying(false);
    if (cropClip) endCrop();
    clips.splice(0,clips.length,...edit.clips);
    audioClips.splice(0,audioClips.length,...edit.audioClips);
    videoLayers.splice(0,videoLayers.length,...edit.videoLayers);
    overlays.splice(0,overlays.length,...edit.overlays);
    markers.splice(0,markers.length,...edit.markers);
    Object.assign(automation,edit.automation);
    Object.assign(automationFollow,edit.automationFollow);
    for (const lane of Object.keys(trackMix)) Object.assign(trackMix[lane],edit.trackMix[lane]);
    showTrackMix();
    if (canvas.width !== edit.width || canvas.height !== edit.height) {
      $("format").value = edit.width + "," + edit.height;
      canvas.width = edit.width;
      canvas.height = edit.height;
    }
    active = null;
    select([...clips,...audioClips,...videoLayers,...overlays].find(item => item.id === snapshot.selection) ?? null);
    seek(snapshot.time);
    fit();
    $("editStatus").textContent = redo ? "Edit redone." : "Edit undone.";
    break;
  }
  $("undoEdit").disabled = !undoHistory.length;
  $("redoEdit").disabled = !redoHistory.length;
}

async function api(path, options) {
  const reply = await fetch(path, options);
  const data = await reply.json();
  if (!reply.ok) throw new Error(data.error);
  return data;
}

function locate(t) {
  let start = 0;
  for (const clip of clips) {
    const end = start + length(clip);
    if (t < end || (clip === clips.at(-1) && Math.abs(t-end) < .000001 && duration() <= end)) return { clip, start, end };
    start = end;
  }
  return null;
}

function setPlaying(value) {
  clearInterval(shuttleTimer);
  shuttleTimer = null;
  shuttle = 0;
  if (value && (playing || duration() === 0)) return;
  if (value && cropClip) endCrop();
  if (value && time >= duration() - .005) seek(0);
  playing = value;
  auditionRunning = false;
  $("play").textContent = value ? "❚❚" : "▶";
  $("play").setAttribute("aria-label", value ? "Pause" : "Play");
  if (!value) {
    if (playbackPaintRequest !== null) cancelAnimationFrame(playbackPaintRequest);
    playbackPaintRequest = null;
    lastPlaybackPaint = -Infinity;
    stopAudition("editor");
    video.pause();
    layerPlayer.pause();
    cachePlayer.pause();
    return;
  }
  $("editStatus").textContent = "Preparing audio…";
  startAudition("editor",clips,time,followEditorAudio,error => {
    setPlaying(false);
    if (error) $("editStatus").textContent = error;
    else { seek(duration()); $("editStatus").textContent = ""; }
  },$("loopEditor").checked,audioClips,mixLevels(),effectiveAutomation());
}

$("loopEditor").onchange = () => {
  if (playing) { setPlaying(false); setPlaying(true); }
};

function showTrackMix() {
  for (const [name,track] of Object.entries(trackMix)) {
    const volume = $(name+"Volume"), mute = $(name+"Mute");
    volume.value = track.volume;
    volume.disabled = track.muted;
    volume.setAttribute("aria-valuetext",track.volume + "%");
    mute.textContent = track.muted ? "Muted" : "Mute";
    mute.setAttribute("aria-pressed",String(track.muted));
  }
}

for (const [name,track] of Object.entries(trackMix)) {
  const volume = $(name+"Volume");
  const changed = () => {
    showTrackMix();
    if (playing) {
      setPlaying(false);
      setPlaying(true);
    }
  };
  volume.oninput = () => volume.setAttribute("aria-valuetext",volume.value + "%");
  volume.onchange = () => { rememberEdit(); track.volume = volume.valueAsNumber; changed(); };
  $(name+"Mute").onclick = () => { rememberEdit(); track.muted = !track.muted; changed(); };
}
showTrackMix();

function followEditorAudio(position) {
  if (!playing) return;
  auditionRunning = true;
  if ($("loopEditor").checked && position + .02 < time) {
    seek(position);
    return;
  }
  const previous = active?.clip;
  time = clamp(position,0,duration());
  const current = locate(time);
  if (current?.clip !== previous) {
    syncVideo();
  } else if (current && requestSeek === null && previewSourceReady()) {
    const desired = current.clip.start + (time-current.start)*current.clip.speed;
    // At low rates a normal decoder delay can span a whole source frame.
    if (Math.abs(video.currentTime-desired) > Math.max(.05,.13*current.clip.speed)) {
      requestSeek = Math.min(desired,current.clip.end-.001);
      applySeek();
    } else if (video.paused && !video.ended) {
      video.play().catch(playError);
    }
  }
  if ($("editStatus").textContent === "Preparing audio…") $("editStatus").textContent = "";
  schedulePlaybackPaint();
}

function playError(error) {
  if (error.name === "AbortError" || !playing) return;
  setPlaying(false);
  $("editStatus").textContent = "The preview could not play this clip.";
}

function syncVideo() {
  active = locate(time);
  if (!active) {
    video.pause();
    video.removeAttribute("src");
    video.load();
    requestSeek = null;
    previewFrameAsset = null;
    return;
  }
  const clip = active.clip;
  requestSeek = clamp(clip.start + (time - active.start) * clip.speed, clip.start, Math.max(clip.start, clip.end - .001));
  const item = media.get(clip.asset);
  if (!item.ready) {
    video.pause();
    preparePreview(item).then(() => {
      if (active?.clip.asset === item.id) syncVideo();
    }).catch(error => {
      if (active?.clip.asset === item.id) {
        setPlaying(false);
        $("editStatus").textContent = error.message;
      }
    });
    return;
  }
  const url = "/media/" + clip.asset;
  if (video.getAttribute("src") !== url) {
    video.pause();
    video.src = url;
  } else if (video.readyState >= 1) {
    applySeek();
  }
}

function applySeek() {
  if (!active || requestSeek === null) return;
  video.playbackRate = active.clip.speed;
  const desired = Math.min(requestSeek, Math.max(0, video.duration - .001));
  if (Math.abs(video.currentTime - desired) > .002) {
    video.currentTime = desired;
  } else {
    finishSeek();
  }
}

function finishSeek() {
  if (!previewSourceReady()) return;
  requestSeek = null;
  capturePreviewFrame();
  if (playing) schedulePlaybackPaint();
  else paint();
  if (playing && auditionRunning && video.paused && !video.ended) video.play().catch(playError);
}

function previewSourceReady() {
  return active && !video.seeking && video.readyState >= 2 && video.videoWidth &&
    video.currentSrc === location.origin + "/media/" + active.clip.asset;
}

function capturePreviewFrame() {
  if (requestSeek !== null || !previewSourceReady()) return false;
  const edge = playing ? (hasLoomFx(active.clip.fx) ? 900 : 1280) : 1920;
  const ratio = Math.min(1,edge / Math.max(video.videoWidth,video.videoHeight));
  const width = Math.max(2,Math.round(video.videoWidth*ratio));
  const height = Math.max(2,Math.round(video.videoHeight*ratio));
  if (previewFrame.width !== width) previewFrame.width = width;
  if (previewFrame.height !== height) previewFrame.height = height;
  previewFrameContext.drawImage(video,0,0,width,height);
  previewFrameAsset = active.clip.asset;
  previewFrameVersion++;
  return true;
}

video.addEventListener("loadedmetadata", applySeek);
video.addEventListener("loadeddata", finishSeek);
video.addEventListener("seeked", finishSeek);
if (video.requestVideoFrameCallback) {
  const presentFrame = () => {
    if (capturePreviewFrame()) {
      if (playing) schedulePlaybackPaint();
      else paint();
    }
    video.requestVideoFrameCallback(presentFrame);
  };
  video.requestVideoFrameCallback(presentFrame);
} else {
  video.addEventListener("timeupdate",() => {
    if (capturePreviewFrame()) {
      if (playing) schedulePlaybackPaint();
      else paint();
    }
  });
}
video.addEventListener("error", () => {
  if (!video.hasAttribute("src")) return;
  setPlaying(false);
  $("editStatus").textContent = "This clip’s preview could not be loaded.";
});

function seek(value) {
  previewFx.reset();
  time = clamp(value, 0, duration());
  syncVideo();
  clocks();
  paint();
}

function textBox(context, overlay) {
  if (overlay.sticker) {
    const source = media.get(overlay.sticker);
    const ratio = source.width/source.height;
    const width = overlay.size*Math.min(1,ratio), height = overlay.size/Math.max(1,ratio);
    return {x:overlay.x*canvas.width-width/2,y:overlay.y*canvas.height-height/2,width,height};
  }
  const lineHeight = overlay.size * 1.14;
  const lines = overlay.text.split("\n");
  const width = Math.max(overlay.size * .48, ...lines.map(line => context.measureText(line).width));
  return { x: overlay.x * canvas.width - width / 2, y: overlay.y * canvas.height - lines.length * lineHeight / 2,
    width, height: lines.length * lineHeight, lines, lineHeight };
}

function fontSpec(overlay) {
  return '700 ' + overlay.size + 'px "' + overlay.font + '"';
}

function drawBackground(context, overlay, box) {
  if (!overlay.background || overlay.background === "none") return;
  const px = overlay.size * .28;
  const py = overlay.size * .11;
  context.save();
  // Multiply, don't overwrite: the caller sets globalAlpha to the text
  // lane fade (automation.text) * item opacity * entrance/exit Fade
  // progress. Overwriting here made the background appear at full
  // fillOpacity while the glyphs faded in/out.
  context.globalAlpha *= overlay.fillOpacity / 100;
  context.fillStyle = overlay.fill;
  const band = overlay.background === "band";
  const fill = (x, y, w, h, radius) => {
    context.beginPath();
    context.roundRect(x,y,w,h,radius);
    context.fill();
  };
  if (overlay.background === "lines") {
    box.lines.forEach((line, i) => {
      if (!line.trim()) return;
      const width = context.measureText(line).width;
      fill(overlay.x * canvas.width - width / 2 - px, box.y + i * box.lineHeight, width + 2 * px, box.lineHeight, py);
    });
  } else {
    fill(band ? 0 : box.x - px, box.y - py, band ? canvas.width : box.width + 2 * px, box.height + 2 * py,
      band || overlay.background === "box" ? 0 : (box.height + 2 * py) / 2);
  }
  context.restore();
}

function drawCaptionBall(context, overlay, box, elapsed) {
  const timings = overlay.captionBeats;
  if (!timings?.length || elapsed < timings[0]) return;
  const words = overlay.text.trim().split(/\s+/u);
  if (box.lines.length !== 1 || words.length !== timings.length) return;
  const next = timings.findIndex(at => at > elapsed);
  const index = next < 0 ? words.length - 1 : next - 1;
  const center = i => {
    const prefix = words.slice(0,i).join(" ");
    const through = context.measureText(i ? prefix + " " + words[i] : words[i]).width;
    return overlay.x * canvas.width + through -
      (context.measureText(words[i]).width + context.measureText(overlay.text).width) / 2;
  };
  const hop = next < 0 ? 0 :
    clamp(1 - (timings[next] - elapsed) / Math.min(.17,timings[next] - timings[index]),0,1);
  const x = center(index) + (hop ? (center(next) - center(index)) * hop : 0);
  const top = box.y + box.lineHeight/2 - context.measureText(overlay.text).actualBoundingBoxAscent;
  const radius = Math.max(2,overlay.size * .113);
  const y = top - radius * 1.6 - Math.sin(Math.PI * hop) * overlay.size * .42;
  context.beginPath();
  context.arc(x,y,radius,0,Math.PI*2);
  context.fillStyle = "#ffd85a";
  context.fill();
  context.lineWidth = Math.max(1,radius*.25);
  context.stroke();
}

function drawText(context, overlay, sticker, elapsed = 0) {
  context.save();
  context.font = fontSpec(overlay) + ',"Segoe UI Emoji",sans-serif';
  const box = textBox(context, overlay);
  if (overlay.rotation) {
    const x = overlay.x*canvas.width, y = overlay.y*canvas.height;
    context.translate(x,y);
    context.rotate(overlay.rotation*Math.PI/180);
    context.translate(-x,-y);
  }
  if (overlay.sticker) {
    if (sticker) context.drawImage(sticker,box.x,box.y,box.width,box.height);
    context.restore();
    return;
  }
  drawBackground(context,overlay,box);
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.lineJoin = "round";
  context.lineWidth = Math.max(2, overlay.size * .075);
  context.strokeStyle = "#06090c";
  context.fillStyle = overlay.color;
  box.lines.forEach((line, i) => {
    const x = overlay.x * canvas.width;
    const y = box.y + (i + .5) * box.lineHeight;
    if (/[\p{Extended_Pictographic}\uFE0F\u20E3]/u.test(line)) {
      context.shadowColor = "#000";
      context.shadowBlur = overlay.size * .1;
      context.fillText(line, x, y);
      context.shadowBlur = 0;
    } else {
      context.strokeText(line, x, y);
      context.fillText(line, x, y);
    }
  });
  drawCaptionBall(context,overlay,box,elapsed);
  context.restore();
}

function measureOverlay(item) {
  ctx.save();
  ctx.font = fontSpec(item) + ',"Segoe UI Emoji",sans-serif';
  const box = textBox(ctx,item);
  ctx.restore();
  return box;
}

function drawTextSelection(item) {
  const box = measureOverlay(item);
  const pad = canvas.width * .009;
  const handle = 8 * canvas.width / Math.max(1,canvas.clientWidth);
  ctx.save();
  ctx.lineWidth = Math.max(2,canvas.width * .0025);
  ctx.strokeStyle = ctx.fillStyle = "#adf5d6";
  ctx.strokeRect(box.x-pad,box.y-pad,box.width+2*pad,box.height+2*pad);
  ctx.fillRect(box.x+box.width+pad-handle/2,box.y+box.height+pad-handle/2,handle,handle);
  ctx.restore();
}

function visibleOverlays() {
  const at = Math.min(time, Math.max(0, duration() - .00001));
  return overlays.filter(overlay => overlay.start <= at && at < overlay.end);
}

const textTransitions = ["Off","Fade",...transitionStyles];

function automationSource(lane, links = automationFollow) {
  const seen = new Set();
  while (Object.hasOwn(automation, lane) && !seen.has(lane)) {
    if (!links[lane]) return lane;
    seen.add(lane);
    lane = links[lane];
  }
  return null;
}

function automationPoints(lane) {
  return automation[automationSource(lane) ?? lane];
}

function effectiveAutomation() {
  return Object.fromEntries(Object.keys(automation).map(lane => [lane,automationPoints(lane)]));
}

function canFollowAutomation(lane, source) {
  return automationSource(lane,{...automationFollow,[lane]:source}) !== null;
}

function automationGain(points, at) {
  if (!points.length) return 1;
  let left = points[0];
  if (at <= left.at) return left.value;
  for (const right of points.slice(1)) {
    if (at <= right.at) return left.value+(right.value-left.value)*(at-left.at)/(right.at-left.at);
    left = right;
  }
  return left.value;
}

function interpolatedPoint(points, elapsed) {
  let lo = 0, hi = points.length-1;
  while (hi-lo > 1) {
    const mid = (lo+hi)>>1;
    if (points[mid][0] <= elapsed) lo = mid;
    else hi = mid;
  }
  const a = points[lo], b = points[hi];
  const mix = b[0] <= a[0] ? 0 : clamp((elapsed-a[0])/(b[0]-a[0]),0,1);
  return [a[1]+(b[1]-a[1])*mix,a[2]+(b[2]-a[2])*mix];
}

const motionProperties = {
  x:{min:0,max:100,base:item=>(item.x ?? .5)*100},y:{min:0,max:100,base:item=>(item.y ?? .5)*100},
  scale:{min:10,max:300,base:()=>100},rotation:{min:-360,max:360,base:()=>0},
  opacity:{min:0,max:100,base:()=>100},strength:{min:0,max:100,base:item=>(item.fx?.strength ?? .65)*100}
};
const motionEases = {
  linear:t=>t,smooth:t=>t*t*(3-2*t),in:t=>t*t,out:t=>1-(1-t)*(1-t),hold:t=>t === 1 ? 1 : 0
};
function motionValue(item, property, elapsed) {
  const keys = item.motion?.[property] ?? [];
  let left = {at:0,value:motionProperties[property].base(item)};
  for (const right of keys) {
    if (elapsed < right.at) {
      const t = clamp((elapsed-left.at)/(right.at-left.at),0,1);
      return left.value+(right.value-left.value)*(motionEases[right.ease] ?? motionEases.linear)(t);
    }
    left = right;
  }
  return left.value;
}

function positionedOverlay(item, at) {
  if (!item.track?.length && !item.motion && !item.positionOffset) return item;
  const elapsed = at-item.start;
  const [dx,dy] = item.track?.length ? interpolatedPoint(item.track,elapsed) : [0,0];
  const value = property => motionValue(item,property,elapsed);
  const strength = value("strength")/100;
  const [offsetX,offsetY] = item.positionOffset ?? [0,0];
  return {...item,x:value("x")/100+dx+offsetX,y:value("y")/100+dy+offsetY,size:item.size*value("scale")/100,
    rotation:value("rotation"),opacity:value("opacity")/100,
    fx:item.motion?.strength?.length && item.fx ? {...item.fx,strength} : item.fx};
}

function motionEditable() { return clips.includes(selected) || overlays.includes(selected); }
function motionStart(item) { return clips.includes(item) ? base(item) : item.start; }
function motionSpan(item) { return clips.includes(item) ? length(item) : item.end-item.start; }

function drawMotionCurve() {
  if (!$("textMotion").open || !motionEditable()) return;
  const graph = $("motionCurve"), pen = graph.getContext("2d");
  const property = $("motionProperty").value, keys = selected.motion?.[property] ?? [];
  const {min,max} = motionProperties[property], span = Math.max(.001,motionSpan(selected));
  const y = value => 5+(graph.height-10)*(1-(value-min)/(max-min));
  pen.clearRect(0,0,graph.width,graph.height);
  pen.strokeStyle = "#bc8feb";
  pen.fillStyle = "#ebdefb";
  pen.beginPath();
  for (let x=0;x<graph.width;x++) {
    const point = y(motionValue(selected,property,x/(graph.width-1)*span));
    if (x === 0) pen.moveTo(x,point);
    else pen.lineTo(x,point);
  }
  pen.stroke();
  for (const key of keys) if (key.at <= span) {
    pen.fillRect(key.at/span*(graph.width-1)-2,y(key.value)-2,5,5);
  }
  pen.fillStyle = "#adf5d6";
  pen.fillRect(clamp((time-motionStart(selected))/span,0,1)*(graph.width-1),0,1,graph.height);
}

function updateMotionInspector() {
  if (!motionEditable()) return;
  const property = $("motionProperty").value, {min,max} = motionProperties[property];
  const value = $("motionValue");
  value.min = min;
  value.max = max;
  value.value = Math.round(motionValue(selected,property,Math.max(0,time-motionStart(selected)))*100)/100;
  const key = selected.motion?.[property]?.find(key => Math.abs(key.at-(time-motionStart(selected))) < 1/60);
  $("removeMotionKey").disabled = !key;
  if (key) $("motionEase").value = key.ease;
  drawMotionCurve();
}

$("motionProperty").onchange = updateMotionInspector;
$("textMotion").ontoggle = updateMotionInspector;
$("motionCurve").onclick = event => {
  if (!motionEditable()) return;
  const bounds = event.target.getBoundingClientRect();
  setPlaying(false);
  seek(motionStart(selected)+clamp((event.clientX-bounds.left)/bounds.width,0,1)*(motionSpan(selected)));
  updateMotionInspector();
};
$("motionKey").onclick = () => {
  if (!motionEditable() || !Number.isFinite($("motionValue").valueAsNumber)) return;
  const property = $("motionProperty").value, {min,max} = motionProperties[property];
  const at = clamp(time-motionStart(selected),0,motionSpan(selected));
  const previous = selected.motion?.[property] || [];
  const keys = previous.filter(key => Math.abs(key.at-at) >= 1/60);
  if (keys.length >= 250) return;
  rememberEdit();
  keys.push({at,value:clamp($("motionValue").valueAsNumber,min,max),ease:$("motionEase").value});
  selected.motion = {...selected.motion,[property]:keys.sort((a,b)=>a.at-b.at)};
  if (clips.includes(selected) && property === "strength" && (!selected.fx?.organic || selected.fx.organic === "Off")) {
    selected.fx = {...loomDefaults,...selected.fx,organic:organicStyles[0]};
  }
  updateMotionInspector();
  paint();
};
$("removeMotionKey").onclick = () => {
  const property = $("motionProperty").value;
  const old = selected?.motion?.[property];
  if (!old) return;
  rememberEdit();
  const keys = old.filter(key => Math.abs(key.at-(time-motionStart(selected))) >= 1/60);
  if (keys.length) selected.motion[property] = keys;
  else delete selected.motion[property];
  if (!Object.keys(selected.motion).length) delete selected.motion;
  updateMotionInspector();
  paint();
};

const stickerSources = new Map();
function stickerSource(id) {
  if (stickerSources.has(id)) return stickerSources.get(id);
  const promise = (async () => {
    const response = await fetch("/media/"+id);
    if (!response.ok) throw Error("Sticker could not be opened.");
    const blob = await response.blob();
    if (blob.type !== "image/gif") return {image:await createImageBitmap(blob)};
    if (!globalThis.ImageDecoder) throw Error("This Windows WebView does not support animated GIF decoding.");
    const decoder = new ImageDecoder({type:"image/gif",data:await blob.arrayBuffer()});
    await decoder.tracks.ready;
    const count = decoder.tracks.selectedTrack.frameCount;
    if (count > 1000) { decoder.close(); throw Error("Use a GIF with at most 1,000 frames."); }
    let end = 0;
    const ends = [];
    for (let frameIndex=0;frameIndex<count;frameIndex++) {
      const {image} = await decoder.decode({frameIndex});
      end += Math.max(.01,(image.duration ?? 100000)/1000000);
      ends.push(end);
      image.close();
    }
    return {decoder,ends};
  })();
  stickerSources.set(id,promise);
  return promise;
}

function createTextPainter(context, live = false) {
  const layers = new Map();
  const stickers = new Map();
  function request(item, at) {
    let slot = stickers.get(item.id);
    const elapsed = Math.max(0,at-item.start);
    if (!slot) { slot = {}; stickers.set(item.id,slot); }
    if (slot.pending) return slot.pending;
    if (slot.time === elapsed) return Promise.resolve();
    slot.pending = (async () => {
      const source = await stickerSource(item.sticker);
      if (source.image) slot.image = source.image;
      else {
        const time = elapsed % source.ends.at(-1);
        const index = source.ends.findIndex(end => time < end);
        if (slot.index !== index) {
          const {image} = await source.decoder.decode({frameIndex:index});
          slot.image?.close();
          slot.image = image;
          slot.index = index;
        }
      }
      slot.time = elapsed;
    })().finally(() => { slot.pending = null; });
    return slot.pending;
  }
  const render = (items, at) => {
    for (const key of layers.keys()) if (!items.some(item => item.id === key)) layers.delete(key);
    for (const [key,slot] of stickers) if (!slot.pending && !items.some(item => item.id === key)) {
      if (slot.index !== undefined) slot.image?.close();
      stickers.delete(key);
    }
    const laneGain = automationGain(automationPoints("text"),at);
    for (const original of items) {
      const item = positionedOverlay(original,at);
      const half = (item.end-item.start)/2;
      const enter = item.entrance || "Off", exit = item.exit || "Off";
      const elapsed = at-item.start, left = item.end-at;
      if (live && item.sticker && !stickers.get(item.id)?.pending && stickers.get(item.id)?.time !== Math.max(0,elapsed)) {
        request(item,at).then(() => { if (!playing) paint(); },error => { $("editStatus").textContent = error.message; });
      }
      const sticker = stickers.get(item.id)?.image;
      const inLength = Math.min(item.entranceLength ?? .5,half);
      const outLength = Math.min(item.exitLength ?? .5,half);
      const [transition, progress] = enter !== "Off" && elapsed < inLength ? [enter,elapsed/inLength] :
        exit !== "Off" && left < outLength ? [exit,left/outLength] : ["Off",1];
      const fx = hasLoomFx(item.fx);
      context.save();
      context.globalAlpha = laneGain * (item.opacity ?? 1) * (transition === "Fade" ? clamp(progress,0,1) : 1);
      if (!fx && (transition === "Off" || transition === "Fade")) {
        drawText(context,item,sticker,elapsed);
      } else {
        let layer = layers.get(item.id);
        if (!layer) {
          const surface = document.createElement("canvas");
          const target = surface.getContext("2d");
          layer = {surface,target,processor:createLoomProcessor(target,true,live)};
          layers.set(item.id,layer);
        }
        const {surface,target,processor} = layer;
        if (surface.width !== context.canvas.width) surface.width = context.canvas.width;
        if (surface.height !== context.canvas.height) surface.height = context.canvas.height;
        target.clearRect(0,0,surface.width,surface.height);
        drawText(target,item,sticker,elapsed);
        if (fx) {
          const layout = JSON.stringify([surface.width,surface.height,item.x,item.y,item.size,item.text,
            item.font,item.color,item.background,item.fill,item.fillOpacity,item.rotation]);
          if (layer.layout !== layout) {
            layer.layout = layout;
            processor.reset();
          }
          processor.draw(original.fx,item.id,Math.max(0,elapsed),false,item.fx?.strength);
        }
        if (transition === "Off" || transition === "Fade") context.drawImage(surface,0,0);
        else {
          // Mask the text on its own surface so the transition never blanks the video.
          const mask = layer.mask ||= document.createElement("canvas");
          if (mask.width !== surface.width) mask.width = surface.width;
          if (mask.height !== surface.height) mask.height = surface.height;
          const ink = mask.getContext("2d");
          ink.clearRect(0,0,mask.width,mask.height);
          ink.drawImage(surface,0,0);
          target.clearRect(0,0,surface.width,surface.height);
          drawTransition(target,transition,mask,progress,1,elapsed,.65);
          context.drawImage(surface,0,0);
        }
      }
      context.restore();
    }
  };
  render.prepare = (items,at) => Promise.all(items.filter(item=>item.sticker).map(item=>request(item,at)));
  return render;
}

const paintEditorText = createTextPainter(ctx,true);

const motionBuffer = document.createElement("canvas");
function paintVideoFade(context, at) {
  const hit = locate(at);
  const clip = hit?.clip;
  let amount = 1;
  if (clip?.motion) {
    const elapsed = at-hit.start;
    amount = motionValue(clip,"opacity",elapsed)/100;
    const x = motionValue(clip,"x",elapsed)/100, y = motionValue(clip,"y",elapsed)/100;
    const zoom = motionValue(clip,"scale",elapsed)/100;
    const angle = motionValue(clip,"rotation",elapsed)*Math.PI/180;
    if (x !== .5 || y !== .5 || zoom !== 1 || angle) {
      const surface = context.canvas;
      if (motionBuffer.width !== surface.width || motionBuffer.height !== surface.height) {
        motionBuffer.width = surface.width; motionBuffer.height = surface.height;
      }
      motionBuffer.getContext("2d").drawImage(surface,0,0);
      context.save();
      context.fillStyle = "#000";
      context.fillRect(0,0,surface.width,surface.height);
      context.translate(surface.width*x,surface.height*y);
      context.rotate(angle);
      context.scale(zoom,zoom);
      context.drawImage(motionBuffer,-surface.width/2,-surface.height/2);
      context.restore();
    }
  }
  const opacity = 1-amount*automationGain(automationPoints("video"),at);
  if (opacity <= 0) return;
  context.save();
  context.globalAlpha = opacity;
  context.fillStyle = "#000";
  context.fillRect(0,0,context.canvas.width,context.canvas.height);
  context.restore();
}

function clipFrameGeometry(output, width, height, crop, stretch, focus) {
  const [l, t, r, b] = crop;
  let sx = Math.round(width * l);
  let sy = Math.round(height * t);
  let sw = Math.max(2, Math.round(width * (1 - r)) - sx);
  let sh = Math.max(2, Math.round(height * (1 - b)) - sy);
  if (focus) {
    const ratio = output.width / output.height;
    const cw = Math.min(sw,sh*ratio), ch = Math.min(sh,sw/ratio);
    sx += clamp(focus[0]*width-sx-cw/2,0,sw-cw);
    sy += clamp(focus[1]*height-sy-ch/2,0,sh-ch);
    sw = cw; sh = ch; stretch = true;
  }
  const ratio = Math.min(output.width / sw, output.height / sh);
  const dw = stretch ? output.width : sw * ratio;
  const dh = stretch ? output.height : sh * ratio;
  const frame = {x:(output.width-dw)/2,y:(output.height-dh)/2,w:dw,h:dh};
  return {...frame,sx,sy,sw,sh};
}

function drawClipFrame(context, player, crop, stretch = false, focus = null) {
  const frame = clipFrameGeometry(context.canvas,player.videoWidth || player.width,
    player.videoHeight || player.height,crop,stretch,focus);
  const {sx,sy,sw,sh,x,y,w,h} = frame;
  context.drawImage(player,sx,sy,sw,sh,x,y,w,h);
  return frame;
}

const layerPlayer = document.createElement("video");
const cachePlayer = document.createElement("video");
let paintedCache = null;
cachePlayer.muted = true;
cachePlayer.playsInline = true;
layerPlayer.muted = true;
layerPlayer.playsInline = true;
layerPlayer.addEventListener("seeked",paint);
layerPlayer.addEventListener("loadeddata",paint);
const layerSurface = document.createElement("canvas");
const layerContext = layerSurface.getContext("2d",{willReadFrequently:true});
function paintVideoLayer() {
  const layer = videoLayers.find(item => item.at <= time && time < item.at+item.end-item.start);
  if (!layer) { layerPlayer.pause(); return; }
  const src = new URL("/media/"+layer.asset,location.href).href;
  if (layerPlayer.src !== src) {
    layerPlayer.src = src;
    return;
  }
  if (layerPlayer.readyState < 2 || layerPlayer.currentSrc !== src || !layerPlayer.videoWidth) return;
  const desired = layer.start+time-layer.at;
  if (playing && layerPlayer.paused) layerPlayer.play().catch(()=>{});
  else if (!playing && !layerPlayer.paused) layerPlayer.pause();
  if (!layerPlayer.seeking && Math.abs(layerPlayer.currentTime-desired) > (playing ? .18 : .035)) {
    layerPlayer.currentTime = desired;
  }
  const width = canvas.width, height = canvas.height;
  const dx = width*layer.mask/100, dy = height*layer.mask/100;
  ctx.save();
  ctx.beginPath();
  ctx.rect(dx,dy,width-2*dx,height-2*dy);
  ctx.clip();
  ctx.globalAlpha = layer.opacity/100;
  ctx.globalCompositeOperation = layer.blend === "normal" ? "source-over" : layer.blend;
  if (!layer.keyEnabled) {
    const w = layerPlayer.videoWidth, h = layerPlayer.videoHeight;
    const scale = Math.min(width/w,height/h);
    const x=(width-w*scale)/2, y=(height-h*scale)/2;
    ctx.fillStyle="#000";
    ctx.fillRect(0,0,width,y); ctx.fillRect(0,height-y,width,y);
    ctx.fillRect(0,y,x,height-2*y); ctx.fillRect(width-x,y,x,height-2*y);
    drawClipFrame(ctx,layerPlayer,fullFrame);
  } else {
    const scale = Math.min(1,720/Math.max(width,height));
    const w = Math.round(width*scale), h = Math.round(height*scale);
    if (layerSurface.width !== w || layerSurface.height !== h) { layerSurface.width=w; layerSurface.height=h; }
    layerContext.fillStyle="#000";
    layerContext.fillRect(0,0,w,h);
    drawClipFrame(layerContext,layerPlayer,fullFrame);
    const frame=layerContext.getImageData(0,0,w,h), data=frame.data;
    const key=parseInt(layer.key.slice(1),16), r=key>>16, g=(key>>8)&255, b=key&255;
    const threshold=layer.tolerance*4.4167;
    for (let i=0;i<data.length;i+=4) {
      const distance=Math.hypot(data[i]-r,data[i+1]-g,data[i+2]-b);
      data[i+3]=255*clamp((distance-threshold)/18,0,1);
    }
    layerContext.putImageData(frame,0,0);
    ctx.drawImage(layerSurface,0,0,width,height);
  }
  ctx.restore();
}

function cropFrame() {
  const scale = Math.min(canvas.width/video.videoWidth,canvas.height/video.videoHeight);
  const w = video.videoWidth*scale, h = video.videoHeight*scale;
  return {x:(canvas.width-w)/2,y:(canvas.height-h)/2,w,h};
}

function cropBounds(frame) {
  const [l,t,r,b] = cropClip.crop;
  return {
    left:frame.x+l*frame.w, top:frame.y+t*frame.h,
    right:frame.x+(1-r)*frame.w, bottom:frame.y+(1-b)*frame.h
  };
}

function cropScale() {
  return canvas.width / Math.max(1,canvas.getBoundingClientRect().width);
}

function drawCropGuide(frame) {
  const {left,top,right,bottom} = cropBounds(frame);
  const scale = cropScale();
  ctx.fillStyle = "#0009";
  ctx.beginPath();
  ctx.rect(frame.x,frame.y,frame.w,frame.h);
  ctx.rect(left,top,right-left,bottom-top);
  ctx.fill("evenodd");
  ctx.strokeStyle = "#111";
  ctx.lineWidth = 4*scale;
  ctx.strokeRect(left,top,right-left,bottom-top);
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 1.5*scale;
  ctx.strokeRect(left,top,right-left,bottom-top);
  ctx.fillStyle = "#fff";
  const xs = [left,(left+right)/2,right], ys = [top,(top+bottom)/2,bottom];
  for (const [i,x] of xs.entries()) for (const [j,y] of ys.entries()) {
    if (i === 1 && j === 1) continue;
    ctx.fillRect(x-3*scale,y-3*scale,6*scale,6*scale);
  }
}

function endCrop() {
  if (cropDrag && cropDrag.history.data !== captureEdit().data) recordEdit(cropDrag.history);
  cropClip = cropDrag = null;
  canvas.style.cursor = "";
  $("cropPreview").textContent = "Crop on video";
  $("cropPreview").setAttribute("aria-pressed","false");
  previewFx.reset();
  paint();
}

function cropFields() {
  for (const field of document.querySelectorAll("[data-edge]")) {
    field.value = Math.round(selected.crop[Number(field.dataset.edge)]*100);
  }
}

function paint() {
  if (paintCachedPreview()) return;
  if (active && previewFrameAsset !== active.clip.asset) return;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (active) {
    if (cropClip === active.clip) {
      drawCropGuide(drawClipFrame(ctx,previewFrame,fullFrame));
      paintDetached(canvas);
      return;
    }
    const reframe = active.clip.reframe;
    drawClipFrame(ctx,previewFrame,active.clip.crop,active.clip.stretch === true,
      reframe?.length ? interpolatedPoint(reframe,active.clip.start+(time-active.start)*active.clip.speed) : null);
    paintVideoLayer();
    if (hasLoomFx(active.clip.fx)) {
      const elapsed = Math.max(0,time-active.start);
      previewFx.draw(active.clip.fx,active.clip.id,elapsed,playing,
        videoLoomAt(active.clip,elapsed)?.strength,previewFrameVersion);
    }
  } else paintVideoLayer();
  const at = Math.min(time,Math.max(0,duration()-.00001));
  paintVideoFade(ctx,at);
  const visible = visibleOverlays();
  paintEditorText(visible,at);
  paintDetached(canvas);
  if (!playing && visible.includes(selected)) drawTextSelection(positionedOverlay(selected,at));
}

function paintCachedPreview() {
  if (!playing || !auditionRunning || cachedPreview?.revision !== editRevision) {
    cachePlayer.pause();
    paintedCache = null;
    return false;
  }
  if (cachePlayer.readyState < 2) return paintedCache === cachedPreview;
  if (!cachePlayer.seeking && Math.abs(cachePlayer.currentTime-time) > .18) cachePlayer.currentTime = time;
  if (cachePlayer.paused && !cachePlayer.seeking) cachePlayer.play().catch(()=>{});
  if (cachePlayer.seeking) return paintedCache === cachedPreview;
  ctx.drawImage(cachePlayer,0,0,canvas.width,canvas.height);
  paintedCache = cachedPreview;
  paintDetached(canvas);
  return true;
}

function fit() {
  const stage = canvas.parentElement;
  const scale = Math.min(stage.clientWidth / canvas.width, stage.clientHeight / canvas.height);
  canvas.style.width = canvas.width * scale + "px";
  canvas.style.height = canvas.height * scale + "px";
  $("textGuides").style.width = canvas.style.width;
  $("textGuides").style.height = canvas.style.height;
  paint();
}

function clocks() {
  const total = duration();
  $("clock").value = stamp(time);
  $("total").value = stamp(total);
  $("playhead").style.left = timelinePercent(time) + "%";
  $("ruler").setAttribute("aria-valuemax", total.toFixed(3));
  $("ruler").setAttribute("aria-valuenow", time.toFixed(3));
  $("ruler").setAttribute("aria-valuetext", stamp(time));
  drawMotionCurve();
}

function timelineSpan() {
  return Math.max(duration(),trim?.duration ?? 0);
}

function timelinePercent(at) {
  const span = timelineSpan();
  return span ? at / span * 100 : 0;
}

function drawTimelineRuler(total, span) {
  const ruler = $("ruler");
  ruler.replaceChildren();
  const width = ruler.clientWidth;
  const viewportWidth = timelineViewport.clientWidth;
  if (!total || !width || !viewportWidth) return;
  const target = span * 85 / width;
  const interval = [1/30,.05,.1,.25,.5,1,2,5,10,15,30,60,120,300,600,1200,3600].find(n => n >= target) || target;
  const start = timelineViewport.scrollLeft / width * span;
  const end = Math.min(total,(timelineViewport.scrollLeft + viewportWidth) / width * span);
  for (let i = Math.floor(start / interval); i * interval <= end; i++) {
    const t = i * interval;
    const tick = document.createElement("span");
    tick.className = "tick";
    tick.style.left = (t / span * 100) + "%";
    tick.textContent = stamp(t).slice(0, interval < 1 ? -1 : -4);
    ruler.append(tick);
  }
}

function setTimelineZoom(value, offset) {
  const next = clamp(value,1,32);
  if (next === timelineZoom || trim) return;
  const visible = timelineViewport.clientWidth;
  if (offset === undefined) {
    const playhead = timelinePercent(time) / 100 * $("tracks").clientWidth - timelineViewport.scrollLeft;
    offset = playhead >= 0 && playhead <= visible ? playhead : visible / 2;
  }
  const anchor = timelineViewport.scrollLeft + offset;
  const ratio = next / timelineZoom;
  timelineZoom = next;
  $("tracks").style.width = next * 100 + "%";
  timelineViewport.scrollLeft = anchor * ratio - offset;
  $("zoomLevel").value = Math.round(next * 100) + "%";
  timeline();
}

function timeline() {
  const total = duration();
  const span = timelineSpan();
  drawTimelineRuler(total,span);
  $("markerTrack").replaceChildren();
  $("layerTrack").replaceChildren();
  $("clipTrack").replaceChildren();
  $("audioTrack").replaceChildren();
  $("textTrack").replaceChildren();
  $("empty").hidden = total > 0;
  for (const id of ["play", "addText", "save", "split"]) $(id).disabled = !total;
  $("delete").disabled = !selected;
  $("addMarker").disabled = !total;
  $("addLayer").disabled = !clips.includes(selected) || videoLayers.length >= 32;
  $("addSticker").disabled = !total;
  $("pasteAttributes").disabled = !clipClipboard?.crop || !clips.includes(selected);
  $("zoomIn").disabled = !total || timelineZoom >= 32;
  $("zoomOut").disabled = !total || timelineZoom <= 1;
  $("zoomFit").disabled = timelineZoom <= 1;
  redrawAutomation();
  if (!total) { clocks(); return; }

  function addSegment(item, track, lo, hi, label) {
    if (lo >= total || hi <= 0 || lo >= hi) return;
    const segment = document.createElement("button");
    segment.textContent = label;
    segment.title = label;
    segment.className = item === selected ? "segment selected" : "segment";
    segment.style.left = (Math.max(0, lo) / span * 100) + "%";
    segment.style.width = ((Math.min(hi, total) - Math.max(0, lo)) / span * 100) + "%";
    if (item.asset) {
      const audio = track === $("audioTrack");
      const source = media.get(item.asset);
      const sourceLength = audio ? source.audioDuration : source.duration;
      const percent = (item.end-item.start)/sourceLength;
      const art = document.createElement("span");
      art.className = "segment-art";
      art.style.backgroundImage = 'url("/timeline-art/' + (audio ? "wave" : "strip") + '/' + item.asset + '")';
      art.style.backgroundSize = (100/Math.max(.000001,percent)) + "% 100%";
      art.style.backgroundPositionX = (percent >= 1 ? 0 : clamp(item.start / (sourceLength-item.end+item.start),0,1)*100) + "%";
      const title = document.createElement("span");
      title.className = "segment-name";
      title.textContent = segment.textContent;
      segment.replaceChildren(art,title);
    }
    for (const side of track === $("layerTrack") ? [] : ["start", "end"]) {
      const handle = document.createElement("span");
      handle.className = "trim";
      handle.dataset.side = side;
      handle.title = "Drag to trim " + side;
      handle.onpointerdown = event => startTrim(event,item,side);
      segment.append(handle);
    }
    if (track !== $("textTrack") && hasLoomFx(item.fx)) segment.querySelector(".segment-name")?.append(" · FX");
    if (track === $("clipTrack")) {
      segment.draggable = true;
      segment.ondragstart = event => {
        if (trim || event.target.closest(".trim")) { event.preventDefault(); return; }
        movingVideo = item;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(videoReorderType,String(item.id));
      };
      segment.ondragend = () => { movingVideo = null; clearClipDrop(); };
    }
    if (track === $("audioTrack")) {
      segment.draggable = true;
      segment.ondragstart = event => {
        if (trim || event.target.closest(".trim")) { event.preventDefault(); return; }
        movingAudio = {clip:item,offset:clamp(dropPosition(event.clientX)-item.at,0,length(item))};
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(audioClipDragType,String(item.id));
      };
      segment.ondragend = () => { movingAudio = null; clearClipDrop(); };
    }
    if (track === $("textTrack")) {
      segment.draggable = true;
      segment.ondragstart = event => {
        if (trim || event.target.closest(".trim")) { event.preventDefault(); return; }
        movingText = {item,offset:clamp(dropPosition(event.clientX)-item.start,0,item.end-item.start)};
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(textDragType,String(item.id));
      };
      segment.ondragend = () => { movingText = null; clearClipDrop(); };
    }
    segment.addEventListener("click", event => {
      if (event.target.closest(".trim")) return;
      const location = dropPosition(event.clientX);
      const limit = Math.max(lo, Math.min(hi, total) - .001);
      setPlaying(false);
      select(item);
      seek(event.detail ? clamp(location, lo, limit) : clamp(time, lo, limit));
    });
    track.append(segment);
  }
  let t = 0;
  for (const clip of clips) {
    const end = t + length(clip);
    addSegment(clip, $("clipTrack"), t, end, media.get(clip.asset).name + (clip.speed === 1 ? "" : " · " + clip.speed + "×"));
    t = end;
  }
  for (const clip of audioClips) addSegment(clip,$("audioTrack"),clip.at,audioEnd(clip),media.get(clip.asset).name);
  for (const layer of videoLayers) addSegment(layer,$("layerTrack"),layer.at,layer.at+layer.end-layer.start,media.get(layer.asset).name);
  for (const overlay of overlays) addSegment(overlay, $("textTrack"), overlay.start, overlay.end,
    overlay.sticker ? media.get(overlay.sticker)?.name || "Sticker" : overlay.text || "Text");
  for (const marker of markers) {
    if (marker.at > total) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "timeline-marker";
    button.style.left = timelinePercent(marker.at) + "%";
    button.style.background = marker.color;
    button.title = marker.name + " · " + stamp(marker.at) + " · right-click to edit";
    button.setAttribute("aria-label",marker.name + " at " + stamp(marker.at));
    button.onclick = () => { setPlaying(false); seek(marker.at); };
    button.oncontextmenu = event => { event.preventDefault(); editMarker(marker); };
    $("markerTrack").append(button);
  }
  clocks();
}

function inspector() {
  const clip = selected && clips.includes(selected);
  const overlay = selected && overlays.includes(selected);
  const audio = selected && audioClips.includes(selected);
  const layer = selected && videoLayers.includes(selected);
  $("layerFields").hidden = !layer;
  $("textMotion").hidden = !(clip || overlay);
  if (clip || overlay) updateMotionInspector();
  $("clipFields").hidden = !clip;
  $("audioFields").hidden = !audio;
  $("textFields").hidden = !overlay;
  $("noSelection").hidden = !!selected;
  $("inspectorTitle").textContent = clip ? "Clip" : audio ? "Audio clip" :
    overlay ? (selected.sticker ? "Sticker" : "Text layer") : layer ? "Video layer" : "Inspector";
  if (layer) {
    $("layerName").textContent = media.get(selected.asset).name;
    $("layerStart").value = selected.at;
    $("layerLength").value = selected.end-selected.start;
    for (const [id,key] of [["layerBlend","blend"],["layerOpacity","opacity"],["layerMask","mask"],["layerKey","key"],["layerTolerance","tolerance"]]) $(id).value=selected[key];
    $("layerKeyEnabled").checked=selected.keyEnabled;
  }
  if (audio) {
    $("audioName").textContent = media.get(selected.asset).name;
    $("audioRange").textContent = "Source " + stamp(selected.start) + " – " + stamp(selected.end);
  }
  if (clip) {
    $("clearReframe").disabled = !selected.reframe?.length;
    $("clipVolume").value = selected.volume ?? 100;
    $("clipFadeIn").value = selected.fadeIn ?? 0;
    $("clipFadeOut").value = selected.fadeOut ?? 0;
    const item = media.get(selected.asset);
    $("clipName").textContent = item.name;
    $("stretchWide").checked = selected.stretch === true;
    $("speed").value = sliderPosition(selected.speed);
    $("speed").setAttribute("aria-valuetext",selected.speed + "×");
    $("speedValue").value = selected.speed;
    $("sourceIn").value = Number(selected.start.toFixed(3));
    $("sourceOut").value = Number(selected.end.toFixed(3));
    $("sourceIn").max = $("sourceOut").max = media.get(selected.asset).duration;
    cropFields();
    showLoomControls(selected.fx);
    $("clearCube").disabled = !selected.fx?.cube;
  }
  if (overlay) {
    $("copy").disabled = Boolean(selected.sticker);
    $("font").disabled = Boolean(selected.sticker);
    $("clearTrack").disabled = !selected.track?.length;
    for (const name of ["font", "size", "color", "background", "fill", "fillOpacity"]) $(name).value = selected[name];
    $("backgroundFields").hidden = selected.background === "none";
    $("copy").value = selected.text;
    $("start").max = $("end").max = duration();
    $("start").value = Number(selected.start.toFixed(3));
    $("end").value = Number(selected.end.toFixed(3));
    $("textEntrance").value = selected.entrance || "Off";
    $("textExit").value = selected.exit || "Off";
    $("textEntranceLength").value = selected.entranceLength ?? .5;
    $("textExitLength").value = selected.exitLength ?? .5;
    showTextLoomControls(selected.fx);
  }
  applyInspectorTab();
}

// Darkroom inspector tabs: show one group of controls at a time.
let inspectorTab = "edit";
function applyInspectorTab() {
  const groups = [...document.querySelectorAll(".inspector [data-tab]")];
  const shown = group => !group.closest("[hidden]");
  const available = new Set(groups.filter(shown).map(group => group.dataset.tab));
  const buttons = [...document.querySelectorAll("#inspectorTabs [data-show]")];
  if (!available.has(inspectorTab)) inspectorTab = buttons.map(button => button.dataset.show).find(name => available.has(name)) || "edit";
  for (const button of buttons) {
    button.hidden = !available.has(button.dataset.show);
    button.setAttribute("aria-selected",String(button.dataset.show === inspectorTab));
  }
  $("inspectorTabs").hidden = available.size < 2;
  for (const group of groups) group.classList.toggle("tab-off",available.size > 1 && group.dataset.tab !== inspectorTab);
}
for (const button of document.querySelectorAll("#inspectorTabs [data-show]")) {
  button.onclick = () => { inspectorTab = button.dataset.show; applyInspectorTab(); };
}

function select(item) {
  if (cropClip && item !== cropClip) endCrop();
  selected = item;
  inspector();
  timeline();
  paint();
}

function addMedia(item) {
  if (media.has(item.id)) return;
  media.set(item.id, item);
  const btn = document.createElement("div");
  btn.className = "asset";
  btn.draggable = true;
  btn.title = "Drag " + item.name + " onto the timeline";
  btn.innerHTML = '<span class="icon" aria-hidden="true">▶</span><span><strong></strong><small></small></span>';
  if (item.kind === "audio") btn.querySelector(".icon").textContent = "♫";
  if (item.kind === "sticker") btn.querySelector(".icon").textContent = "◇";
  if (item.kind === "video" || item.kind === "audio") {
    const icon = btn.querySelector(".icon");
    icon.classList.add(item.kind === "video" ? "thumb" : "wave");
    icon.style.backgroundImage = 'url("/timeline-art/' + (item.kind === "video" ? "strip" : "wave") + '/' + item.id + '")';
  }
  btn.querySelector("strong").textContent = item.name;
  btn.querySelector("small").textContent = item.kind === "sticker" ? "Sticker" : stamp(item.duration).slice(0, -4);
  btn.addEventListener("dragstart", event => {
    if (item.removing) { event.preventDefault(); return; }
    draggedMedia = item;
    event.dataTransfer.effectAllowed = "copy";
    if (item.kind === "video") event.dataTransfer.setData(clipDragType,item.id);
    if (item.kind === "sticker") event.dataTransfer.setData(stickerDragType,item.id);
    if (item.audio) event.dataTransfer.setData(audioDragType,item.id);
  });
  btn.addEventListener("dragend", () => {
    draggedMedia = null;
    clearClipDrop();
  });
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "asset-remove";
  remove.title = "Remove from Media";
  remove.setAttribute("aria-label","Remove " + item.name + " from Media");
  remove.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg>';
  remove.onclick = () => removeMedia(item);
  const row = document.createElement("div");
  row.id = "asset-" + item.id;
  row.className = "asset-row";
  const add = document.createElement("button");
  add.type = "button";
  add.className = "asset-add";
  add.textContent = "+";
  add.setAttribute("aria-label","Add "+item.name+" to the timeline");
  add.onclick = () => {
    if (item.kind === "audio") insertAudio(item);
    else if (item.kind === "sticker") addSticker(item);
    else insertClip(item);
  };
  row.append(btn,add,remove);
  $("assets").append(row);
}

async function removeMedia(item) {
  if (!token || item.removing) return;
  const status = $("importStatus");
  if ([...clips,...audioClips,...videoLayers,...(geniePlan?.forward || [])].some(clip => clip.asset === item.id) ||
      overlays.some(overlay => overlay.sticker === item.id)) {
    status.textContent = "Remove this item’s clips from the timeline and Sequence Genie first.";
    return;
  }
  item.removing = true;
  const row = $("asset-" + item.id);
  for (const button of row.querySelectorAll("button")) button.disabled = true;
  try {
    await api("/api/media/remove/" + item.id,{method:"POST",headers:{"X-Editor-Token":token}});
    media.delete(item.id);
    stickerSources.get(item.id)?.then(source => { source.decoder?.close(); source.image?.close(); }).catch(()=>{});
    stickerSources.delete(item.id);
    $("asset-" + item.id)?.remove();
    const sourceWasSelected = $("genieSource").value === item.id;
    refreshGenieSources();
    if (sourceWasSelected) selectGenieSource();
    status.textContent = item.name + " removed from Media.";
  } catch (error) {
    status.textContent = error.message;
    for (const button of row.querySelectorAll("button")) button.disabled = false;
  } finally {
    delete item.removing;
  }
}

async function preparePreview(item) {
  if (item.ready) return;
  if (!item.preparing) {
    item.preparing = (async () => {
      const job = await api("/api/preview/" + item.id, { method:"POST", headers:{"X-Editor-Token":token}, body:"" });
      if (!job.id) return;
      while (true) {
        await delay(120);
        const state = await api("/api/jobs/" + job.id);
        if (state.state === "done") return;
        if (state.state === "error") throw new Error(state.error);
      }
    })().then(() => { item.ready = true; }).finally(() => { item.preparing = null; });
  }
  await item.preparing;
}

let proxyQueue = Promise.resolve();
function queuePreview(item) {
  if (item.kind !== "video") return;
  proxyQueue = proxyQueue.then(() => media.get(item.id) === item && preparePreview(item)).catch(() => {});
}

async function insertClip(item, before = null, template = null) {
  if (item.kind !== "video") return;
  try {
    $("importStatus").textContent = "Preparing preview for " + item.name + "…";
    await preparePreview(item);
    if (item.removing || media.get(item.id) !== item) return;
    rememberEdit();
    setPlaying(false);
    const index = clips.indexOf(before);
    const startAt = index === -1 ? videoDuration() : base(before);
    const clip = {asset:item.id,start:0,end:item.duration,speed:1,crop:[0,0,0,0],
      ...structuredClone(template),id:++serial};
    if (index === -1) {
      clips.push(clip);
    } else {
      const added = length(clip);
      for (const layer of overlays) {
        // Keep existing captions attached to footage pushed later by the insert.
        if (layer.start >= startAt - .00001) {
          layer.start += added;
          layer.end += added;
        } else if (layer.end > startAt + .00001) {
          layer.end += added;
        }
      }
      clips.splice(index,0,clip);
    }
    select(clip);
    seek(startAt);
    $("importStatus").textContent = "";
  } catch (error) {
    $("importStatus").textContent = error.message;
  }
}

function insertAudio(item, at = null, template = null) {
  if (item.removing || media.get(item.id) !== item) return null;
  if (!item.audio || item.audioDuration < 1/30) {
    $("importStatus").textContent = item.name + " has no usable audio.";
    return null;
  }
  const placement = at === null ? {at:Math.max(0,...audioClips.map(audioEnd)),edge:null} :
    audioDropAt(at,template ? length(template) : item.audioDuration);
  at = placement.at;
  rememberEdit();
  setPlaying(false);
  const clip = {asset:item.id,start:0,end:item.audioDuration,speed:1,...template,id:++serial,at};
  const index = audioClips.findIndex(other => other.at > at);
  audioClips.splice(index === -1 ? audioClips.length : index,0,clip);
  select(clip);
  seek(at);
  showSnapLock(placement.edge,true);
  $("importStatus").textContent = "";
  return clip;
}

const clipDropZone = $("tracks");
const audioTrack = $("audioTrack");
const videoTrack = $("clipTrack");
const textTrack = $("textTrack");
const snapLanes = $("snapLanes");
let snapLockTimer = null;

function showSnapLock(edge, linger = false) {
  clearTimeout(snapLockTimer);
  snapLockTimer = null;
  const marker = $("snapLockMarker");
  const span = timelineSpan();
  const locked = edge !== null && span > 0 && snapLanes.checked;
  marker.hidden = !locked;
  clipDropZone.classList.toggle("snap-locked",locked);
  if (!locked) return;
  marker.style.left = clamp(edge/span,0,1)*100 + "%";
  marker.style.top = textTrack.offsetTop + "px";
  marker.style.height = textTrack.offsetHeight + $("layerTrack").offsetHeight + videoTrack.offsetHeight + audioTrack.offsetHeight + "px";
  if (linger) snapLockTimer = setTimeout(() => showSnapLock(null),300);
}
snapLanes.onchange = () => showSnapLock(null);

function videoCuts() {
  let last = 0;
  return clips.length ? [0,...clips.map(clip => last += length(clip))] : [];
}

function closestSnap(at, targets, secondsPerPixel) {
  if (!snapLanes.checked || !Number.isFinite(secondsPerPixel)) return null;
  let nearest = null, distance = secondsPerPixel*9;
  for (const target of targets) {
    const gap = Math.abs(target-at);
    if (gap <= distance) { nearest = target; distance = gap; }
  }
  return nearest;
}

function audioDropAt(at, span, moving = null) {
  const targets = videoCuts();
  const scale = duration()/clipDropZone.getBoundingClientRect().width;
  const start = closestSnap(at,targets,scale);
  const end = closestSnap(at+span,targets.filter(cut => cut >= span),scale);
  const alignEnd = end !== null && (start === null || Math.abs(end-at-span) < Math.abs(start-at));
  const edge = alignEnd ? end : start;
  const alignedAt = alignEnd ? end-span : (start ?? at);
  at = alignedAt;
  for (const clip of audioClips) {
    if (clip === moving) continue;
    if (at + span <= clip.at + .000001) break;
    at = Math.max(at,audioEnd(clip));
  }
  return {at,edge:Math.abs(at-alignedAt) < .000001 ? edge : null};
}

function dropPosition(clientX) {
  const bounds = clipDropZone.getBoundingClientRect();
  return bounds.width ? clamp((clientX-bounds.left)/bounds.width * timelineSpan(),0,duration()) : 0;
}

function audioDragPosition(clientX) {
  const at = dropPosition(clientX);
  if (movingAudio) return audioDropAt(Math.max(0,at-movingAudio.offset),length(movingAudio.clip),movingAudio.clip);
  if (draggedMedia) return audioDropAt(at,draggedMedia.audioDuration);
  return {at,edge:null};
}

function clipDropCut(clientX) {
  const total = duration();
  const at = dropPosition(clientX);
  let cut = 0;
  for (const clip of clips) {
    if (at < cut + length(clip)/2) return { before:clip, percent:cut/total*100 };
    cut += length(clip);
  }
  return { before:null, percent:total ? cut/total*100 : 0 };
}

function clearClipDrop() {
  $("clipDropMarker").hidden = true;
  clipDropZone.classList.remove("clip-drop-target");
  if (!snapLockTimer) showSnapLock(null);
}

clipDropZone.addEventListener("dragover", event => {
  const toAudio = audioTrack.contains(event.target);
  const types = event.dataTransfer.types;
  if (textTrack.contains(event.target) && types.includes(stickerDragType)) {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    return;
  }
  if (textTrack.contains(event.target) && movingText && types.includes(textDragType)) {
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const marker = $("clipDropMarker");
    const start = clamp(dropPosition(event.clientX)-movingText.offset,0,duration()-(movingText.item.end-movingText.item.start));
    marker.style.left = (duration() ? start/duration()*100 : 0) + "%";
    marker.hidden = false;
    showSnapLock(null);
    return;
  }
  const reorder = videoTrack.contains(event.target) && movingVideo && types.includes(videoReorderType);
  const directVideo = videoTrack.contains(event.target) && (types.includes("Files") || reorder);
  if (toAudio ? !(types.includes(audioDragType) || types.includes(audioClipDragType) || types.includes("Files")) : !types.includes(clipDragType) && !directVideo) {
    clearClipDrop();
    return;
  }
  event.preventDefault();
  event.dataTransfer.dropEffect = movingAudio || reorder ? "move" : "copy";
  const marker = $("clipDropMarker");
  const placement = toAudio ? audioDragPosition(event.clientX) : null;
  marker.style.left = (placement ? (duration() ? clamp(placement.at/duration(),0,1)*100 : 0) : clipDropCut(event.clientX).percent) + "%";
  showSnapLock(placement?.edge ?? null);
  marker.hidden = placement?.edge != null;
  clipDropZone.classList.add("clip-drop-target");
});
clipDropZone.addEventListener("dragleave", event => {
  if (!clipDropZone.contains(event.relatedTarget)) clearClipDrop();
});
clipDropZone.addEventListener("drop", event => {
  if (textTrack.contains(event.target) && event.dataTransfer.types.includes(stickerDragType)) {
    event.preventDefault();
    const item = media.get(event.dataTransfer.getData(stickerDragType));
    if (item?.kind === "sticker") addSticker(item,dropPosition(event.clientX));
    return;
  }
  if (videoTrack.contains(event.target) && movingVideo &&
      event.dataTransfer.getData(videoReorderType) === String(movingVideo.id)) {
    event.preventDefault();
    clearClipDrop();
    reorderVideo(movingVideo,clipDropCut(event.clientX).before);
    movingVideo = null;
    return;
  }
  if (textTrack.contains(event.target) && movingText && event.dataTransfer.getData(textDragType) === String(movingText.item.id)) {
    event.preventDefault();
    clearClipDrop();
    const {item,offset} = movingText;
    movingText = null;
    if (!overlays.includes(item)) return;
    rememberEdit();
    const span = item.end-item.start;
    item.start = clamp(dropPosition(event.clientX)-offset,0,Math.max(0,duration()-span));
    item.end = item.start+span;
    setPlaying(false);
    select(item);
    seek(item.start);
    return;
  }
  if (audioTrack.contains(event.target)) {
    event.preventDefault();
    clearClipDrop();
    if (movingAudio && event.dataTransfer.getData(audioClipDragType) === String(movingAudio.clip.id)) {
      const clip = movingAudio.clip;
      const placement = audioDragPosition(event.clientX);
      movingAudio = null;
      if (!audioClips.includes(clip)) return;
      rememberEdit();
      setPlaying(false);
      clip.at = placement.at;
      audioClips.sort((a,b) => a.at-b.at);
      select(clip);
      seek(placement.at);
      showSnapLock(placement.edge,true);
      return;
    }
    const at = dropPosition(event.clientX);
    if (event.dataTransfer.files.length) importFiles([...event.dataTransfer.files],{lane:"audio",at});
    else {
      const audio = media.get(event.dataTransfer.getData(audioDragType));
      if (audio) insertAudio(audio,at);
    }
    return;
  }
  if (videoTrack.contains(event.target) && event.dataTransfer.files.length) {
    event.preventDefault();
    clearClipDrop();
    importFiles([...event.dataTransfer.files],{lane:"video",before:clipDropCut(event.clientX).before});
    return;
  }
  if (!event.dataTransfer.types.includes(clipDragType)) return;
  event.preventDefault();
  clearClipDrop();
  const item = media.get(event.dataTransfer.getData(clipDragType));
  if (item) insertClip(item,clipDropCut(event.clientX).before);
});

async function importFiles(files, placement = null) {
  if (!token || !files.length) return;
  let audioAt = placement?.at;
  for (const file of files) {
    try {
      $("importStatus").textContent = "Importing " + file.name + "…";
      const item = await api("/api/media", {method:"POST", headers:{"X-Editor-Token":token,
        "X-Media-Name":encodeURIComponent(file.name)}, body:file});
      addMedia(item);
      queuePreview(item);
      if (placement?.lane === "audio") {
        const added = insertAudio(item,audioAt);
        if (added) audioAt = audioEnd(added);
      } else if (placement?.lane === "video" && item.kind === "video") {
        await insertClip(item,placement.before);
      } else {
        $("importStatus").textContent = item.name + " added to Media." + (placement ? " Drag it to the Audio lane." : "");
      }
    } catch (error) {
      $("importStatus").textContent = error.message;
    }
  }
}

function addText() {
  setPlaying(false);
  const total = duration();
  if (!total) return;
  rememberEdit();
  const start = Math.min(time, Math.max(0, total - 1));
  const overlay = { id:++serial, text:"Your text", font:"Arial", size:Math.round(canvas.width / 12),
    color:"#ffffff", background:"none", fill:"#000000", fillOpacity:78,
    x:.5, y:.72, start, end:Math.min(total, start + 3) };
  overlays.push(overlay);
  select(overlay);
  seek(start);
  $("copy").focus();
  $("copy").select();
}

async function addSticker(item, at = time) {
  try {
    await stickerSource(item.id);
    if (media.get(item.id) !== item || !duration()) return;
    const start = clamp(at,0,Math.max(0,duration()-1/30));
    rememberEdit();
    setPlaying(false);
    const overlay = {id:++serial,sticker:item.id,text:"",font:"Arial",size:Math.min(400,Math.round(canvas.width*.24)),
      color:"#ffffff",background:"none",fill:"#000000",fillOpacity:78,x:.5,y:.5,start,end:Math.min(duration(),start+3)};
    overlays.push(overlay);
    select(overlay);
    seek(start);
  } catch (error) {
    $("editStatus").textContent = error.message;
  }
}
$("addSticker").onclick = () => $("stickerFile").click();
$("stickerFile").onchange = async event => {
  const file = event.target.files[0], at = time;
  event.target.value = "";
  if (!file) return;
  try {
    const item = await api("/api/media",{method:"POST",headers:{"X-Editor-Token":token,
      "X-Media-Name":encodeURIComponent(file.name)},body:file});
    if (item.kind !== "sticker") throw Error("Choose a PNG or animated GIF.");
    addMedia(item);
    await addSticker(item,at);
  } catch (error) {
    $("editStatus").textContent = error.message;
  }
};

function split() {
  setPlaying(false);
  const audio = audioClips.includes(selected) ? selected :
    !locate(time) ? audioClips.find(clip => clip.at <= time && time < audioEnd(clip)) : null;
  const hit = audio ? {clip:audio,start:audio.at,end:audioEnd(audio)} : locate(time);
  if (!hit) return;
  const { clip, start, end } = hit;
  if (time - start < 1 / 30 || end - time < 1 / 30) {
    $("editStatus").textContent = "Move the playhead inside a clip to split it.";
    return;
  }
  $("editStatus").textContent = "";
  const cut = clip.start + (time - start) * clip.speed;
  if (cut - clip.start < .02 || clip.end - cut < .02) return;
  rememberEdit();
  const right = { ...clip, id:++serial, start:cut };
  if (audio) right.at = time;
  else right.crop = [...clip.crop];
  clip.end = cut;
  const lane = audio ? audioClips : clips;
  lane.splice(lane.indexOf(clip) + 1, 0, right);
  select(right);
  seek(time);
}

function pasteTimelineClip() {
  const copy = clipClipboard;
  if (!copy) return;
  if (copy.asset) {
    const item = media.get(copy.asset);
    if (!item) return;
    if (copy.blend) {
      const span = Math.min(copy.end-copy.start,layerRoom(time));
      if (span >= 1/30 && videoLayers.length < 32) {
        rememberEdit();
        const layer = {...copy,id:++serial,at:time,end:copy.start+span};
        videoLayers.push(layer);
        select(layer);
      }
    } else if (copy.crop) {
      const hit = locate(time);
      const next = hit && time > hit.start + .001 ? clips[clips.indexOf(hit.clip)+1] : hit?.clip;
      insertClip(item,next,copy);
    } else insertAudio(item,time,copy);
    return;
  }
  if (time >= duration()) return;
  rememberEdit();
  const text = {...structuredClone(copy),id:++serial,start:time,end:Math.min(duration(),time+copy.end-copy.start)};
  overlays.push(text);
  select(text);
}

function reorderVideo(clip, before) {
  const source = clips.indexOf(clip);
  const target = before ? clips.indexOf(before) : clips.length;
  if (source < 0 || target < 0 || target === source || target === source+1) return;
  rememberEdit();
  setPlaying(false);
  const starts = new Map(clips.map(item => [item,base(item)]));
  const connected = [...overlays.map(item => ({item,key:"start"})),...markers.filter(item => !item.beat).map(item => ({item,key:"at"}))]
    .map(({item,key}) => ({item,key,clip:locate(item[key])?.clip}));
  clips.splice(source,1);
  clips.splice(target > source ? target-1 : target,0,clip);
  const newStarts = new Map(clips.map(item => [item,base(item)]));
  for (const connection of connected) {
    if (!connection.clip) continue;
    const offset = newStarts.get(connection.clip)-starts.get(connection.clip);
    connection.item[connection.key] += offset;
    if (connection.key === "start") connection.item.end += offset;
  }
  select(clip);
  seek(newStarts.get(clip));
}

async function analyzeSelectedClip(mode) {
  const clip = selected;
  if (!clips.includes(clip)) return;
  const {start,end,asset} = clip;
  const original = captureEdit().data;
  const status = $("editStatus");
  const controls = [$("detectScenes"),$("removeSilence")];
  controls.forEach(button => button.disabled = true);
  status.textContent = mode === "scenes" ? "Detecting scene changes…" : "Finding quiet sections…";
  try {
    const {points} = await api("/api/analyze-clip",{method:"POST",
      headers:{"Content-Type":"application/json","X-Editor-Token":token},
      body:JSON.stringify({asset,start,end,mode,threshold:mode === "scenes" ? .3 : $("silenceThreshold").valueAsNumber})});
    if (original !== captureEdit().data || !clips.includes(clip)) {
      status.textContent = "The edit changed during analysis. Run it again.";
      return;
    }
    const min = Math.max(.02,clip.speed/30);
    const cuts = [];
    let previous = start;
    for (const point of points) {
      const [lo,hi] = mode === "scenes" ? [start+point,start+point] :
        [start+point[0]+.065,start+point[1]-.065];
      if (lo-previous < min || end-hi < min || hi < lo) continue;
      cuts.push([lo,hi]);
      previous = hi;
    }
    if (!cuts.length) {
      status.textContent = mode === "scenes" ? "No scene cuts found." : "No removable pauses found.";
      return;
    }
    rememberEdit();
    applyClipCuts(clip,cuts);
    status.textContent = cuts.length + (mode === "scenes" ? " scene cuts added." : " quiet sections removed.");
  } catch (error) {
    status.textContent = error.message;
  } finally {
    controls.forEach(button => button.disabled = false);
  }
}

function applyClipCuts(clip,cuts) {
  setPlaying(false);
  const origin = base(clip);
  const bounds = [clip.start,...cuts.flat(),clip.end];
  const pieces = [];
  for (let i=0;i<bounds.length;i+=2) {
    if (bounds[i+1]-bounds[i] >= .02) {
      pieces.push({...clip,id:++serial,start:bounds[i],end:bounds[i+1],crop:[...clip.crop]});
    }
  }
  for (const [lo,hi] of cuts.toReversed()) {
    if (hi <= lo) continue;
    const at = origin+(lo-clip.start)/clip.speed;
    const removed = (hi-lo)/clip.speed;
    remapText(at,removed,0);
    for (const marker of markers) if (marker.at > at) marker.at = Math.max(at,marker.at-removed);
  }
  clips.splice(clips.indexOf(clip),1,...pieces);
  select(pieces[0] ?? null);
  seek(origin);
}

$("detectScenes").onclick = () => analyzeSelectedClip("scenes");
$("removeSilence").onclick = () => analyzeSelectedClip("silence");
$("silenceThreshold").oninput = () => { $("silenceDuration").value = $("silenceThreshold").value + " s"; };
$("detectBeats").onclick = async () => {
  const clip = selected, button = $("detectBeats"), status = $("editStatus");
  if (!audioClips.includes(clip)) return;
  button.disabled = true;
  status.textContent = "Detecting beats…";
  const {asset,start,end,at} = clip;
  try {
    const result = await api("/api/beats",{method:"POST",headers:{"Content-Type":"application/json","X-Editor-Token":token},
      body:JSON.stringify({asset,start,end})});
    if (!audioClips.includes(clip) || clip.start !== start || clip.end !== end || clip.at !== at) {
      throw Error("The source clip changed. Run beat detection again.");
    }
    const points = result.points.slice(0,1000-markers.length);
    if (points.length) {
      rememberEdit();
      markers.push(...points.map((point,index) => ({at:at+point,name:"Beat "+(index+1),color:"#f2b75e",beat:true})));
      timeline();
    }
    status.textContent = points.length ? points.length + " beat markers added." : "No beat markers added.";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
};
$("splitBeats").onclick = () => {
  if (!clips.includes(selected)) return;
  const clip = selected, origin = base(clip);
  const points = markers.filter(marker => marker.beat).map(marker => clip.start+(marker.at-origin)*clip.speed)
    .filter(point => point-clip.start >= .04 && clip.end-point >= .04).sort((a,b) => a-b);
  const cuts = [];
  for (const point of points) if (!cuts.length || point-cuts.at(-1)[0] >= .04) cuts.push([point,point]);
  if (!cuts.length) { $("editStatus").textContent = "No beat markers in this clip."; return; }
  rememberEdit();
  applyClipCuts(clip,cuts);
};
$("genieUseBeat").onclick = () => {
  const points = markers.filter(marker => marker.beat).map(marker => marker.at).sort((a,b) => a-b);
  const gaps = points.slice(1).map((point,index) => point-points[index])
    .filter(gap => gap >= .3 && gap <= 1.1).sort((a,b) => a-b);
  const beat = gaps[Math.floor(gaps.length/2)];
  if (!beat) return;
  $("genieLength").value = beat.toFixed(3);
  $("genieLength").dispatchEvent(new Event("change"));
};

function applyBeatPulse(item, start, span, property, rest, hit) {
  const beatTimes = [...new Set(markers.filter(marker => marker.beat && marker.at >= start && marker.at < start+span)
    .map(marker => Math.round((marker.at-start)*1000)/1000))].sort((a,b)=>a-b).slice(0,110);
  if (!beatTimes.length) {
    $("editStatus").textContent = "Detect beats on the Audio lane first.";
    return false;
  }
  const keys = beatTimes[0] > 0 ? [{at:0,value:rest,ease:"linear"}] : [];
  for (const [index,at] of beatTimes.entries()) {
    keys.push({at,value:hit,ease:"hold"});
    const end = Math.min(span,at+.16,beatTimes[index+1] ?? Infinity);
    if (end > at && end < (beatTimes[index+1] ?? Infinity)) keys.push({at:end,value:rest,ease:"out"});
  }
  rememberEdit();
  item.motion = {...item.motion,[property]:keys};
  return true;
}

function videoLoomAt(clip, elapsed) {
  if (!clip.motion?.strength?.length || !clip.fx) return clip.fx;
  return {...clip.fx,strength:motionValue(clip,"strength",elapsed)/100};
}

$("beatLoom").onclick = () => {
  if (!clips.includes(selected) || !applyBeatPulse(selected,base(selected),length(selected),"strength",0,72)) return;
  const organic = selected.fx?.organic;
  selected.fx = {...loomDefaults,...selected.fx,organic:organic && organic !== "Off" ? organic : organicStyles[0]};
  previewFx.reset();
  inspector(); timeline(); paint();
};
$("beatText").onclick = () => {
  if (overlays.includes(selected) &&
      applyBeatPulse(selected,selected.start,selected.end-selected.start,"scale",100,121)) {
    inspector(); paint();
  }
};

function showTaskProgress(bar,status,job) {
  const percent = Number.isFinite(job.progress) ? Math.round(job.progress) : null;
  if (percent === null) bar.removeAttribute("value");
  else bar.value = percent;
  bar.hidden = false;
  const message = job.message + (percent === null ? "" : " " + percent + "%");
  if (status.textContent !== message) status.textContent = message;
}

async function waitForTask(id,bar,status,active=()=>true) {
  while (active()) {
    const job = await api("/api/jobs/" + id);
    if (!active()) return null;
    if (job.state === "error") throw Error(job.error);
    if (job.state === "done") return job;
    showTaskProgress(bar,status,job);
    await delay(350);
  }
  return null;
}

let transcript = null;
const transcriptControls = ["markTranscriptCuts","markFillers","cutWords","addCaptions"];
const wordForm = $("correctWordForm");
const wordInput = $("correctWordText");
let editingWord = null;
let markingCuts = false;

function finishWordCorrection() {
  if (editingWord !== null) {
    const button = $("transcriptWords").children[editingWord];
    const replacement = wordInput.value.trim().replace(/\s+/g," ");
    if (replacement) transcript.words[editingWord].text = button.textContent = replacement;
    delete button.dataset.editing;
    editingWord = null;
  }
  stopAudition("transcript");
  wordForm.hidden = true;
}

wordForm.onsubmit = event => {
  event.preventDefault();
  const button = $("transcriptWords").children[editingWord];
  finishWordCorrection();
  button?.focus();
};

function showTranscriptMode() {
  $("markTranscriptCuts").setAttribute("aria-pressed",String(markingCuts));
  $("transcriptStatus").textContent = markingCuts
    ? "Select words to cut from the clip, then choose Cut selected."
    : "Select a word to play or correct it. Add captions uses the corrected text.";
}

$("auditionWord").onclick = () => {
  const session = currentTranscript();
  const word = session?.words[editingWord];
  if (!word) return;
  const next = session.words[editingWord + 1];
  const start = clamp(session.start + (word.playStart ?? word.start),session.start,session.end);
  const stop = word.playEnd ?? Math.min(word.end,next?.start ?? word.end);
  const end = clamp(session.start + stop,start,session.end);
  if (end-start < .02) {
    $("transcriptStatus").textContent = "Whisper could not isolate this word. Try playing the surrounding audio.";
    return;
  }
  const segment = {asset:session.clip.asset,start,end,speed:1,fadeIn:.004,fadeOut:.006};
  startAudition("transcript",[segment],0,()=>{},error => {
    if (error && $("transcriptDialog").open) $("transcriptStatus").textContent = error;
  });
};

$("markTranscriptCuts").onclick = () => {
  finishWordCorrection();
  markingCuts = !markingCuts;
  showTranscriptMode();
};

function markTranscriptWord(session,index,marked) {
  if (marked) session.removed.add(index);
  else session.removed.delete(index);
  $("transcriptWords").children[index].setAttribute("aria-pressed",String(marked));
}

$("transcriptDialog").addEventListener("close",finishWordCorrection);
$("closeTranscript").onclick = () => $("transcriptDialog").close();
$("transcribeClip").onclick = async () => {
  const clip = selected;
  if (!clips.includes(clip)) return;
  setPlaying(false);
  const {asset,start,end} = clip;
  if (transcript?.clip === clip && transcript.start === start && transcript.end === end && transcript.words.length) {
    $("transcriptDialog").showModal();
    return;
  }
  finishWordCorrection();
  markingCuts = false;
  $("markTranscriptCuts").setAttribute("aria-pressed","false");
  const session = {clip,start,end,words:[],removed:new Set()};
  transcript = session;
  const status = $("transcriptStatus");
  const host = $("transcriptWords");
  host.replaceChildren();
  transcriptControls.forEach(id => { $(id).disabled = true; });
  $("transcriptDialog").showModal();
  const bar = $("transcriptProgress");
  const active = () => transcript === session && $("transcriptDialog").open;
  showTaskProgress(bar,status,{message:"Preparing audio…"});
  try {
    const {id} = await api("/api/transcribe",{method:"POST",
      headers:{"Content-Type":"application/json","X-Editor-Token":token},body:JSON.stringify({asset,start,end})});
    const job = await waitForTask(id,bar,status,active);
    if (!job) return;
    session.words = job.words;
    if (job.words.length) showTranscriptMode();
    else status.textContent = "No speech detected.";
    transcriptControls.forEach(id => { $(id).disabled = !job.words.length; });
    job.words.forEach((word,index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = word.text;
      button.title = stamp(word.start);
      button.setAttribute("aria-pressed","false");
      button.onclick = () => {
        finishWordCorrection();
        if (markingCuts) {
          markTranscriptWord(session,index,!session.removed.has(index));
          return;
        }
        editingWord = index;
        button.dataset.editing = "";
        wordInput.value = word.text;
        wordForm.hidden = false;
        wordInput.focus();
        wordInput.select();
      };
      host.append(button);
    });
  } catch (error) {
    if (active()) status.textContent = error.message;
  } finally {
    if (transcript === session) bar.hidden = true;
  }
};

$("markFillers").onclick = () => {
  finishWordCorrection();
  markingCuts = true;
  showTranscriptMode();
  transcript.words.forEach((word,index) => {
    if (/^(?:u+m+|u+h+|e+r+m*|h+m+)[,.!?]*$/i.test(word.text)) {
      markTranscriptWord(transcript,index,true);
    }
  });
};

function currentTranscript() {
  const {clip,start,end} = transcript;
  if (clips.includes(clip) && clip.start === start && clip.end === end) return transcript;
  $("transcriptStatus").textContent = "The source clip changed. Transcribe it again.";
  return null;
}

$("cutWords").onclick = () => {
  const session = currentTranscript();
  if (!session || !session.removed.size) return;
  const {clip,start,end,words,removed} = session;
  const cuts = [];
  for (const index of Array.from(removed).sort((a,b) => a-b)) {
    const lo = clamp(start+words[index].start,start,end);
    const hi = clamp(start+words[index].end,lo,end);
    if (hi-lo < .015) continue;
    const previous = cuts.at(-1);
    if (previous && lo-previous[1] < .04) previous[1] = Math.max(previous[1],hi);
    else cuts.push([lo,hi]);
  }
  if (!cuts.length) return;
  rememberEdit();
  $("transcriptDialog").close();
  applyClipCuts(clip,cuts);
};

$("addCaptions").onclick = () => {
  finishWordCorrection();
  const session = currentTranscript();
  if (!session) return;
  const {clip,words} = session;
  const origin = base(clip), limit = origin+length(clip), captions = [];
  const bouncing = $("bounceCaptions").checked;
  let group = [];
  const addCaption = () => {
    if (!group.length) return;
    const start = clamp(origin+group[0].start/clip.speed,origin,limit);
    const end = clamp(origin+group.at(-1).end/clip.speed,start,limit);
    if (end-start >= .02) captions.push({id:++serial,text:group.map(word=>word.text).join(" "),start,end,
      font:"Arial",size:Math.round(canvas.width*.045),color:"#ffffff",fill:"#000000",fillOpacity:76,
      background:"box",x:.5,y:.86,
      captionBeats:bouncing ? group.flatMap(word =>
        word.text.trim().split(/\s+/u).map(() => clamp(origin+word.start/clip.speed,start,end)-start)
      ) : undefined});
    group = [];
  };
  for (const word of words) {
    if (group.length >= (canvas.width < canvas.height ? 5 : 8) ||
        (group.length && word.start-group.at(-1).end > .5)) addCaption();
    group.push(word);
    if (/[.!?]$/.test(word.text)) addCaption();
  }
  addCaption();
  if (!captions.length) return;
  rememberEdit();
  overlays.push(...captions);
  $("transcriptDialog").close();
  select(captions[0]);
  seek(captions[0].start);
};

function pasteAttributes() {
  if (!clipClipboard?.crop || !clips.includes(selected)) return;
  changeClip(() => {
    selected.crop = [...clipClipboard.crop];
    selected.stretch = clipClipboard.stretch === true;
    selected.speed = clipClipboard.speed;
    selected.fx = structuredClone(clipClipboard.fx);
    selected.volume = clipClipboard.volume ?? 100;
    selected.fadeIn = clipClipboard.fadeIn ?? 0;
    selected.fadeOut = clipClipboard.fadeOut ?? 0;
  });
}

function shuttleEdit(key) {
  const previous = shuttle;
  const wasPlaying = playing;
  setPlaying(false);
  if (key === "k" || !duration()) return;
  const direction = key === "j" ? -1 : 1;
  shuttle = !previous && wasPlaying && direction > 0 ? 2 :
    Math.sign(previous) === direction ? direction * Math.min(8,Math.abs(previous)*2) : direction;
  if (shuttle === 1) {
    setPlaying(true);
    return;
  }
  let last = performance.now();
  shuttleTimer = setInterval(() => {
    const now = performance.now();
    seek(time+(now-last)/1000*shuttle);
    last = now;
    if (time <= 0 || time >= duration()) setPlaying(false);
  },50);
}

function trimAtPlayhead(side) {
  if (overlays.includes(selected) && time >= selected.start && time <= selected.end) {
    setTimeField(side,time);
    return;
  }
  if (audioClips.includes(selected) && time > selected.at && time < audioEnd(selected)) {
    rememberEdit();
    setPlaying(false);
    const clip = selected;
    const sourceTime = clip.start+time-clip.at;
    if (side === "start") {
      clip.start = Math.min(sourceTime,clip.end-1/30);
      clip.at = time-(sourceTime-clip.start);
    } else clip.end = Math.max(sourceTime,clip.start+1/30);
    select(clip);
    return;
  }
  const hit = locate(time);
  if (!hit || time <= hit.start || time >= hit.end) return;
  const {clip,start} = hit;
  rememberEdit();
  setPlaying(false);
  const original = {start:clip.start,end:clip.end};
  setClipEdge(clip,side,clip.start+(time-start)*clip.speed);
  trimOverlayTimes(clip,start,original.start,original.end);
  select(clip);
  seek(side === "start" ? start : start+length(clip));
}

let editingMarker = null, markerTime = 0;
function editMarker(marker = null) {
  if (!duration() || (!marker && markers.length >= 1000)) return;
  setPlaying(false);
  editingMarker = marker;
  markerTime = marker?.at ?? time;
  $("markerName").value = marker?.name ?? "Marker " + (markers.length+1);
  $("markerColor").value = marker?.color ?? "#c084fc";
  $("removeMarker").hidden = !marker;
  $("markerDialog").showModal();
  $("markerName").select();
}

$("cancelMarker").onclick = () => $("markerDialog").close();
$("removeMarker").onclick = () => {
  if (!markers.includes(editingMarker)) return;
  rememberEdit();
  markers.splice(markers.indexOf(editingMarker),1);
  $("markerDialog").close();
  timeline();
};
$("markerForm").onsubmit = event => {
  event.preventDefault();
  const name = $("markerName").value.trim();
  if (!name) return;
  rememberEdit();
  const marker = {at:markerTime,name,color:$("markerColor").value};
  if (editingMarker) Object.assign(editingMarker,marker);
  else markers.push(marker);
  $("markerDialog").close();
  timeline();
};

function remapText(begin, oldLength, newLength) {
  const end = begin + oldLength;
  const translate = value => {
    if (value <= begin) return value;
    if (value >= end) return value + newLength - oldLength;
    return begin + (value - begin) * newLength / oldLength;
  };
  overlays.forEach(item => {
    item.start = Math.max(0, translate(item.start));
    item.end = Math.max(item.start, translate(item.end));
  });
  for (let i = overlays.length - 1; i >= 0; i--) {
    if (overlays[i].end - overlays[i].start < .001) overlays.splice(i, 1);
  }
}

function removeSelection() {
  if (!selected) return;
  rememberEdit();
  setPlaying(false);
  const clipIndex = clips.indexOf(selected);
  const audioIndex = audioClips.indexOf(selected);
  if (clipIndex !== -1) {
    const begin = base(selected);
    const removed = length(selected);
    remapText(begin, removed, 0);
    clips.splice(clipIndex, 1);
    time = time < begin ? time : Math.max(begin, time - removed);
  } else if (audioIndex !== -1) {
    audioClips.splice(audioIndex,1);
  } else if (videoLayers.includes(selected)) {
    videoLayers.splice(videoLayers.indexOf(selected),1);
  } else if (overlays.includes(selected)) {
    overlays.splice(overlays.indexOf(selected), 1);
  }
  select(null);
  seek(time);
}

function layerRoom(at, except = null) {
  let end = duration();
  for (const layer of videoLayers) {
    if (layer === except) continue;
    if (at >= layer.at && at < layer.at+layer.end-layer.start-.00001) return 0;
    if (layer.at >= at) end = Math.min(end,layer.at);
  }
  return Math.max(0,end-at);
}

$("addLayer").onclick = () => {
  if (!clips.includes(selected) || videoLayers.length >= 32) return;
  const {asset,start,end} = selected;
  const at = time, span = Math.min(end-start,layerRoom(at));
  if (span < 1/30) { $("editStatus").textContent = "Move the playhead to an empty part of the overlay lane."; return; }
  rememberEdit();
  const layer = {id:++serial,asset,start,end:start+span,at,speed:1,blend:"normal",opacity:100,mask:0,
    keyEnabled:false,key:"#00ff00",tolerance:16};
  videoLayers.push(layer);
  select(layer);
};
for (const [id,key,min,max] of [["layerStart","at",0,86400],["layerLength","span",1/30,86400],
  ["layerOpacity","opacity",0,100],["layerMask","mask",0,48],["layerTolerance","tolerance",1,80],
  ["layerBlend","blend"],["layerKey","key"],["layerKeyEnabled","keyEnabled"]]) {
  $(id).onchange = () => {
    if (!videoLayers.includes(selected)) return;
    const input = $(id);
    const value = min === undefined ? (input.type === "checkbox" ? input.checked : input.value) :
      clamp(input.valueAsNumber || 0,min,max);
    const at = key === "at" ? value : selected.at;
    const available = layerRoom(at,selected);
    if ((key === "at" || key === "span") && available < 1/30) {
      $("editStatus").textContent = "Choose an empty part of the overlay lane.";
      inspector();
      return;
    }
    rememberEdit();
    if (key === "at" || key === "span") {
      const span = key === "span" ? value : selected.end-selected.start;
      selected.at = at;
      selected.end = selected.start+Math.min(span,available,media.get(selected.asset).duration-selected.start);
    } else selected[key] = value;
    inspector(); timeline(); paint();
  };
}

function changeClip(update) {
  if (!clips.includes(selected)) return;
  rememberEdit();
  const start = base(selected);
  const previous = length(selected);
  update();
  const current = length(selected);
  if (previous !== current) remapText(start, previous, current);
  setPlaying(false);
  inspector();
  timeline();
  seek(clamp(time, start, start + current - .001));
}

function trimOverlayTimes(clip, begin, oldStart, oldEnd) {
  const priorLength = (oldEnd - oldStart) / clip.speed;
  const newLength = length(clip);
  const translate = value => {
    if (value < begin) return value;
    if (value >= begin + priorLength) return value + newLength - priorLength;
    return begin + clamp(value - begin + (oldStart - clip.start) / clip.speed,0,newLength);
  };
  for (let index = overlays.length - 1; index >= 0; index--) {
    const layer = overlays[index];
    layer.start = Math.max(0,translate(layer.start));
    layer.end = Math.max(layer.start,translate(layer.end));
    if (layer.end - layer.start < .001) overlays.splice(index,1);
  }
}

function setClipEdge(clip, side, value) {
  const limit = Math.min(.04,media.get(clip.asset).duration);
  clip[side] = side === "start" ? clamp(value,0,Math.max(0,clip.end-limit)) :
    clamp(value,Math.min(clip.start+limit,media.get(clip.asset).duration),media.get(clip.asset).duration);
}

function startTrim(event, clip, side) {
  if (event.button !== 0 || trim) return;
  event.preventDefault();
  event.stopPropagation();
  setPlaying(false);
  const tracks = $("tracks");
  tracks.setPointerCapture(event.pointerId);
  const audio = audioClips.includes(clip);
  const text = overlays.includes(clip);
  const span = duration();
  trim = {clip,side,audio,text,id:event.pointerId,start:clip.start,end:clip.end,x:event.clientX,
    scroll:timelineViewport.scrollLeft,time,duration:span,scale:span/tracks.getBoundingClientRect().width,
    begin:audio ? clip.at : text ? clip.start : base(clip),history:captureEdit()};
  tracks.classList.add("trimming");
  select(clip);
}

function finishTrim(cancel) {
  if (!trim) return;
  const {clip,side,audio,text,begin,start,end,snapEdge,scrollFrame,time:before,history} = trim;
  if (scrollFrame) cancelAnimationFrame(scrollFrame);
  trim = null;
  $("tracks").classList.remove("trimming");
  if (cancel) {
    Object.assign(clip,{start,end});
    if (audio) clip.at = begin;
  } else if (!audio && !text) trimOverlayTimes(clip,begin,start,end);
  if (!cancel && history.data !== captureEdit().data) recordEdit(history);
  select(clip);
  if (text) seek(cancel ? before : side === "start" ? clip.start : Math.max(clip.start,clip.end-.001));
  else seek((audio ? clip.at : begin) + (side === "start" ? 0 : Math.max(0,length(clip)-.002)));
  showSnapLock(cancel ? null : (snapEdge ?? null),true);
  $("editStatus").textContent = "";
}

function updateTrim(clientX) {
  const {clip,side,audio,text,begin,x,scale,scroll} = trim;
  const shift = (clientX - x + timelineViewport.scrollLeft - scroll) * scale;
  if (text) {
    const movingEdge = trim[side] + shift;
    const lo = side === "start" ? 0 : Math.min(trim.end,trim.start+.001);
    const hi = side === "start" ? Math.max(trim.start,trim.end-.001) : duration();
    const targets = [...videoCuts(),...audioClips.flatMap(other => [other.at,audioEnd(other)]),0,duration()];
    const snapped = closestSnap(movingEdge,targets.filter(at => at >= lo && at <= hi),scale);
    clip[side] = snapped ?? clamp(movingEdge,lo,hi);
    trim.snapEdge = snapped;
    inspector();
    timeline();
    showSnapLock(snapped);
    seek(side === "start" ? clip.start : Math.max(clip.start,clip.end-.001));
    $("editStatus").textContent = (side === "start" ? "In " : "Out ") + stamp(clip[side]);
    return;
  }
  let value = trim[side] + shift * clip.speed;
  const startMoves = audio && side === "start";
  const ripples = !audio && side === "start";
  // A video in-trim keeps the cut on its left fixed and moves the cut on its right.
  const movingEdge = ripples ? begin+(trim.end-value)/clip.speed : begin+(value-trim.start)/clip.speed;
  const targets = audio ? videoCuts() : audioClips.flatMap(other => [other.at,audioEnd(other)]);
  const snapped = closestSnap(movingEdge,targets,scale);
  if (snapped !== null) {
    value = ripples ? trim.end-(snapped-begin)*clip.speed : trim.start+(snapped-begin)*clip.speed;
  }
  if (audio) {
    const index = audioClips.indexOf(clip);
    const previous = audioClips[index-1], next = audioClips[index+1];
    if (startMoves) {
      clip.start = clamp(value,Math.max(0,trim.start + (previous ? audioEnd(previous) : 0) - begin),clip.end-1/30);
      clip.at = begin + clip.start - trim.start;
    } else {
      clip.end = clamp(value,clip.start+1/30,Math.min(media.get(clip.asset).audioDuration,next ? clip.start+next.at-clip.at : Infinity));
    }
  } else setClipEdge(clip,side,value);
  const finalEdge = startMoves ? clip.at : (audio ? audioEnd(clip) : begin+length(clip));
  trim.snapEdge = snapped !== null && Math.abs(finalEdge-snapped) < .000001 ? snapped : null;
  inspector();
  timeline();
  showSnapLock(trim.snapEdge);
  seek((audio ? clip.at : begin) + (side === "start" ? 0 : Math.max(0,length(clip)-.002)));
  $("editStatus").textContent = (side === "start" ? "In " : "Out ") + stamp(clip[side]);
}
$("tracks").addEventListener("pointermove", event => {
  if (!trim || event.pointerId !== trim.id) return;
  trim.lastX = event.clientX;
  updateTrim(event.clientX);
  if (!trim.scrollFrame && timelineZoom > 1) trim.scrollFrame = requestAnimationFrame(scrollTrimEdge);
});

function scrollTrimEdge() {
  if (!trim) return;
  trim.scrollFrame = null;
  const {left,right} = timelineViewport.getBoundingClientRect();
  const pointer = trim.lastX;
  const step = pointer < left + 24 ? -clamp((left+24-pointer)/3,2,20) :
    pointer > right - 24 ? clamp((pointer-right+24)/3,2,20) : 0;
  const old = timelineViewport.scrollLeft;
  if (!step) return;
  timelineViewport.scrollLeft += step;
  if (timelineViewport.scrollLeft === old) return;
  updateTrim(pointer);
  trim.scrollFrame = requestAnimationFrame(scrollTrimEdge);
}

$("tracks").addEventListener("pointerup", event => { if (trim?.id === event.pointerId) finishTrim(false); });
$("tracks").addEventListener("lostpointercapture", event => { if (trim?.id === event.pointerId) finishTrim(true); });

function setTimeField(which, value) {
  if (!overlays.includes(selected) || !Number.isFinite(value)) return;
  rememberEdit();
  if (which === "start") selected.start = clamp(value, 0, Math.max(0, selected.end - .001));
  else selected.end = clamp(value, selected.start + .001, duration());
  inspector();
  timeline();
  if (time < selected.start || time >= selected.end) seek(selected.start);
  else paint();
}

function relativePoint(event) {
  const box = canvas.getBoundingClientRect();
  return [(event.clientX - box.left) / box.width * canvas.width,
    (event.clientY - box.top) / box.height * canvas.height];
}

function cropHit(event,frame) {
  const [x,y] = relativePoint(event);
  const {left,top,right,bottom} = cropBounds(frame);
  const pad = 10*cropScale();
  if (x < left-pad || x > right+pad || y < top-pad || y > bottom+pad) return [-1,-1];
  const horizontal = Math.min(Math.abs(x-left),Math.abs(x-right)) <= pad
    ? (Math.abs(x-left) <= Math.abs(x-right) ? 0 : 2) : -1;
  const vertical = Math.min(Math.abs(y-top),Math.abs(y-bottom)) <= pad
    ? (Math.abs(y-top) <= Math.abs(y-bottom) ? 1 : 3) : -1;
  return [horizontal,vertical];
}

function snapTextAxis(center, extent, size, tolerance) {
  let position = clamp(center,0,size);
  let guide = null;
  let distance = tolerance;
  for (const [line, anchor] of [[size/2,0],[size*.05,-extent],[size*.95,extent]]) {
    const target = line-anchor;
    const gap = Math.abs(center-target);
    if (target >= 0 && target <= size && gap < distance) {
      position = target;
      distance = gap;
      guide = line / size;
    }
  }
  return {position:position/size,guide};
}

function showTextGuides(x, y) {
  $("textGuides").hidden = false;
  for (const [id,line,property] of [["textGuideX",x,"left"],["textGuideY",y,"top"]]) {
    const guide = $(id);
    guide.hidden = line === null;
    if (line !== null) guide.style[property] = line * 100 + "%";
  }
}

function startTextDrag(event, item, x, y, box, resize) {
  const history = captureEdit();
  setPlaying(false);
  select(item);
  const background = item.background && item.background !== "none";
  const placed = positionedOverlay(item,time);
  drag = {item,x,y,startX:placed.x,startY:placed.y,positionOffset:item.positionOffset ?? [0,0],
    animated:Boolean(item.track?.length || item.motion?.x?.length || item.motion?.y?.length || item.positionOffset),
    startSize:item.size,resize,history,id:event.pointerId,
    halfWidth:box.width/2 + (background && item.background !== "band" ? item.size*.28 : 0),
    halfHeight:box.height/2 + (background ? item.size*.11 : 0)};
  canvas.setPointerCapture(event.pointerId);
  if (!resize && !event.altKey) showTextGuides(null,null);
}

canvas.addEventListener("pointerdown", event => {
  if (event.button !== 0 || drag || cropDrag) return;
  if (trackingTarget) {
    trackTextPoint(event);
    return;
  }
  if (cropClip) {
    if (active?.clip !== cropClip || !video.videoWidth) return;
    const frame = cropFrame();
    const edges = cropHit(event,frame);
    if (edges.every(edge => edge < 0)) return;
    cropDrag = {frame,edges,start:relativePoint(event),prior:[...cropClip.crop],id:event.pointerId,history:captureEdit()};
    canvas.setPointerCapture(event.pointerId);
    return;
  }
  const [x,y] = relativePoint(event);
  const items = visibleOverlays();
  if (items.includes(selected)) {
    const box = measureOverlay(positionedOverlay(selected,time));
    const pad = canvas.width * .009;
    const radius = 11 * canvas.width / Math.max(1,canvas.clientWidth);
    if (Math.abs(box.x+box.width+pad-x) <= radius && Math.abs(box.y+box.height+pad-y) <= radius) {
      startTextDrag(event,selected,x,y,box,true);
      return;
    }
  }
  const pad = canvas.width * .035;
  for (const item of items.reverse()) {
    const box = measureOverlay(positionedOverlay(item,time));
    if (x < box.x - pad || y < box.y - pad || x > box.x + box.width + pad || y > box.y + box.height + pad) continue;
    startTextDrag(event,item,x,y,box,false);
    return;
  }
});
canvas.addEventListener("pointermove", event => {
  if (cropClip) {
    if (active?.clip !== cropClip || !video.videoWidth) return;
    const [h,v] = cropHit(event,cropFrame());
    canvas.style.cursor = h >= 0 && v >= 0 ? (h+v === 3 ? "nesw-resize" : "nwse-resize")
      : h >= 0 ? "ew-resize" : v >= 0 ? "ns-resize" : "";
    if (cropDrag?.id !== event.pointerId) return;
    const [x,y] = relativePoint(event);
    const {edges,start,prior,frame} = cropDrag;
    for (const [axis,edge] of edges.entries()) {
      if (edge < 0) continue;
      const amount = axis === 0 ? (x-start[0])/frame.w : (y-start[1])/frame.h;
      cropClip.crop[edge] = clamp(prior[edge]+(edge < 2 ? amount : -amount),0,.95-prior[(edge+2)%4]);
    }
    cropFields();
    paint();
    return;
  }
  if (drag?.id !== event.pointerId) return;
  const { item, resize } = drag;
  const [x,y] = relativePoint(event);
  if (resize) {
    item.size = Math.round(clamp(drag.startSize + (x - drag.x) * .5 + (y - drag.y) * .5, 12, 400));
    $("size").value = item.size;
  } else {
    const rawX = drag.startX * canvas.width + x - drag.x;
    const rawY = drag.startY * canvas.height + y - drag.y;
    const tolerance = event.altKey ? 0 : (event.pointerType === "touch" ? 4 : 8) *
      canvas.width / Math.max(1,canvas.clientWidth);
    const horizontal = snapTextAxis(rawX,drag.halfWidth,canvas.width,tolerance);
    const vertical = snapTextAxis(rawY,drag.halfHeight,canvas.height,tolerance);
    const nx = clamp(horizontal.position,0,1), ny = clamp(vertical.position,0,1);
    if (drag.animated) {
      // Move the overlay in screen space while preserving the track and keyframes.
      item.positionOffset = [drag.positionOffset[0]+nx-drag.startX,drag.positionOffset[1]+ny-drag.startY];
    } else {
      item.x = nx;
      item.y = ny;
    }
    if (event.altKey) $("textGuides").hidden = true;
    else showTextGuides(horizontal.guide,vertical.guide);
  }
  paint();
});
canvas.addEventListener("lostpointercapture", event => {
  const gesture = drag || cropDrag;
  if (gesture?.id !== event.pointerId) return;
  drag = cropDrag = null;
  $("textGuides").hidden = true;
  if (gesture.history.data !== captureEdit().data) recordEdit(gesture.history);
});

function scrub(event) {
  setPlaying(false);
  const at = dropPosition(event.clientX);
  seek(closestSnap(at,markers.map(marker => marker.at),timelineSpan() / $("tracks").clientWidth) ?? at);
}

$("trackOverlay").onclick = () => {
  if (!overlays.includes(selected) || !visibleOverlays().includes(selected) || !active?.clip) {
    $("editStatus").textContent = "Move the playhead to where the text and video are both visible.";
    return;
  }
  setPlaying(false);
  trackingTarget = {item:selected,reframe:false};
  canvas.style.cursor = "crosshair";
  $("editStatus").textContent = "Click a textured point on the subject in the preview.";
};
$("autoReframe").onclick = () => {
  if (!clips.includes(selected)) return;
  setPlaying(false);
  if (locate(time)?.clip !== selected) seek(base(selected));
  trackingTarget = {item:selected,reframe:true};
  canvas.style.cursor = "crosshair";
  $("editStatus").textContent = "Click the subject to follow in the vertical frame.";
};
$("faceReframe").onclick = () => {
  if (!clips.includes(selected)) return;
  setPlaying(false);
  if (locate(time)?.clip !== selected) seek(base(selected));
  trackingTarget = {item:selected,reframe:true};
  trackTextPoint(null,true);
};
$("clearReframe").onclick = () => {
  if (!clips.includes(selected) || !selected.reframe?.length) return;
  rememberEdit();
  delete selected.reframe;
  previewFx.reset();
  inspector();
  paint();
};
$("clearTrack").onclick = () => {
  if (!selected?.track) return;
  rememberEdit();
  delete selected.track;
  inspector();
  paint();
};

// Preserve pauses and changes in direction when reducing a path to the export limit.
function compactTrackingPath(points, limit) {
  if (points.length <= limit) return points;
  const indices = [0,points.length-1];
  while (indices.length < limit) {
    let bestError = -1, bestIndex = 0, segment = 0;
    for (let i=1;i<indices.length;i++) {
      const first=indices[i-1], last=indices[i], a=points[first], b=points[last];
      for (let j=first+1;j<last;j++) {
        const [t,x,y]=points[j], mix=(t-a[0])/(b[0]-a[0]);
        const error=(x-a[1]-(b[1]-a[1])*mix)**2+(y-a[2]-(b[2]-a[2])*mix)**2;
        if (error > bestError) {
          bestError=error;
          bestIndex=j;
          segment=i;
        }
      }
    }
    if (bestError < 1e-8) break;
    indices.splice(segment,0,bestIndex);
  }
  return indices.map(index=>points[index]);
}

function stabilizeOverlayPath(points) {
  // Work in screen coordinates so letterboxing and reframing do not change
  // how much jitter is visible. Never average across a missing-frame gap.
  const spikeLead = points.map((point,index) => {
    const before=points[index-1], after=points[index+1];
    if (!before || !after || point[0]-before[0] > .13 || after[0]-point[0] > .13) return point;
    const blend=(point[0]-before[0])/(after[0]-before[0]);
    const x=before[1]+(after[1]-before[1])*blend;
    const y=before[2]+(after[2]-before[2])*blend;
    if (Math.hypot(point[1]-x,point[2]-y) <= Math.max(.004,Math.hypot(after[1]-before[1],after[2]-before[2])*.6)) return point;
    return [point[0],x,y];
  });
  return spikeLead.map((point,index) => {
    if (index === 0 || index === spikeLead.length-1) return point;
    let x=point[1], y=point[2], total=1;
    for (const direction of [-1,1]) {
      for (let j=index+direction; j>=0 && j<spikeLead.length; j+=direction) {
        const neighbor=spikeLead[j], distance=Math.abs(neighbor[0]-point[0]);
        if (distance >= .19 || Math.abs(neighbor[0]-spikeLead[j-direction][0]) > .13) break;
        const weight=(1-distance/.19)**2;
        x+=neighbor[1]*weight; y+=neighbor[2]*weight; total+=weight;
      }
    }
    return [point[0],x/total,y/total];
  });
}

let trackingInProgress = false;
async function trackTextPoint(event, face = false) {
  if (trackingInProgress) {
    trackingTarget = null;
    canvas.style.cursor = "";
    return;
  }
  const {item,reframe} = trackingTarget, hit = locate(time);
  trackingTarget = null;
  canvas.style.cursor = "";
  if (!hit || (reframe ? item !== hit.clip : !visibleOverlays().includes(item))) return;
  const {clip} = hit;
  const source = media.get(clip.asset);
  const at = time, start = clip.start+(at-hit.start)*clip.speed;
  const geometryAt = sourceTime => clipFrameGeometry(canvas,source.width,source.height,clip.crop,
    clip.stretch,clip.reframe?.length ? interpolatedPoint(clip.reframe,sourceTime) : null);
  const frame = geometryAt(start);
  const [px,py] = face ? [canvas.width/2,canvas.height/2] : relativePoint(event);
  const fx = (px-frame.x)/frame.w, fy = (py-frame.y)/frame.h;
  if (fx < 0 || fx > 1 || fy < 0 || fy > 1) {
    $("editStatus").textContent = "Choose a point inside the video.";
    return;
  }
  const end = reframe ? clip.end : Math.min(clip.end,start+Math.max(0,item.end-at)*clip.speed);
  const snapshot = captureEdit().data;
  const button = $(face ? "faceReframe" : reframe ? "autoReframe" : "trackOverlay");
  button.disabled = true;
  trackingInProgress = true;
  const status = $("editStatus"), bar = $("trackingProgress");
  showTaskProgress(bar,status,{message:"Reading video…"});
  try {
    const {id} = await api("/api/track",{method:"POST",headers:{"Content-Type":"application/json","X-Editor-Token":token},
      body:JSON.stringify({asset:clip.asset,start,end,x:(frame.sx+fx*frame.sw)/source.width,y:(frame.sy+fy*frame.sh)/source.height,face,overlay:!reframe,background:true})});
    const {points,partial} = await waitForTask(id,bar,status);
    if (snapshot !== captureEdit().data || !(reframe ? clips : overlays).includes(item)) throw Error("The edit changed. Run tracking again.");
    const [,x,y] = points[0];
    rememberEdit();
    if (reframe) {
      const previous = (item.reframe ?? []).filter(([t]) => t < start-1e-6);
      item.reframe = compactTrackingPath([...previous,...points.map(([dt,px,py]) => [start+dt,px,py])],120);
      $("format").value = "1080,1920";
      $("format").onchange(null,false);
    } else {
      const position = (geometry, nx, ny) => [
        (geometry.x+(nx*source.width-geometry.sx)*geometry.w/geometry.sw)/canvas.width,
        (geometry.y+(ny*source.height-geometry.sy)*geometry.h/geometry.sh)/canvas.height
      ];
      const [startX,startY] = position(frame,x,y);
      const elapsed = at-item.start;
      const [offsetX,offsetY] = item.track?.length ? interpolatedPoint(item.track,elapsed) : [0,0];
      const previous = (item.track ?? []).filter(([t]) => t < elapsed-1e-6);
      const updated = stabilizeOverlayPath(points.map(([dt,nx,ny]) => {
        const [dx,dy] = position(geometryAt(start+dt),nx,ny);
        return [dt,dx-startX+offsetX,dy-startY+offsetY];
      })).map(([dt,dx,dy]) => [elapsed+dt/clip.speed,dx,dy]);
      item.track = compactTrackingPath([...previous,...updated],1000);
    }
    inspector();
    paint();
    $("editStatus").textContent = partial ? "Track applied through the last reliable point, then held."
      : reframe ? "Vertical crop follows the subject." : "Overlay pinned to subject.";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    trackingInProgress = false;
    bar.hidden = true;
    button.disabled = false;
  }
}
$("ruler").addEventListener("pointerdown", event => {
  $("ruler").setPointerCapture(event.pointerId);
  scrub(event);
});
$("ruler").addEventListener("pointermove", event => {
  if ($("ruler").hasPointerCapture(event.pointerId)) scrub(event);
});
$("ruler").addEventListener("keydown", event => {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  setPlaying(false);
  const step = event.shiftKey ? 1 : 1 / 30;
  seek({ArrowLeft:time-step, ArrowRight:time+step, Home:0, End:duration()}[event.key]);
});

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function compositeLoom(id, job, check = () => {}, progress = (frame,total) => {
  $("exportProgress").value = Math.round(45 + 54 * frame / total);
  $("exportMessage").textContent = "Applying Temporal Loom FX · " + frame + " / " + total + " frames";
}) {
  const headers = {"X-Editor-Token":token};
  async function transfer(path, options, message, binary = false) {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(path,options);
        if (!response.ok) throw new Error((await response.json()).error);
        return binary ? await response.blob() : await response.json();
      } catch (error) {
        if (error.name !== "TypeError") throw error;
        if (attempt === 2) throw new Error(message);
        await delay(200*(attempt+1));
      }
    }
  }
  const width = canvas.width;
  const height = canvas.height;
  const surface = document.createElement("canvas");
  surface.width = width;
  surface.height = height;
  const output = surface.getContext("2d",{alpha:false});
  const fx = createLoomProcessor(output);
  const paintText = createTextPainter(output);
  let clipIndex = 0, clipStart = 0;
  for (let frame = 0; frame < job.frames; frame++) {
    check();
    const frameHeaders = {...headers,"X-Frame":String(frame)};
    const image = await transfer("/api/frames/" + id,{headers:frameHeaders},
      "Could not read export frame " + (frame+1) + ".",true);
    const bitmap = await createImageBitmap(image);
    if (frame >= job.ends[clipIndex]) {
      clipStart = job.ends[clipIndex];
      clipIndex++;
    }
    const clip = clips[clipIndex];
    const t = frame / 30;
    output.drawImage(bitmap,0,0);
    bitmap.close();
    if (clip) {
      const elapsed = (frame-clipStart)/30;
      fx.draw(clip.fx,clip.id,elapsed,true,videoLoomAt(clip,elapsed)?.strength);
    }
    paintVideoFade(output,t);
    const visible = overlays.filter(overlay => overlay.start <= t && t < overlay.end && (overlay.sticker || overlay.text.trim()));
    await paintText.prepare(visible,t);
    paintText(visible,t);
    const encoded = await new Promise(resolve => surface.toBlob(resolve,"image/png"));
    if (!encoded) throw new Error("Could not encode export frame " + (frame+1) + ".");
    await transfer("/api/composite/" + id + "/write",{
      method:"POST",headers:frameHeaders,body:encoded
    },"Could not send export frame " + (frame+1) + ".");
    progress(frame+1,job.frames);
  }
  await transfer("/api/composite/" + id + "/finish",{method:"POST",headers},"Could not finalize the MP4.");
}

$("cachePreview").onclick = async () => {
  if (!duration() || !token) return;
  const button = $("cachePreview"), revision = editRevision;
  button.disabled = true;
  button.textContent = "Preparing…";
  let id;
  const check = () => { if (editRevision !== revision) throw Error("Edit changed. Cache the preview again."); };
  try {
    await Promise.all(overlays.map(item => document.fonts.load(fontSpec(item),item.text)));
    check();
    ({id} = await api("/api/export",{method:"POST",headers:{"Content-Type":"application/json","X-Editor-Token":token},
      body:JSON.stringify({name:"KinoCut preview",size:[canvas.width,canvas.height],clips,audioClips,videoLayers,
        mix:mixLevels(),automation:effectiveAutomation(),overlays:[],loom:true,previewCache:true})}));
    while (true) {
      await delay(300);
      const job = await api("/api/jobs/"+id);
      if (job.state === "error") throw Error(job.error);
      if (job.state === "frames") await compositeLoom(id,job,check,(done,total)=>{
        button.textContent = "Caching " + Math.round(100*done/total) + "%";
      });
      if (job.state === "done") {
        check();
        const previous = cachedPreview?.id;
        cachedPreview = {id,revision};
        cachePlayer.src = "/api/rendered-preview/"+id;
        if (previous) discardCachedPreview(previous);
        $("editStatus").textContent = "Rendered preview ready.";
        return;
      }
    }
  } catch (error) {
    if (id) discardCachedPreview(id);
    $("editStatus").textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = "Cache preview";
  }
};
function discardCachedPreview(id) {
  return api("/api/discard-preview/"+id,{method:"POST",headers:{"X-Editor-Token":token}}).catch(()=>{});
}

async function save() {
  if (!duration() || !token) return;
  const option = $("exportProfile").value;
  const profile = ["wav","prores"].includes(option) ? option : "mp4";
  const format = {youtube:"1920,1080",shorts:"1080,1920"}[option];
  if (format && $("format").value !== format) {
    $("format").value = format;
    $("format").onchange();
  }
  setPlaying(false);
  $("exportProfile").disabled = true;
  $("download").hidden = true;
  $("exportProgress").value = 0;
  $("exportMessage").textContent = "Preparing the export…";
  $("closeExport").disabled = true;
  $("videoNaming").hidden = $("prepareVideo").hidden = true;
  $("exportProgress").hidden = false;
  if (!$("exportDialog").open) $("exportDialog").showModal();
  let jobId, compositing = false;
  try {
    if (profile !== "wav") await Promise.all(overlays.map(item => document.fonts.load(fontSpec(item),item.text)));
    const curves = effectiveAutomation();
    const loom = profile !== "wav" && (videoLayers.length > 0 || overlays.length > 32 || clips.some(clip => clip.motion || hasLoomFx(clip.fx)) ||
      overlays.some(item => item.captionBeats?.length || item.sticker || item.track?.length || item.motion || hasLoomFx(item.fx) || (item.entrance && item.entrance !== "Off") || (item.exit && item.exit !== "Off")) ||
      curves.video.length > 0 || curves.text.length > 0);
    const layer = document.createElement("canvas");
    layer.width = canvas.width;
    layer.height = canvas.height;
    const drawing = layer.getContext("2d");
    const layers = loom || profile === "wav" ? [] : overlays.filter(item => item.text.trim() && item.end > item.start && item.start < duration()).map(item => {
      drawing.clearRect(0,0,layer.width,layer.height);
      drawText(drawing, positionedOverlay(item,item.start));
      return { start:item.start, end:Math.min(item.end, duration()), png:layer.toDataURL("image/png").split(",")[1] };
    });
    const model = $("exportDenoise").checked && $("exportRNNoise").files[0];
    if (model) await api("/api/rnnoise-model",{method:"POST",headers:{"X-Editor-Token":token},body:model});
    const { id } = await api("/api/export", {method:"POST", headers:{"Content-Type":"application/json","X-Editor-Token":token},
      body:JSON.stringify({name:$("project").value,size:[canvas.width,canvas.height],clips,audioClips,videoLayers,mix:mixLevels(),automation:curves,
        overlays:layers,loom,profile,audioEffects:{denoise:$("exportDenoise").checked,rnnoise:Boolean(model),duck:$("exportDuck").checked,
          loudness:$("exportLoudness").checked}})});
    jobId = id;
    while (true) {
      await delay(550);
      const job = await api("/api/jobs/" + id);
      $("exportProgress").value = loom && job.state === "rendering" ? job.progress * .45 : job.progress;
      if (job.state === "error") throw new Error(job.error);
      if (job.state === "frames") {
        compositing = true;
        await compositeLoom(id,job);
        compositing = false;
        continue;
      }
      if (job.state === "done") {
        $("exportMessage").textContent = job.name + " is ready.";
        $("download").href = "/download/" + id;
        $("download").download = job.name;
        $("download").hidden = false;
        $("download").focus();
        break;
      }
      $("exportMessage").textContent = job.current ? "Rendering clip " + job.current + " of " + job.total + "…" : "Preparing the export…";
    }
  } catch (error) {
    if (compositing) {
      await api("/api/composite/" + jobId + "/cancel",{method:"POST",headers:{"X-Editor-Token":token}}).catch(() => {});
    }
    $("exportMessage").textContent = error.message;
    $("videoNaming").hidden = $("prepareVideo").hidden = false;
  } finally {
    $("exportProfile").disabled = false;
    $("closeExport").disabled = false;
  }
}

$("exportDialog").addEventListener("cancel", event => { if ($("closeExport").disabled) event.preventDefault(); });
$("play").onclick = () => setPlaying(!playing);
$("addText").onclick = addText;
$("split").onclick = split;
$("delete").onclick = removeSelection;
$("undoEdit").onclick = () => undoEdit();
$("redoEdit").onclick = () => undoEdit(true);
$("addMarker").onclick = () => editMarker();
$("pasteAttributes").onclick = pasteAttributes;
$("save").onclick = () => {
  if (!duration() || !token) return;
  $("download").hidden = $("exportProgress").hidden = true;
  $("videoNaming").hidden = $("prepareVideo").hidden = false;
  $("exportMessage").textContent = "";
  $("exportDialog").showModal();
  $("project").focus();
};
$("prepareVideo").onclick = save;
$("project").onkeydown = event => {
  if (event.key === "Enter") { event.preventDefault(); save(); }
};
$("import").onclick = $("emptyImport").onclick = () => $("files").click();
$("files").onchange = event => {
  const files = [...event.target.files];
  event.target.value = "";
  importFiles(files);
};
const dropZone = document.querySelector(".media");
dropZone.ondragover = event => {
  if (!event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  dropZone.classList.add("dragover");
};
dropZone.ondragleave = () => dropZone.classList.remove("dragover");
dropZone.ondrop = event => {
  event.preventDefault();
  dropZone.classList.remove("dragover");
  importFiles([...event.dataTransfer.files]);
};
$("format").onchange = (_,record = true) => {
  if (record) rememberEdit();
  const oldWidth = canvas.width;
  const [width,height] = $("format").value.split(",").map(Number);
  canvas.width = width;
  canvas.height = height;
  previewFx.reset();
  overlays.forEach(overlay => { overlay.size = Math.round(clamp(overlay.size * width / oldWidth,12,400)); });
  inspector();
  fit();
};
$("stretchWide").onchange = () => changeClip(() => { selected.stretch = $("stretchWide").checked; });
for (const [id,key,min,max] of [["clipVolume","volume",0,100],["clipFadeIn","fadeIn",0,30],["clipFadeOut","fadeOut",0,30]]) {
  $(id).onchange = () => changeClip(() => { selected[key] = clamp($(id).valueAsNumber || 0,min,max); });
}
$("speed").oninput = () => {
  const speed = sliderSpeed($("speed").valueAsNumber);
  $("speedValue").value = speed;
  $("speed").setAttribute("aria-valuetext",speed + "×");
};
$("speed").onchange = () => changeClip(() => { selected.speed = sliderSpeed($("speed").valueAsNumber); });
$("speedValue").onchange = () => changeClip(() => {
  selected.speed = Math.round(clamp($("speedValue").valueAsNumber || selected.speed,.1,8)*100)/100;
});
document.querySelectorAll("[data-speed]").forEach(button => {
  button.onclick = () => changeClip(() => { selected.speed = Number(button.dataset.speed); });
});
for (const [id,side] of [["sourceIn","start"],["sourceOut","end"]]) {
  $(id).onchange = () => {
    if (!clips.includes(selected)) return;
    rememberEdit();
    const clip = selected;
    const {start,end} = clip;
    const begin = base(clip);
    setPlaying(false);
    setClipEdge(clip,side,$(id).valueAsNumber || (side === "start" ? 0 : end));
    trimOverlayTimes(clip,begin,start,end);
    select(clip);
    seek(side === "start" ? begin : begin + Math.max(0,length(clip)-.002));
  };
}
document.querySelectorAll("[data-edge]").forEach(input => {
  input.onchange = () => {
    if (!clips.includes(selected)) return;
    rememberEdit();
    const edge = Number(input.dataset.edge);
    selected.crop[edge] = clamp((input.valueAsNumber || 0) / 100,0,.95 - selected.crop[(edge + 2) % 4]);
    previewFx.reset();
    inspector();
    paint();
  };
});
$("resetCrop").onclick = () => {
  if (!clips.includes(selected)) return;
  rememberEdit();
  selected.crop = [0,0,0,0];
  previewFx.reset();
  inspector();
  paint();
};
$("cropPreview").onclick = () => {
  if (cropClip) { endCrop(); return; }
  if (!clips.includes(selected)) return;
  setPlaying(false);
  cropClip = selected;
  $("cropPreview").textContent = "Done cropping";
  $("cropPreview").setAttribute("aria-pressed","true");
  const start = base(selected);
  if (active?.clip !== selected) seek(start);
  else paint();
};
$("copy").oninput = () => {
  rememberEdit($("copy"));
  selected.text = $("copy").value;
  timeline();
  paint();
};
$("font").onchange = () => {
  rememberEdit();
  selected.font = $("font").value;
  document.fonts.load(fontSpec(selected),selected.text).then(paint,paint);
  paint();
};
$("size").onchange = () => { rememberEdit(); selected.size = clamp($("size").valueAsNumber || selected.size,12,400); inspector(); paint(); };
$("color").oninput = () => { rememberEdit($("color")); selected.color = $("color").value; paint(); };
$("background").onchange = () => { rememberEdit(); selected.background = $("background").value; inspector(); paint(); };
$("fill").oninput = () => { rememberEdit($("fill")); selected.fill = $("fill").value; paint(); };
$("fillOpacity").onchange = () => {
  rememberEdit();
  selected.fillOpacity = clamp($("fillOpacity").valueAsNumber || 0,0,100);
  inspector();
  paint();
};

const showLoomControls = installLoomControls($("loomFields"),(key,value,input) => {
  if (!clips.includes(selected)) return;
  rememberEdit(input);
  selected.fx = {...loomDefaults,...selected.fx,[key]:value};
  timeline();
  paint();
});
$("loadCube").onclick = () => $("cubeFile").click();
function colorStatistics(context) {
  const {width,height} = context.canvas;
  const data = context.getImageData(0,0,width,height).data;
  let count=0, sum=0, squares=0, chroma=0, warmth=0;
  for (let i=0;i<data.length;i+=4) {
    if (data[i+3] < 128) continue;
    const r=data[i], g=data[i+1], b=data[i+2];
    const y=.2126*r+.7152*g+.0722*b;
    count++;
    sum+=y;
    squares+=y*y;
    chroma+=Math.max(r,g,b)-Math.min(r,g,b);
    warmth+=r-b;
  }
  if (!count) throw Error("The reference has no visible pixels.");
  return {mean:sum/count,deviation:Math.sqrt(Math.max(0,squares/count-(sum/count)**2)),
    chroma:chroma/count,warmth:warmth/count};
}
async function matchReference(file) {
  const clip = selected;
  if (!file || !clips.includes(clip)) return;
  if (active?.clip !== clip || previewFrameAsset !== clip.asset) {
    $("editStatus").textContent = "Put the playhead on a representative frame of the selected clip.";
    return;
  }
  const sample = document.createElement("canvas");
  sample.width = 120; sample.height = Math.max(1,Math.round(120*canvas.height/canvas.width));
  const context = sample.getContext("2d",{willReadFrequently:true});
  drawClipFrame(context,previewFrame,clip.crop,clip.stretch === true,
    clip.reframe?.length ? interpolatedPoint(clip.reframe,clip.start+(time-base(clip))*clip.speed) : null);
  try {
    const source = colorStatistics(context);
    const bitmap = await createImageBitmap(file,{resizeWidth:120});
    context.clearRect(0,0,sample.width,sample.height);
    context.drawImage(bitmap,0,0,sample.width,sample.height);
    bitmap.close();
    const target = colorStatistics(context);
    if (!clips.includes(clip)) return;
    const ratio = clamp(target.deviation/Math.max(4,source.deviation),.4,2.5);
    const exposure = clamp(Math.log2(Math.max(5,target.mean-127.5+127.5*ratio)/Math.max(5,source.mean*ratio)),-3,3);
    const contrast = clamp(ratio/2**exposure,.15,2);
    const saturation = clamp(target.chroma/Math.max(8,source.chroma*ratio),0,2);
    const temperature = clamp((target.warmth-source.warmth*ratio*saturation)/1.1,-100,100);
    rememberEdit();
    clip.fx = {...loomDefaults,...clip.fx,exposure:Math.round(exposure*20)/20,
      contrast:Math.round((contrast-1)*100),saturation:Math.round(saturation*100),temperature:Math.round(temperature)};
    previewFx.reset();
    inspector(); timeline(); paint();
    $("loomFields").querySelector("details").open = true;
    $("editStatus").textContent = "Reference matched. Refine it under Basic Color.";
  } catch (error) {
    $("editStatus").textContent = error.message;
  }
}
$("matchReference").onclick = () => $("referenceFile").click();
$("matchReference").ondragover = event => {
  if (event.dataTransfer.types.includes("Files")) event.preventDefault();
};
$("matchReference").ondrop = event => {
  event.preventDefault();
  matchReference(event.dataTransfer.files[0]);
};
$("referenceFile").onchange = event => {
  const file = event.target.files[0];
  event.target.value = "";
  matchReference(file);
};
$("clearCube").onclick = () => {
  if (!clips.includes(selected) || !selected.fx?.cube) return;
  rememberEdit();
  selected.fx = {...selected.fx,cube:""};
  inspector(); timeline(); paint();
};
$("cubeFile").onchange = async event => {
  const file = event.target.files[0], clip = selected;
  event.target.value = "";
  if (!file || !clips.includes(clip)) return;
  try {
    if (file.size > 4 * 1024**2) throw Error("Choose a .cube LUT smaller than 4 MB.");
    const cube = await file.text();
    parseCube(cube);
    if (!clips.includes(clip)) return;
    rememberEdit();
    clip.fx = {...loomDefaults,...clip.fx,cube};
    inspector(); timeline(); paint();
    $("editStatus").textContent = file.name + " applied.";
  } catch (error) {
    $("editStatus").textContent = error.message;
  }
};
$("resetFx").onclick = () => {
  if (!clips.includes(selected)) return;
  rememberEdit();
  delete selected.fx;
  previewFx.reset();
  inspector();
  timeline();
  paint();
};

const showTextLoomControls = installLoomControls($("textLoomFields"),(key,value,input) => {
  if (!overlays.includes(selected)) return;
  rememberEdit(input);
  selected.fx = {...loomDefaults,...selected.fx,[key]:value};
  paint();
},true);

let fxPresets = {};
const presetDialog = $("fxPresetDialog");
function showFxPresets() {
  const names = Object.keys(fxPresets).sort((a,b) => a.localeCompare(b));
  for (const select of document.querySelectorAll("[data-fx-preset]")) {
    select.replaceChildren(new Option("Load preset…",""),...names.map(name => new Option(name,name)));
    select.disabled = !names.length;
  }
}
for (const picker of document.querySelectorAll("[data-fx-preset]")) {
  picker.onchange = () => {
    const settings = fxPresets[picker.value];
    picker.value = "";
    if (!settings || !selected) return;
    rememberEdit();
    if (clips.includes(selected)) {
      selected.fx = {...loomDefaults,...settings};
      showLoomControls(selected.fx);
      previewFx.reset();
      if (locate(time)?.clip !== selected) {
        setPlaying(false);
        seek(base(selected));
      }
    } else if (overlays.includes(selected)) {
      selected.fx = {...loomDefaults,...settings,transition:"Off"};
      showTextLoomControls(selected.fx);
      if (!visibleOverlays().includes(selected)) {
        setPlaying(false);
        seek(selected.start);
      }
    }
    timeline();
    paint();
  };
}
for (const button of document.querySelectorAll("[data-save-fx]")) {
  button.onclick = () => {
    if (!selected || !token) return;
    $("fxPresetName").value = "";
    $("fxPresetStatus").value = "";
    presetDialog.showModal();
    $("fxPresetName").focus();
  };
}
$("cancelFxPreset").onclick = () => presetDialog.close();
$("fxPresetForm").onsubmit = async event => {
  event.preventDefault();
  const button = $("commitFxPreset");
  if (!selected || button.disabled) return;
  const name = $("fxPresetName").value.trim();
  if (!name) { $("fxPresetStatus").value = "Enter a preset name."; return; }
  if (Object.hasOwn(fxPresets,name) && !window.confirm("Replace the preset “"+name+"”?")) return;
  button.disabled = true;
  try {
    const response = await api("/api/fx-presets",{
      method:"POST",headers:{"Content-Type":"application/json","X-Editor-Token":token},
      body:JSON.stringify({name,settings:{...loomDefaults,...selected.fx}})
    });
    fxPresets = response.presets;
    showFxPresets();
    presetDialog.close();
  } catch (error) { $("fxPresetStatus").value = error.message; }
  finally { button.disabled = false; }
};
showFxPresets();
$("resetTextFx").onclick = () => {
  if (!overlays.includes(selected)) return;
  rememberEdit();
  delete selected.fx;
  showTextLoomControls();
  paint();
};
for (const [id,key] of [["textEntrance","entrance"],["textExit","exit"]]) {
  const input = $(id);
  for (const choice of textTransitions) input.add(new Option(choice,choice));
  input.onchange = () => {
    if (!overlays.includes(selected)) return;
    rememberEdit();
    selected[key] = input.value;
    paint();
  };
}
for (const [id,key] of [["textEntranceLength","entranceLength"],["textExitLength","exitLength"]]) {
  const input = $(id);
  input.onchange = () => {
    if (!overlays.includes(selected)) return;
    rememberEdit();
    selected[key] = clamp(input.valueAsNumber || .5,.1,10);
    input.value = selected[key];
    paint();
  };
}

const automationCanvases = new Map();
const automationControls = new Map();
const automationLanes = $("automationLanes");

function redrawAutomation() {
  if (automationLanes.hidden) return;
  const span = timelineSpan();
  const trackWidth = $("tracks").clientWidth;
  const viewStart = trackWidth ? timelineViewport.scrollLeft / trackWidth * span : 0;
  const viewEnd = trackWidth ? (timelineViewport.scrollLeft + timelineViewport.clientWidth) / trackWidth * span : span;
  for (const [lane,surface] of automationCanvases) {
    const {follow,presets} = automationControls.get(lane);
    const linked = Boolean(automationFollow[lane]);
    follow.value = automationFollow[lane];
    for (const option of follow.options) option.disabled = !canFollowAutomation(lane,option.value);
    presets.disabled = linked;
    surface.classList.toggle("following",linked);
    surface.title = linked ? "Edit the " + automationSource(lane) + " curve to change this lane." :
      "Click to add a point, drag to move it, or right-click to remove it.";
    if (!surface.clientWidth) continue;
    if (surface.width !== surface.clientWidth) surface.width = surface.clientWidth;
    if (surface.height !== surface.clientHeight) surface.height = surface.clientHeight;
    const drawing = surface.getContext("2d"), points = automationPoints(lane);
    const y = value => 4+(surface.height-8)*(1-value);
    const x = at => (at-viewStart) / (viewEnd-viewStart) * surface.width;
    drawing.clearRect(0,0,surface.width,surface.height);
    drawing.strokeStyle = "#bb86f3";
    drawing.fillStyle = "#e7ceff";
    drawing.setLineDash(linked ? [5,3] : []);
    drawing.beginPath();
    drawing.moveTo(0,y(automationGain(points,viewStart)));
    for (const point of points) {
      if (point.at > viewStart && point.at < viewEnd) drawing.lineTo(x(point.at),y(point.value));
    }
    drawing.lineTo(surface.width,y(automationGain(points,viewEnd)));
    drawing.stroke();
    for (const point of points) if (viewEnd > viewStart && point.at >= viewStart && point.at <= viewEnd) {
      drawing.beginPath();
      drawing.arc(clamp(x(point.at),4,surface.width-4),y(point.value),3,0,Math.PI*2);
      drawing.fill();
    }
  }
}

for (const [lane,label] of [["video","Video"],["audio","Audio"],["text","Text"]]) {
  const row = document.createElement("div"), curve = document.createElement("div");
  const surface = document.createElement("canvas"), presets = document.createElement("select");
  const follow = document.createElement("select"), tools = document.createElement("div");
  row.className = "automation-row";
  curve.className = "automation-curve";
  tools.className = "automation-tools";
  surface.setAttribute("aria-label",label + " fade curve. Click to add a point, drag to move it, or right-click to remove it.");
  presets.setAttribute("aria-label",label+" fade presets");
  follow.setAttribute("aria-label",label+" fade curve source");
  follow.add(new Option("Independent",""));
  for (const source of Object.keys(automation)) {
    if (source !== lane) follow.add(new Option("Follow " + source,source));
  }
  for (const [value,name] of [["","Fade preset"],["in","Fade in"],["out","Fade out"],["both","Fade in and out"],["clear","Clear curve"]]) {
    presets.add(new Option(name,value));
  }
  const changed = () => { redrawAutomation(); paint(); };
  follow.onchange = () => {
    if (!canFollowAutomation(lane,follow.value)) { redrawAutomation(); return; }
    rememberEdit();
    setPlaying(false);
    automationFollow[lane] = follow.value;
    changed();
  };
  let point = null;
  const threshold = () => 8 * timelineSpan() / $("tracks").clientWidth;
  const location = event => {
    const bounds = surface.getBoundingClientRect();
    const pixel = timelineViewport.scrollLeft + (event.clientX-bounds.left) / bounds.width * timelineViewport.clientWidth;
    return {at:clamp(pixel / $("tracks").clientWidth * timelineSpan(),0,duration()),
      value:clamp(1-(event.clientY-bounds.top-4)/(bounds.height-8),0,1)};
  };
  const near = (candidate,threshold) => automation[lane].find(other => Math.abs(other.at-candidate.at) <= threshold);
  surface.onpointerdown = event => {
    if (event.button !== 0 || !duration() || automationFollow[lane]) return;
    rememberEdit();
    setPlaying(false);
    const candidate = location(event), points = automation[lane];
    if (!points.length) points.push({at:0,value:1},{at:duration(),value:1});
    point = near(candidate,threshold());
    if (!point && points.length < 256) { point = candidate; points.push(point); }
    if (!point) return;
    surface.setPointerCapture(event.pointerId);
    point.value = candidate.value;
    points.sort((a,b) => a.at-b.at);
    changed();
  };
  surface.onpointermove = event => {
    if (!point || automationFollow[lane] || !surface.hasPointerCapture(event.pointerId)) return;
    const candidate = location(event), points = automation[lane], index = points.indexOf(point);
    point.at = clamp(candidate.at,points[index-1] ? points[index-1].at+.000001 : 0,
      points[index+1] ? points[index+1].at-.000001 : Math.max(point.at,duration()));
    point.value = candidate.value;
    changed();
  };
  surface.onlostpointercapture = () => { point = null; };
  surface.oncontextmenu = event => {
    event.preventDefault();
    if (automationFollow[lane]) return;
    const target = near(location(event),threshold());
    if (!target) return;
    rememberEdit();
    setPlaying(false);
    automation[lane] = automation[lane].filter(other => other !== target);
    changed();
  };
  presets.onchange = () => {
    const preset = presets.value;
    presets.value = "";
    if (!preset || !duration() || automationFollow[lane]) return;
    rememberEdit();
    setPlaying(false);
    if (preset === "clear") automation[lane] = [];
    else {
      const entries = lane === "audio" ? audioClips : overlays;
      const begin = lane === "video" || !entries.length ? 0 : Math.min(...entries.map(item => lane === "audio" ? item.at : item.start));
      const end = lane === "video" ? videoDuration() || duration() : entries.length ?
        Math.max(...entries.map(item => lane === "audio" ? audioEnd(item) : item.end)) : duration();
      const ramp = Math.min(1,(end-begin)/2);
      const fadeIn = preset !== "out", fadeOut = preset !== "in";
      const points = [{at:begin,value:fadeIn ? 0 : 1},{at:end,value:fadeOut ? 0 : 1}];
      if (fadeIn) points.push({at:begin+ramp,value:1});
      if (fadeOut && (!fadeIn || end-ramp > begin+ramp+.000001)) points.push({at:end-ramp,value:1});
      automation[lane] = points.sort((a,b) => a.at-b.at);
    }
    changed();
  };
  tools.append(follow,presets);
  curve.append(surface,tools);
  const name = document.createElement("span");
  name.textContent = label;
  row.append(name,curve);
  automationLanes.append(row);
  automationCanvases.set(lane,surface);
  automationControls.set(lane,{follow,presets});
}
$("laneFades").onclick = () => {
  automationLanes.hidden = !automationLanes.hidden;
  $("laneFades").setAttribute("aria-expanded",String(!automationLanes.hidden));
  redrawAutomation();
};
const fontGroup = document.createElement("optgroup");
fontGroup.label = "Bundled fonts";
const fontNames = new Set([...$("font").options].map(option => option.value));
for (const font of [...document.fonts].map(face => face.family.replace(/^["']|["']$/g,"")).sort()) {
  if (fontNames.has(font)) continue;
  fontNames.add(font);
  const option = new Option(font,font);
  option.style.fontFamily = '"' + font + '"';
  fontGroup.append(option);
}
$("font").append(fontGroup);
for (const which of ["start","end"]) {
  $(which).onchange = () => setTimeField(which,$(which).valueAsNumber);
  $(which + "Here").onclick = () => setTimeField(which,time);
}
for (const emoji of ["✨","🔥","❤️","🎵","🎹","⚡","😂","👀","🎬","👇"]) {
  const button = document.createElement("button");
  button.textContent = emoji;
  button.title = "Insert " + emoji;
  button.onclick = () => {
    const input = $("copy");
    if (input.value.length + emoji.length > input.maxLength) return;
    input.setRangeText(emoji,input.selectionStart,input.selectionEnd,"end");
    input.dispatchEvent(new Event("input"));
    input.focus();
  };
  $("emojis").append(button);
}
for (const event of ["focusout","change"]) {
  document.addEventListener(event, change => { if (change.target === undoControl) undoControl = null; });
}
document.addEventListener("keydown", event => {
  if (event.defaultPrevented) return;
  if (event.key === "Escape" && trackingTarget) {
    trackingTarget = null;
    canvas.style.cursor = "";
    $("editStatus").textContent = "";
    return;
  }
  if ((event.ctrlKey || event.metaKey) && !event.altKey && ["z","y"].includes(event.key.toLowerCase()) &&
      !$("editorWorkspace").hidden && !document.querySelector("dialog[open]") &&
      !event.target.matches("textarea,input:not([type]),input[type=text],input[type=number],[contenteditable]")) {
    event.preventDefault();
    if (!event.repeat) undoEdit(event.shiftKey || event.key.toLowerCase() === "y");
    return;
  }
  if (event.key === "Escape" && cropClip && !$("editorWorkspace").hidden) endCrop();
  if (!$("editorWorkspace").hidden && !document.querySelector("dialog[open]") &&
      !event.target.matches("input,textarea,select,[contenteditable]") && (event.ctrlKey || event.metaKey)) {
    if (event.key.toLowerCase() === "c" && selected) {
      clipClipboard = structuredClone(selected);
      timeline();
      event.preventDefault();
    }
    if (event.key.toLowerCase() === "v" && clipClipboard) {
      event.preventDefault();
      if (event.shiftKey) pasteAttributes();
      else pasteTimelineClip();
    }
    return;
  }
  if ($("editorWorkspace").hidden || event.ctrlKey || event.metaKey || event.altKey || event.repeat || $("exportDialog").open ||
      event.target.matches("input,textarea,select,[contenteditable]")) return;
  const key = event.key.toLowerCase();
  if (["j","k","l"].includes(key)) {
    event.preventDefault();
    shuttleEdit(key);
  } else if (["arrowleft","arrowright"].includes(key)) {
    event.preventDefault();
    setPlaying(false);
    seek(time + (key === "arrowleft" ? -1 : 1)/30);
  } else if (key === "m") {
    event.preventDefault();
    editMarker();
  } else if (["i","o"].includes(key)) {
    trimAtPlayhead(key === "i" ? "start" : "end");
  } else if (event.code === "Space" && !event.target.matches("button,a")) {
    event.preventDefault();
    setPlaying(!playing);
  } else if (event.key.toLowerCase() === "s") {
    split();
  } else if (event.key === "Delete") {
    removeSelection();
  }
});

for (const [id,direction] of [["stepBack",-1],["stepForward",1]]) {
  $(id).onclick = () => { setPlaying(false); seek(time + direction/30); };
}

new ResizeObserver(fit).observe(canvas.parentElement);
new ResizeObserver(timeline).observe(timelineViewport);
$("zoomIn").onclick = () => setTimelineZoom(timelineZoom * 2);
$("zoomOut").onclick = () => setTimelineZoom(timelineZoom / 2);
$("zoomFit").onclick = () => setTimelineZoom(1);
timelineViewport.addEventListener("scroll", () => {
  drawTimelineRuler(duration(),timelineSpan());
  redrawAutomation();
});
timelineViewport.addEventListener("wheel", event => {
  if (!event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  if (!event.deltaY || !duration()) return;
  const offset = event.clientX - timelineViewport.getBoundingClientRect().left;
  setTimelineZoom(timelineZoom * (event.deltaY < 0 ? 2 : .5),offset);
},{passive:false});
timeline();
const editorSession = api("/api/session").then(session => {
  token = session.token;
  session.media.forEach(addMedia);
  fxPresets = session.fxPresets || {};
  showFxPresets();
  return session;
}).catch(error => { $("importStatus").textContent = error.message; });
