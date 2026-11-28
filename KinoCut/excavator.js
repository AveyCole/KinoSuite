"use strict";

function selectWorkspace(name) {
  for (const page of ["editor","genie","excavator","phone"]) {
    $(page+"Workspace").hidden = name !== page;
    $(page+"Tab").setAttribute("aria-pressed",String(name === page));
  }
  $("save").hidden = name !== "editor";
}

$("excavatorTab").onclick = () => {
  setPlaying(false);
  pauseGenie();
  selectWorkspace("excavator");
};
const excavationQuery = $("excavationQuery");
const excavationProvider = $("excavationProvider");
const excavationStatus = $("excavationStatus");
let activeExcavation = 0;
let detailQueue = Promise.resolve();
let youtubeKeySaved = false;
const youtubeKeyDialog = $("youtubeKeyDialog");
const youtubeKeyInput = $("youtubeKey");
const youtubeKeyStatus = $("youtubeKeyStatus");
const youtubeKeySave = $("youtubeKeySave");
const youtubeKeyCancel = $("youtubeKeyCancel");

function markYoutubeKeySaved() {
  youtubeKeySaved = true;
  $("youtubeKeySettings").textContent = "Change API key";
}

editorSession.then(session => {
  if (session?.youtubeKeySaved) markYoutubeKeySaved();
});
$("youtubeKeySettings").onclick = () => {
  youtubeKeyStatus.value = "";
  youtubeKeyDialog.showModal();
};
youtubeKeyDialog.addEventListener("close", () => { youtubeKeyInput.value = ""; });
youtubeKeyDialog.addEventListener("cancel", event => {
  if (youtubeKeySave.disabled) event.preventDefault();
});
youtubeKeyCancel.onclick = () => youtubeKeyDialog.close();
$("youtubeKeyForm").onsubmit = async event => {
  event.preventDefault();
  if (youtubeKeySave.disabled) return;
  youtubeKeySave.disabled = youtubeKeyCancel.disabled = youtubeKeyInput.disabled = true;
  youtubeKeyStatus.value = "Checking the key with YouTube…";
  try {
    await editorSession;
    await api("/api/excavator/youtube-key",{
      method:"POST",headers:{"Content-Type":"application/json","X-Editor-Token":token},
      body:JSON.stringify({key:youtubeKeyInput.value.trim()})
    });
    markYoutubeKeySaved();
    youtubeKeyDialog.close();
    excavationStatus.value = "YouTube API key saved.";
  } catch (error) {
    youtubeKeyStatus.value = error.message;
  } finally {
    youtubeKeySave.disabled = youtubeKeyCancel.disabled = youtubeKeyInput.disabled = false;
    if (youtubeKeyDialog.open) youtubeKeyInput.focus();
  }
};

function openExternal(url) {
  if (nativeAudio) nativeAudio.postMessage({type:"externalLink",url});
  else window.open(url,"_blank","noopener,noreferrer");
}
const youtubeSignInDialog = $("youtubeSignInDialog");
const youtubeCookies = $("youtubeCookies");
let youtubeSignInRetry;

function showYoutubeSignIn(message, retry) {
  if (youtubeSignInDialog.open) return;
  youtubeSignInRetry = retry;
  $("youtubeSignInStatus").value = message;
  youtubeSignInDialog.showModal();
}

$("youtubeSignInOpen").onclick = () => openExternal("https://www.youtube.com/");
$("youtubeSignInHelp").onclick = () => openExternal("https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies");
$("youtubeSignInCancel").onclick = () => youtubeSignInDialog.close();
youtubeSignInDialog.addEventListener("close", () => {
  if (youtubeSignInDialog.open) return;
  youtubeCookies.value = "";
  youtubeSignInRetry = null;
});
$("youtubeSignInForm").onsubmit = event => {
  event.preventDefault();
  const file = youtubeCookies.files[0];
  if (!file || !youtubeSignInRetry) return;
  if (file.size === 0 || file.size > 128 * 1024) {
    $("youtubeSignInStatus").value = "Choose a YouTube cookies file under 128 KB.";
    return;
  }
  const retry = youtubeSignInRetry;
  youtubeCookies.value = "";
  youtubeSignInDialog.close();
  retry(file);
};
function youtubeLink(query) {
  return /^https:\/\/(?:(?:www|m|music)\.youtube\.com|youtube\.com|youtu\.be)\//i.test(query);
}
function youtubeSearchUrl() {
  const query = excavationQuery.value.trim();
  if (youtubeLink(query)) return query;
  return "https://www.youtube.com/results?search_query=" + encodeURIComponent(query);
}
$("youtubeSearch").onclick = () => openExternal(youtubeSearchUrl());
$("youtubeStudio").onclick = () => openExternal("https://studio.youtube.com/");
function excavationMode() {
  const query = excavationQuery.value.trim();
  const youtube = excavationProvider.value === "youtube" || youtubeLink(query);
  $("youtubeTools").hidden = !youtube;
  $("excavationFollowRow").hidden = youtube || excavationProvider.value !== "page" && !query.startsWith("https://");
}
excavationQuery.oninput = excavationMode;
excavationProvider.onchange = excavationMode;

function lengthLabel(value) {
  return Number.isFinite(value) && value > 0 ? stamp(value).slice(0,-4) : "Length unknown";
}
function retryImportAfter(button,seconds) {
  const ready = Date.now() + seconds * 1000;
  const show = () => {
    const remaining = Math.max(0,Math.ceil((ready-Date.now())/1000));
    button.textContent = remaining ? "Retry in " + stamp(remaining).slice(0,-4) : "Retry import";
    button.disabled = remaining > 0;
    if (remaining && button.isConnected) setTimeout(show,1000);
  };
  show();
}

function resultCard(hit) {
  const card = document.createElement("article");
  card.className = "excavation-result";
  const art = document.createElement("div");
  art.className = "excavation-thumb";
  const placeholder = document.createElement("span");
  placeholder.textContent = "Thumbnail unavailable";
  art.append(placeholder);
  if (hit.thumbnail) {
    const image = document.createElement("img");
    image.alt = "";
    image.loading = "lazy";
    image.onerror = () => image.remove();
    image.src = "/api/excavator/thumb/" + hit.id;
    art.append(image);
  }
  const duration = document.createElement("span");
  duration.className = "excavation-duration";
  duration.textContent = lengthLabel(hit.duration);
  art.append(duration);
  if (!hit.duration && hit.provider !== "YouTube" && hit.provider !== "Wikimedia Commons") {
    const search = activeExcavation;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      detailQueue = detailQueue.then(async () => {
        if (search !== activeExcavation || !card.isConnected) return;
        try {
          const data = await api("/api/excavator/details/" + hit.id,{method:"POST",headers:{"X-Editor-Token":token}});
          duration.textContent = lengthLabel(data.duration);
        } catch {}
      });
    });
    observer.observe(art);
  }
  const title = document.createElement("h3");
  title.textContent = hit.title;
  const info = document.createElement("p");
  info.textContent = [hit.provider,hit.license || "License not listed",hit.credit].filter(Boolean).join(" · ");
  const row = document.createElement("div");
  row.className = "excavation-actions";
  const add = document.createElement("button");
  add.className = "primary";
  add.textContent = "Import to Media";
  let signInMessage = "";
  const importHit = async cookies => {
    if (add.disabled) return;
    add.disabled = true;
    add.textContent = "Importing…";
    try {
      const {id} = await api("/api/excavator/import/" + hit.id,
        {method:"POST",headers:{"X-Editor-Token":token},body:cookies});
      while (true) {
        const job = await api("/api/jobs/" + id);
        if (job.state === "error") {
          const error = new Error(job.error);
          error.retryAfter = job.retryAfter;
          error.youtubeSignIn = job.youtubeSignIn;
          throw error;
        }
        if (job.state === "done") {
          addMedia(job.media);
          queuePreview(job.media);
          add.textContent = "Added to Media";
          const shots = document.createElement("button");
          shots.textContent = "Browse shots";
          shots.onclick = () => showExcavatedShots(shots,card,job.media);
          row.append(shots);
          showExcavatedShots(shots,card,job.media);
          return;
        }
        add.textContent = job.progress ? "Importing · " + job.progress + "%" : "Importing…";
        await delay(350);
      }
    } catch (error) {
      excavationStatus.value = error.message;
      if (error.retryAfter) {
        retryImportAfter(add,error.retryAfter);
        return;
      }
      add.disabled = false;
      signInMessage = error.youtubeSignIn || cookies ? error.message : "";
      add.textContent = signInMessage ? "Sign in to import" : "Retry import";
      if (signInMessage && card.isConnected) showYoutubeSignIn(signInMessage, importHit);
    }
  };
  add.onclick = () => signInMessage ? showYoutubeSignIn(signInMessage, importHit) : importHit();
  row.append(add);
  if (hit.page.startsWith("https://")) {
    const source = document.createElement("button");
    source.textContent = "Source";
    source.onclick = () => openExternal(hit.page);
    row.append(source);
    const copy = document.createElement("button");
    copy.textContent = "Copy credit";
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText([hit.title,hit.credit,hit.license,hit.page].filter(Boolean).join(" · "));
        copy.textContent = "Copied";
      } catch (error) {
        excavationStatus.value = error.message;
      }
    };
    row.append(copy);
  }
  if (hit.media.startsWith("https://")) {
    const original = document.createElement("button");
    original.textContent = "Open file";
    original.onclick = () => openExternal(hit.media);
    row.append(original);
  }
  card.append(art,title,info,row);
  return card;
}

async function showExcavatedShots(button,card,item) {
  button.disabled = true;
  button.textContent = "Finding shots…";
  try {
    const {points} = await api("/api/analyze-clip",{method:"POST",headers:{"Content-Type":"application/json","X-Editor-Token":token},
      body:JSON.stringify({asset:item.id,start:0,end:item.duration,mode:"scenes",threshold:.3})});
    const list = document.createElement("div");
    list.className = "excavation-actions";
    const bounds = [0,...points,item.duration];
    for (let i=0;i+1<bounds.length;i++) {
      if (bounds[i+1]-bounds[i] < .04) continue;
      const start=bounds[i],end=bounds[i+1];
      const shot=document.createElement("button");
      shot.textContent = stamp(start).slice(0,-4) + "–" + stamp(end).slice(0,-4);
      shot.title = "Add shot to the end of the timeline";
      shot.onclick = () => insertClip(item,null,{start,end});
      list.append(shot);
    }
    card.append(list);
    button.textContent = points.length ? list.childElementCount + " shots" : "One shot";
  } catch (error) {
    excavationStatus.value = error.message;
    button.textContent = "Browse shots";
    button.disabled = false;
  }
}

$("excavationSearch").onsubmit = async event => {
  event.preventDefault();
  await editorSession;
  if (excavationProvider.value === "youtube" && !youtubeKeySaved && !youtubeLink(excavationQuery.value.trim())) {
    openExternal(youtubeSearchUrl());
    excavationStatus.value = "YouTube search opened in your browser. Paste a video link here to import it.";
    return;
  }
  const run = ++activeExcavation;
  excavationStatus.value = "Looking for video…";
  $("excavationResults").replaceChildren();
  try {
    const data = await api("/api/excavator/search",{
      method:"POST",headers:{"Content-Type":"application/json","X-Editor-Token":token},
      body:JSON.stringify({query:excavationQuery.value,provider:excavationProvider.value,follow:$("excavationFollow").checked})
    });
    if (run !== activeExcavation) return;
    $("excavationResults").replaceChildren(...data.items.map(resultCard));
    excavationStatus.value = (data.items.length ? data.items.length + " results" : "No downloadable video found.") +
      (data.notes.length ? "\n" + data.notes.join("\n") : "");
  } catch (error) {
    if (run === activeExcavation) excavationStatus.value = error.message;
  }
};

