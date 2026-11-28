"use strict";

const genieVideo = document.createElement("video");
genieVideo.preload = "auto";
genieVideo.muted = true;
genieVideo.playsInline = true;
const genieCanvas = $("genieCanvas");
const genieContext = genieCanvas.getContext("2d");
const genieSources = new Map();
let geniePlan = null;
let genieBusy = false;
let geniePlaying = false;
let genieIndex = 0;
let genieSeek = null;
let geniePreviewRequest = 0;
let geniePlayback = 0;
let genieDragPlan = null;
const genieDragType = 'application/x-kinocut-genie-step';
const genieTrash = $("genieTrash");

function refreshGenieSources() {
  const picker = $("genieSource");
  const previous = picker.value;
  picker.replaceChildren();
  genieSources.clear();
  if (clips.includes(selected)) {
    const item = media.get(selected.asset);
    genieSources.set("clip:" + selected.id, { item, start:selected.start, end:selected.end,
      speed:selected.speed, crop:[...selected.crop], stretch:selected.stretch === true });
    picker.add(new Option("Selected clip · " + item.name,"clip:" + selected.id));
  }
  for (const item of media.values()) {
    if (item.kind !== "video") continue;
    genieSources.set(item.id,{item,start:0,end:item.duration,speed:1,crop:[0,0,0,0]});
    picker.add(new Option(item.name,item.id));
  }
  if (!picker.options.length) {
    picker.add(new Option("Import a video in Editor",""));
  } else if (genieSources.has(previous)) {
    picker.value = previous;
  }
  picker.disabled = !genieSources.size;
}

function selectGenieSource() {
  const source = genieSources.get($("genieSource").value);
  $("genieIn").value = source?.start ?? 0;
  $("genieOut").value = source?.end ?? 0;
  for (const name of ["genieIn","genieOut"]) {
    $(name).min = source?.start ?? 0;
    $(name).max = source?.end ?? 0;
  }
  resetGeniePlan();
}

function showGenie(show) {
  if (show) {
    setPlaying(false);
    const previous = $("genieSource").value;
    const before = genieSources.get(previous);
    refreshGenieSources();
    const now = genieSources.get($("genieSource").value);
    if (!before || !now || before.item !== now.item || before.start !== now.start ||
        before.end !== now.end || before.speed !== now.speed || before.stretch !== now.stretch ||
        before.crop.some((value,i) => value !== now.crop[i])) {
      selectGenieSource();
    }
  } else {
    pauseGenie();
  }
  selectWorkspace(show ? "genie" : "editor");
  if (show) fitGenieCanvas();
}

function genieRandom(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) >>> 0;
    let bits = Math.imul(seed ^ (seed >>> 15),seed | 1);
    bits ^= bits + Math.imul(bits ^ (bits >>> 7),bits | 61);
    return ((bits ^ (bits >>> 14)) >>> 0) / 4294967296;
  };
}

function geniePicks(pool,count,seed,repeat) {
  const random = genieRandom(seed);
  const order = [];
  const swaps = new Map();
  for (let i = 0; i < count; i++) {
    if (repeat) {
      order.push(Math.floor(random()*pool));
    } else {
      const index = i + Math.floor(random()*(pool-i));
      order.push(swaps.get(index) ?? index);
      swaps.set(index,swaps.get(i) ?? i);
    }
  }
  return order;
}

function fitGenieCanvas() {
  const stage = genieCanvas.parentElement;
  const scale = Math.min(stage.clientWidth/genieCanvas.width,stage.clientHeight/genieCanvas.height);
  genieCanvas.style.width = genieCanvas.width * scale + "px";
  genieCanvas.style.height = genieCanvas.height * scale + "px";
  paintGenie();
}

function resetGeniePlan() {
  if (genieBusy) return;
  pauseGenie();
  geniePlan = null;
  genieSeek = null;
  geniePreviewRequest++;
  $("genieRoll").replaceChildren();
  $("genieStatus").value = "";
  updateGenieButtons();
  paintGenie();
}

function updateGenieButtons() {
  $("geniePlay").disabled = !geniePlan || genieBusy;
  $("genieSave").disabled = !geniePlan || genieBusy;
  $("genieGenerate").disabled = !genieSources.size || genieBusy;
  $("genieMode").disabled = genieBusy;
  genieTrash.setAttribute("aria-disabled",String(!geniePlan || genieBusy));
}

function generateGenie(event) {
  event.preventDefault();
  if (genieBusy) return;
  resetGeniePlan();
  const source = genieSources.get($("genieSource").value);
  if (!source) return;
  const from = $("genieIn").valueAsNumber;
  const to = $("genieOut").valueAsNumber;
  const seconds = $("genieLength").valueAsNumber;
  const count = $("genieCount").valueAsNumber;
  if (!(from >= source.start && to <= source.end && from < to)) {
    $("genieStatus").value = "Choose a valid in and out point.";
    return;
  }
  if (!(seconds >= .1 && seconds <= 10 && Number.isInteger(count) && count >= 1 && count <= 128)) {
    $("genieStatus").value = "Choose 1–128 steps from 0.1–10 seconds each.";
    return;
  }
  const frames = Math.round(seconds*30);
  const slice = frames/30 * source.speed;
  if (slice < .02) {
    $("genieStatus").value = "Increase step length to use this slowed-down clip.";
    return;
  }
  const available = Math.floor((to-from+1e-9)/slice);
  const repeats = $("genieOrder").value === "repeat";
  if (available < 1 || (!repeats && count > available)) {
    $("genieStatus").value = available < 1 ? "The selected range is too short for one step." :
      "Only " + available + " slices fit. Use fewer steps, a shorter step length, or allow repeats.";
    return;
  }
  const seed = $("genieSeed").value === "" ? crypto.getRandomValues(new Uint32Array(1))[0] : $("genieSeed").valueAsNumber;
  if (!(Number.isInteger(seed) && seed >= 0 && seed <= 0xFFFFFFFF)) {
    $("genieStatus").value = "Use a whole-number seed from 0 to 4294967295.";
    return;
  }
  const order = geniePicks(available,count,seed,repeats);
  const sections = order.map((index) => ({
    asset:source.item.id,sourceIndex:index,start:from+index*slice,end:Math.min(to,from+(index+1)*slice),
    speed:source.speed,crop:[...source.crop],stretch:source.stretch === true
  }));
  geniePlan = {source,forward:sections,seed,frames,mode:$("genieMode").value};
  [genieCanvas.width,genieCanvas.height] = [canvas.width,canvas.height];
  rebuildGenie();
}

function genieSummary(plan = geniePlan) {
  if (!plan) return "";
  return plan.sections.length + " steps · " + stamp(plan.frames*plan.sections.length/30) + " · Seed " + plan.seed;
}

function clearStepDrop() {
  $("genieRoll").querySelectorAll(".drop-before,.drop-after").forEach(el => el.classList.remove("drop-before","drop-after"));
  genieTrash.classList.remove("drop-remove");
}

function isGenieStepDrag(event) {
  return !genieBusy && geniePlan && genieDragPlan === geniePlan && event.dataTransfer.types.includes(genieDragType);
}

function genieDroppedIndex(event) {
  const value = event.dataTransfer.getData(genieDragType);
  return /^\d+$/.test(value) ? Number(value) : -1;
}

function removeGenieStep(index) {
  if (!geniePlan || genieBusy || index < 0 || index >= geniePlan.forward.length) return;
  const remaining = geniePlan.forward.filter((_,i) => i !== index);
  if (!remaining.length) {
    resetGeniePlan();
    $("genieStatus").value = "Sequence is empty.";
    return;
  }
  geniePlan.forward = remaining;
  rebuildGenie();
}

genieTrash.ondragover = event => {
  if (!isGenieStepDrag(event)) return;
  event.preventDefault();
  clearStepDrop();
  genieTrash.classList.add("drop-remove");
  event.dataTransfer.dropEffect = "move";
};
genieTrash.ondragleave = clearStepDrop;
genieTrash.ondrop = event => {
  if (!isGenieStepDrag(event)) return;
  event.preventDefault();
  clearStepDrop();
  genieDragPlan = null;
  removeGenieStep(genieDroppedIndex(event));
};

function rebuildGenie() {
  pauseGenie();
  const plan = geniePlan;
  const forward = plan.forward;
  const order = forward.map((_,index) => index);
  if (plan.mode === "ping" && order.length > 2) order.push(...order.slice(1,-1).reverse());
  const sections = order.map(index => forward[index]);
  geniePlan = {...plan,sections,order,visual:null};
  const roll = $("genieRoll");
  roll.replaceChildren();
  for (const [index,section] of forward.entries()) {
    const button = document.createElement("button");
    button.className = "genie-step";
    button.textContent = (section.sourceIndex ?? index)+1;
    button.title = "Step " + (index+1) + " · Source " + stamp(section.start) + " · Drag to reorder or trash";
    button.draggable = true;
    button.setAttribute("aria-keyshortcuts","Delete");
    button.onclick = () => geniePlaying ? playGenie(index) : openGenieStep(index,false);
    button.onkeydown = event => {
      if (event.key !== "Delete" || event.repeat || genieBusy) return;
      event.preventDefault();
      removeGenieStep(index);
      (roll.children[Math.min(index,roll.children.length-1)] || $("genieGenerate")).focus();
    };
    button.ondragstart = event => {
      if (genieBusy) { event.preventDefault(); return; }
      genieDragPlan = geniePlan;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(genieDragType,String(index));
    };
    button.ondragover = event => {
      if (!isGenieStepDrag(event)) return;
      event.preventDefault();
      clearStepDrop();
      const box = button.getBoundingClientRect();
      button.classList.add(event.clientX >= box.left+box.width/2 ? "drop-after" : "drop-before");
      event.dataTransfer.dropEffect = "move";
    };
    button.ondragleave = clearStepDrop;
    button.ondragend = () => {
      genieDragPlan = null;
      clearStepDrop();
    };
    button.ondrop = event => {
      if (!isGenieStepDrag(event)) return;
      event.preventDefault();
      const before = button.classList.contains("drop-before");
      clearStepDrop();
      const old = genieDroppedIndex(event);
      if (old < 0 || old >= forward.length || old === index) return;
      const target = index + (before ? 0 : 1) - (old < index ? 1 : 0);
      if (old === target) return;
      const reordered = [...forward];
      const [step] = reordered.splice(old,1);
      reordered.splice(target,0,step);
      geniePlan.forward = reordered;
      rebuildGenie();
    };
    roll.append(button);
  }
  genieIndex = 0;
  updateGenieButtons();
  $("genieStatus").value = "Preparing video preview…";
  fitGenieCanvas();
  openGenieStep(0,false);
  prepareAudition(sections,plan.mode !== "once").catch(() => {});
}

async function prepareGenieVisual(plan) {
  if (!plan.visual) {
    plan.visual = (async () => {
      const {id} = await api("/api/genie-preview",{
        method:"POST",headers:{"X-Editor-Token":token,"Content-Type":"application/json"},
        body:JSON.stringify({size:[genieCanvas.width,genieCanvas.height],clips:plan.sections})
      });
      while (true) {
        const job = await api("/api/jobs/" + id);
        if (job.state === "done") return "/genie-preview/" + id;
        if (job.state === "error") throw new Error(job.error);
        if (geniePlan === plan && $("genieStatus").value.startsWith("Preparing video preview")) {
          $("genieStatus").value = "Preparing video preview · " + job.progress + "%";
        }
        await delay(150);
      }
    })().catch(error => { plan.visual = null; throw error; });
  }
  return plan.visual;
}

function paintGenie() {
  if (geniePlan && (genieVideo.readyState < 2 || genieVideo.seeking || genieSeek !== null)) return;
  genieContext.fillStyle = "#000";
  genieContext.fillRect(0,0,genieCanvas.width,genieCanvas.height);
  if (geniePlan && genieVideo.videoWidth) drawClipFrame(genieContext,genieVideo,[0,0,0,0]);
  paintDetached(genieCanvas);
}

function pauseGenie() {
  geniePlayback++;
  geniePlaying = false;
  stopAudition("genie");
  genieVideo.pause();
  $("geniePlay").textContent = "▶ Audition";
}

function markGenieStep(index) {
  if (genieIndex !== index) genieIndex = index;
  const logical = geniePlan?.order[index];
  for (const [i,button] of [...$("genieRoll").children].entries()) button.classList.toggle("current",i === logical);
}

async function openGenieStep(index,play) {
  const plan = geniePlan;
  if (!plan) return false;
  const request = ++geniePreviewRequest;
  markGenieStep(index);
  if (!play) genieVideo.pause();
  genieSeek = index * plan.frames/30;
  try {
    const url = await prepareGenieVisual(plan);
    if (request !== geniePreviewRequest || plan !== geniePlan) return false;
    if (genieVideo.getAttribute("src") !== url) genieVideo.src = url;
    else if (genieVideo.readyState >= 1) applyGenieSeek();
    for (let attempts = 0; attempts < 200; attempts++) {
      if (request !== geniePreviewRequest || plan !== geniePlan) return false;
      if (genieVideo.readyState >= 2 && !genieVideo.seeking && genieSeek === null) {
        if (!geniePlaying && $("genieStatus").value.startsWith("Preparing video preview")) {
          $("genieStatus").value = genieSummary();
        }
        return true;
      }
      await delay(35);
    }
    throw new Error("The preview video did not open.");
  } catch (error) {
    if (request === geniePreviewRequest) {
      pauseGenie();
      $("genieStatus").value = error.message;
    }
    return false;
  }
}

function applyGenieSeek() {
  if (genieSeek === null || !geniePlan) return;
  if (Math.abs(genieVideo.currentTime-genieSeek) > .002 || genieVideo.seeking) genieVideo.currentTime = genieSeek;
  else finishGenieSeek();
}

function finishGenieSeek() {
  if (genieVideo.seeking || !geniePlan || genieSeek === null) return;
  genieSeek = null;
  paintGenie();
}

async function playGenie(index) {
  if (!geniePlan) return;
  stopAudition("genie");
  const plan = geniePlan;
  const request = ++geniePlayback;
  const stepLength = plan.frames/30;
  geniePlaying = true;
  genieVideo.pause();
  $("geniePlay").textContent = "❚❚ Stop";
  $("genieStatus").value = "Preparing video preview…";
  if (!await openGenieStep(index,true) || request !== geniePlayback || !geniePlaying) return;
  const loop = plan.mode !== "once";
  genieVideo.loop = loop;
  $("genieStatus").value = "Preparing audio…";
  let started = false;
  startAudition("genie",plan.sections,index*stepLength,(position) => {
    if (!geniePlaying || geniePlan !== plan) return;
    const step = Math.min(plan.sections.length-1,Math.floor(position/stepLength + .00001));
    if (genieIndex !== step) markGenieStep(step);
    if (!started || (genieVideo.paused && !genieVideo.ended)) {
      started = true;
      genieVideo.play().catch(error => {
        if (error.name !== "AbortError" && geniePlan === plan) {
          pauseGenie();
          $("genieStatus").value = error.message;
        }
      });
    }
    if (!genieVideo.seeking && Math.abs(genieVideo.currentTime-position) > .10) {
      genieSeek = Math.min(position,genieVideo.duration-.001);
      applyGenieSeek();
    }
    $("genieStatus").value = "Playing · " + stamp(position);
    paintGenie();
  },error => {
    pauseGenie();
    $("genieStatus").value = error || genieSummary(plan);
  },loop);
}

async function resampleGenie() {
  if (!geniePlan || genieBusy) return;
  pauseGenie();
  genieBusy = true;
  updateGenieButtons();
  const progress = $("genieProgress");
  progress.hidden = false;
  progress.value = 0;
  $("genieStatus").value = "Resampling…";
  const auth = {"X-Editor-Token":token};
  const name = $("genieName").value.trim() || "Sequence Genie " + geniePlan.seed;
  try {
    const {id} = await api("/api/export",{
      method:"POST", headers:{...auth,"Content-Type":"application/json"},
      body:JSON.stringify({name,size:[genieCanvas.width,genieCanvas.height],clips:geniePlan.sections,overlays:[],loop:geniePlan.mode !== "once"})
    });
    while (true) {
      const job = await api("/api/jobs/" + id);
      if (job.state === "error") throw new Error(job.error);
      if (job.state === "done") break;
      progress.value = job.progress;
      if (job.current) $("genieStatus").value = "Rendering step " + job.current + " / " + job.total;
      await delay(300);
    }
    const result = await api("/api/library/" + id,{method:"POST",headers:auth});
    addMedia(result);
    refreshGenieSources();
    $("genieStatus").value = result.name + " added to Media.";
  } catch (error) {
    $("genieStatus").value = error.message;
  } finally {
    progress.hidden = true;
    genieBusy = false;
    updateGenieButtons();
  }
}

genieVideo.addEventListener("loadedmetadata",applyGenieSeek);
genieVideo.addEventListener("loadeddata",paintGenie);
genieVideo.addEventListener("seeked",finishGenieSeek);
genieVideo.addEventListener("error",() => {
  if (!geniePlan) return;
  pauseGenie();
  $("genieStatus").value = "The source preview could not be loaded.";
});
$("editorTab").onclick = () => showGenie(false);
$("genieTab").onclick = () => showGenie(true);
$("genieSource").onchange = selectGenieSource;
$("genieSetup").onsubmit = generateGenie;
$("genieMode").onchange = () => {
  if (!genieBusy && geniePlan) {
    geniePlan.mode = $("genieMode").value;
    rebuildGenie();
  }
};
for (const key of ["genieIn","genieOut","genieLength","genieCount","genieOrder","genieSeed"]) $(key).onchange = resetGeniePlan;
$("genieSave").onclick = resampleGenie;
$("geniePlay").onclick = () => {
  if (geniePlaying) pauseGenie();
  else playGenie(0);
};
new ResizeObserver(fitGenieCanvas).observe(genieCanvas.parentElement);

