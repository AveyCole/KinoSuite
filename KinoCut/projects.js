"use strict";

const projectDialog = $("projectDialog");
const projectStatus = $("projectStatus");
const projectDownload = $("projectDownload");
let projectBusy = false;

function currentProject() {
  const genie = geniePlan && {
    forward:geniePlan.forward, seed:geniePlan.seed, frames:geniePlan.frames, mode:geniePlan.mode,
    source:{start:geniePlan.source.start,end:geniePlan.source.end},
    settings:Object.fromEntries(["genieIn","genieOut","genieLength","genieCount","genieSeed",
      "genieOrder","genieName"].map(key => [key,$(key).value]))
  };
  const used = new Set([...clips,...audioClips,...videoLayers,...(genie?.forward || [])].map(clip => clip.asset));
  for (const overlay of overlays) if (overlay.sticker) used.add(overlay.sticker);
  const assets = [...media.values()].filter(item => used.has(item.id) || (!item.pinned && !item.library)).map(item => item.id);
  return {title:$("projectName").value,videoName:$("project").value,size:[canvas.width,canvas.height],playhead:time,
    clips,audioClips,videoLayers,trackMix,automation,automationFollow,markers,snapLanes:$("snapLanes").checked,loopPreview:$("loopEditor").checked,overlays,genie,assets};
}

function projectOperation(text) {
  if (projectBusy || !token) return false;
  projectBusy = true;
  projectStatus.value = text;
  projectDownload.hidden = true;
  $("closeProject").disabled = true;
  if (!projectDialog.open) projectDialog.showModal();
  return true;
}

function finishProjectOperation() {
  projectBusy = false;
  $("closeProject").disabled = false;
}

async function saveProject() {
  if (!projectOperation("Packing the edit and its media…")) return;
  $("projectNaming").hidden = $("prepareProject").hidden = true;
  try {
    const {id} = await api("/api/project/save",{
      method:"POST",headers:{"X-Editor-Token":token,"Content-Type":"application/json"},
      body:JSON.stringify(currentProject())
    });
    while (true) {
      const job = await api("/api/jobs/" + id);
      if (job.state === "error") throw new Error(job.error);
      if (job.state === "done") {
        projectStatus.value = job.name + " is ready.";
        projectDownload.href = "/download/" + id;
        projectDownload.download = job.name;
        projectDownload.hidden = false;
        projectDownload.focus();
        return;
      }
      await delay(150);
    }
  } catch (error) {
    projectStatus.value = error.message;
    $("projectNaming").hidden = $("prepareProject").hidden = false;
  } finally {
    finishProjectOperation();
  }
}

function restoredOverlay(value,total) {
  if (!value || typeof value !== "object") return null;
  const finite = (number,fallback) => Number.isFinite(number) ? number : fallback;
  const color = (hex,fallback) => typeof hex === "string" && /^#[0-9a-f]{6}$/i.test(hex) ? hex : fallback;
  let start = clamp(finite(value.start,0),0,total);
  let end = clamp(finite(value.end,total),start,total);
  if (end <= start) return null;
  if (value.sticker && media.get(value.sticker)?.kind !== "sticker") return null;
  const motion = {};
  for (const [property,{min,max}] of Object.entries(motionProperties)) {
    const keys = value.motion?.[property];
    if (!Array.isArray(keys)) continue;
    motion[property] = keys.slice(0,250).filter(key => key && Number.isFinite(key.at) && Number.isFinite(key.value))
      .map(key => ({at:Math.max(0,key.at),value:clamp(key.value,min,max),
        ease:Object.hasOwn(motionEases,key.ease) ? key.ease : "linear"})).sort((a,b)=>a.at-b.at);
  }
  return {
    id:++serial,text:String(value.text ?? "").slice(0,500),font:fontNames.has(value.font) ? value.font : "Arial",
    sticker:value.sticker || undefined,
    captionBeats:Array.isArray(value.captionBeats) && value.captionBeats.length <= 250 &&
      value.captionBeats.every((at,i,beats) => Number.isFinite(at) && at >= (i ? beats[i-1] : 0))
      ? value.captionBeats : undefined,
    size:clamp(finite(value.size,90),12,400),color:color(value.color,"#ffffff"),
    background:["box","pill","band","lines"].includes(value.background) ? value.background : "none",
    fill:color(value.fill,"#000000"),fillOpacity:clamp(finite(value.fillOpacity,78),0,100),
    x:clamp(finite(value.x,.5),0,1),y:clamp(finite(value.y,.5),0,1),start,end,
    positionOffset:Array.isArray(value.positionOffset) && value.positionOffset.length === 2 &&
      value.positionOffset.every(Number.isFinite) ? value.positionOffset : undefined,
    track:Array.isArray(value.track) ? value.track.slice(0,1000).filter(point =>
      Array.isArray(point) && point.length === 3 && point.every(Number.isFinite)).sort((a,b)=>a[0]-b[0]) : undefined,
    motion:Object.keys(motion).length ? motion : undefined,
    fx:value.fx && typeof value.fx === "object" ? {...loomDefaults,...value.fx,transition:"Off"} : undefined,
    entrance:textTransitions.includes(value.entrance) ? value.entrance : "Off",
    exit:textTransitions.includes(value.exit) ? value.exit : "Off",
    entranceLength:clamp(finite(value.entranceLength,.5),.1,10),
    exitLength:clamp(finite(value.exitLength,.5),.1,10)
  };
}

function restoreProject(edit, assets) {
  clearEditHistory();
  setPlaying(false);
  pauseGenie();
  resetGeniePlan();
  selectWorkspace("editor");
  const format = Array.isArray(edit.size) ? edit.size.join(",") : "1080,1920";
  $("format").value = [...$("format").options].some(option => option.value === format) ? format : "1080,1920";
  [canvas.width,canvas.height] = $("format").value.split(",").map(Number);
  $("projectName").value = String(edit.title || "").slice(0,100);
  $("project").value = String(edit.videoName ?? edit.title ?? "").slice(0,100);
  const retained = [...media.values()].filter(item => item.pinned || item.library);
  media.clear();
  $("assets").replaceChildren();
  [...retained,...assets].forEach(addMedia);
  clips.splice(0,clips.length,...(edit.clips || []).map(clip => ({...clip,id:++serial})));
  audioClips.splice(0,audioClips.length,...(edit.audioClips || []).map(clip => ({...clip,id:++serial})).sort((a,b) => a.at-b.at));
  videoLayers.splice(0,videoLayers.length,...(edit.videoLayers || []).map(layer => ({...layer,id:++serial,speed:1})));
  markers.splice(0,markers.length,...(Array.isArray(edit.markers) ? edit.markers.slice(0,1000)
    .filter(marker => marker && Number.isFinite(marker.at) && marker.at >= 0)
    .map(marker => ({at:marker.at,name:String(marker.name || "Marker").slice(0,60),
      color:/^#[0-9a-f]{6}$/i.test(marker.color) ? marker.color : "#c084fc",beat:marker.beat === true})) : []));
  for (const [name,track] of Object.entries(trackMix)) {
    const saved = edit.trackMix?.[name];
    track.volume = Number.isFinite(saved?.volume) ? clamp(Math.round(saved.volume),0,100) : 100;
    track.muted = saved?.muted === true;
  }
  showTrackMix();
  for (const lane of Object.keys(automation)) {
    automation[lane] = edit.automation?.[lane] || [];
    automationFollow[lane] = "";
  }
  for (const lane of Object.keys(automationFollow)) {
    const source = edit.automationFollow?.[lane];
    if (typeof source === "string" && Object.hasOwn(automation,source) && canFollowAutomation(lane,source)) {
      automationFollow[lane] = source;
    }
  }
  $("snapLanes").checked = edit.snapLanes === true;
  $("loopEditor").checked = edit.loopPreview === true;
  const layers = Array.isArray(edit.overlays) ? edit.overlays : [];
  overlays.splice(0,overlays.length,...layers.map(layer => restoredOverlay(layer,duration())).filter(Boolean));
  active = null;
  previewFx.reset();
  select(clips[0] || audioClips[0] || null);
  seek(Number.isFinite(edit.playhead) ? edit.playhead : 0);
  fit();
  const saved = edit.genie;
  if (saved && Array.isArray(saved.forward) && saved.forward.length && Number.isInteger(saved.frames) && saved.frames >= 3) {
    const first = saved.forward[0];
    const item = media.get(first.asset);
    if (!item) return;
    const mode = ["once","loop","ping"].includes(saved.mode) ? saved.mode : "once";
    const start = Number(saved.source?.start), end = Number(saved.source?.end);
    const source = {item,start:Number.isFinite(start) ? start : 0,end:Number.isFinite(end) ? end : item.duration,
      speed:first.speed,crop:first.crop};
    $("genieMode").value = mode;
    refreshGenieSources();
    $("genieSource").value = item.id;
    selectGenieSource();
    for (const key of ["genieIn","genieOut","genieLength","genieCount","genieSeed","genieOrder","genieName"]) {
      if (typeof saved.settings?.[key] === "string") $(key).value = saved.settings[key];
    }
    geniePlan = {source:genieSources.get(item.id) || source,forward:saved.forward,seed:Number(saved.seed) || 0,frames:saved.frames,mode};
    [genieCanvas.width,genieCanvas.height] = [canvas.width,canvas.height];
    rebuildGenie();
  }
}

async function loadProject(file) {
  $("projectNaming").hidden = $("prepareProject").hidden = true;
  if (!projectOperation("Opening " + file.name + "…")) return;
  try {
    const result = await api("/api/project/open",{method:"POST",headers:{"X-Editor-Token":token},body:file});
    restoreProject(result.project,result.media);
    finishProjectOperation();
    projectDialog.close();
    $("editStatus").textContent = file.name + " opened.";
  } catch (error) {
    projectStatus.value = error.message;
    finishProjectOperation();
  }
}

const projectMenu = $("projectMenu");
const projectMenuToggle = projectMenu.querySelector("summary");

function hasProjectContent() {
  return clips.length || audioClips.length || videoLayers.length || overlays.length || markers.length ||
    geniePlan || currentProject().assets.some(id => !media.get(id)?.library);
}

$("newProject").onclick = () => {
  if (projectBusy || !token) return;
  if (hasProjectContent() && !window.confirm("Start a new project and replace the current edit? Save first to keep it.")) return;
  restoreProject({size:[1080,1920]},[]);
  $("editStatus").textContent = "New project.";
};

projectMenu.addEventListener("contextmenu",event => {
  event.preventDefault();
  projectMenu.open = true;
});
document.addEventListener("pointerdown",event => {
  if (!projectMenu.contains(event.target)) projectMenu.open = false;
});
projectMenu.addEventListener("click",event => {
  if (event.target.closest("button")) {
    projectMenu.open = false;
    projectMenuToggle.focus();
  }
},true);
document.addEventListener("keydown",event => {
  if (event.key === "Escape" && projectMenu.open) {
    projectMenu.open = false;
    projectMenuToggle.focus();
    return;
  }
  if (event.defaultPrevented || event.repeat || event.altKey || event.shiftKey ||
      !(event.metaKey || event.ctrlKey) || document.querySelector("dialog[open]")) return;
  const action = {n:"newProject",o:"openProject",s:"saveProject"}[event.key.toLowerCase()];
  if (action) {
    event.preventDefault();
    projectMenu.open = false;
    $(action).click();
  }
});

$("saveProject").onclick = () => {
  if (projectBusy || !token) return;
  projectStatus.value = "";
  projectDownload.hidden = true;
  $("projectNaming").hidden = $("prepareProject").hidden = false;
  projectDialog.showModal();
  $("projectName").focus();
};
$("prepareProject").onclick = saveProject;
$("projectName").onkeydown = event => {
  if (event.key === "Enter") { event.preventDefault(); saveProject(); }
};
$("openProject").onclick = () => {
  if (projectBusy || !token) return;
  if (hasProjectContent() && !window.confirm("Open another project and replace the current edit? Save first to keep it.")) return;
  $("projectFile").click();
};
$("projectFile").onchange = event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (file) loadProject(file);
};
projectDialog.addEventListener("cancel",event => { if (projectBusy) event.preventDefault(); });

