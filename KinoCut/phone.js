"use strict";

let remoteTimer = null;
const remotePost = route => api("/api/phone-remote/"+route,{method:"POST",headers:{"X-Editor-Token":token},body:""});

async function pollPhoneRemote() {
  if (!remoteTimer) return;
  try {
    const {commands} = await remotePost("drain");
    if (!remoteTimer || document.querySelector("dialog[open]") || trim || drag) return;
    for (const [action,value] of commands) {
      if (!duration()) break;
      if ($("editorWorkspace").hidden) { pauseGenie(); selectWorkspace("editor"); fit(); }
      if (action === "play") setPlaying(!playing);
      else if (action === "marker") {
        if (markers.length >= 1000) continue;
        rememberEdit();
        markers.push({at:time,name:"Marker "+(markers.length+1),color:"#c084fc"});
        timeline();
      } else {
        setPlaying(false);
        seek(action === "scrub" ? value*duration() : time+(action === "back" ? -1 : 1));
      }
    }
  } catch {
    $("phoneStatus").value = "Phone remote connection interrupted.";
  } finally {
    if (remoteTimer) remoteTimer = setTimeout(pollPhoneRemote,250);
  }
}

$("togglePhoneRemote").onclick = async () => {
  const button = $("togglePhoneRemote");
  button.disabled = true;
  try {
    if (remoteTimer) {
      clearTimeout(remoteTimer);
      remoteTimer = null;
      await remotePost("stop");
      $("phoneRemoteField").hidden = true;
      $("phoneRemoteLink").value = "";
      button.textContent = "Start phone remote";
    } else {
      const {link} = await remotePost("start");
      $("phoneRemoteLink").value = link;
      $("phoneRemoteField").hidden = false;
      button.textContent = "Stop phone remote";
      remoteTimer = setTimeout(pollPhoneRemote,250);
    }
  } catch (error) {
    $("phoneStatus").value = error.message;
  } finally {
    button.disabled = false;
  }
};
$("phoneRemoteLink").onclick = event => event.target.select();

let phoneRequestId = 0;
const phoneRequests = new Map();
let phoneConnected = false;
let phoneBusy = false;
let phoneCanceled = false;
let phoneTrail = [];
let phoneItems = [];
const queuedPhoneIds = new Set();
const pendingPhoneAcks = new Set();
const failedPhoneIds = new Set();
const phoneStatus = $("phoneStatus");
const phoneTransferStatus = $("phoneTransferStatus");

let macPocketRelay = false;
let macQueueTimer = null;
const phoneAvailable = () => Boolean(nativeAudio || macPocketRelay);

async function macRelayRequest(type,fields = {}) {
  const response = await api("/api/pocket-relay",{method:"POST",
    headers:{"X-Editor-Token":token,"Content-Type":"application/json"},
    body:JSON.stringify({type,...fields})});
  return response.result;
}

function requestPhone(type, fields = {}) {
  if (macPocketRelay) return macRelayRequest(type,fields);
  return new Promise((resolve,reject) => {
    const request = ++phoneRequestId;
    phoneRequests.set(request,{resolve,reject});
    nativeAudio.postMessage({type,request,...fields});
  });
}

nativeAudio?.addEventListener("message",event => {
  const message = event.data;
  if (message.type === "phoneIncoming" && phoneConnected && token && !phoneBusy) {
    phoneAction(() => processPhoneQueue(message.items));
  } else if (message.type === "phonePairCode" && phoneRequests.has(message.request)) {
    $("phoneCode").value = message.code;
    $("phoneComparison").hidden = false;
    phoneStatus.value = "Tap Approve on your phone if the codes match.";
  } else if (message.type === "phoneProgress" && phoneRequests.has(message.request)) {
    const bar = $("phoneProgress");
    if (message.total > 0) {
      bar.max = message.total;
      bar.value = message.bytes;
    }
  } else if (message.type === "phoneResult") {
    const pending = phoneRequests.get(message.request);
    if (!pending) return;
    phoneRequests.delete(message.request);
    if (message.error) pending.reject(new Error(message.error));
    else pending.resolve(message.result);
  }
});

function phoneControls() {
  const connected = phoneConnected;
  $("phoneBrowser").hidden = !connected;
  $("phoneDisconnect").hidden = !connected;
  $("phoneDisconnect").disabled = phoneBusy;
  $("phoneFind").hidden = connected;
  $("phoneFind").disabled = !phoneAvailable() || phoneBusy;
  $("phoneManual").hidden = connected;
  $("phoneLink").disabled = !phoneAvailable() || phoneBusy || connected;
  $("phonePair").disabled = !phoneAvailable() || phoneBusy || connected;
  $("phoneUp").disabled = phoneBusy || phoneTrail.length < 2;
  $("phoneImport").disabled = phoneBusy || !$("phoneItems").querySelector(":checked");
  for (const item of $("phoneItems").querySelectorAll("button,input")) item.disabled = phoneBusy;
}

function phoneSize(size) {
  if (size < 0) return "";
  if (size < 1024) return size + " B";
  if (size < 1024**2) return (size/1024).toFixed(1) + " KB";
  if (size < 1024**3) return (size/1024**2).toFixed(1) + " MB";
  return (size/1024**3).toFixed(2) + " GB";
}

function showPhoneFolder(items) {
  phoneItems = items;
  $("phonePath").textContent = phoneTrail.map(item => item.name).join(" / ");
  const list = $("phoneItems");
  list.replaceChildren();
  if (!items.length) {
    const empty = document.createElement("p");
    empty.className = "hint";
    empty.textContent = "This folder is empty. You can also send videos from your phone.";
    list.append(empty);
  }
  for (const entry of items) {
    const row = document.createElement(entry.folder ? "button" : "label");
    row.className = "phone-entry";
    if (entry.folder) {
      row.type = "button";
      row.onclick = () => phoneAction(async () => {
        const files = await requestPhone("phoneList",{id:entry.id});
        phoneTrail.push(entry);
        showPhoneFolder(files);
      });
    } else {
      const check = document.createElement("input");
      check.type = "checkbox";
      check.value = entry.id;
      check.addEventListener("change",phoneControls);
      row.append(check);
    }
    const name = document.createElement("span");
    name.textContent = entry.name;
    row.append(name);
    const size = document.createElement("small");
    size.textContent = entry.folder ? "Folder →" : phoneSize(entry.size);
    row.append(size);
    list.append(row);
  }
  phoneControls();
}

async function phoneAction(work) {
  if (phoneBusy || !phoneAvailable()) return;
  phoneBusy = true;
  phoneControls();
  try { await work(); }
  catch (error) { phoneStatus.value = error.message; }
  finally {
    phoneBusy = false;
    phoneControls();
  }
}

async function acknowledgePhoneImport(id) {
  pendingPhoneAcks.add(id);
  try {
    await requestPhone("phoneAcknowledge",{id});
    pendingPhoneAcks.delete(id);
  } catch {
    // A lost acknowledgement can be retried without importing the file again.
  }
}

async function processPhoneQueue(items) {
  for (const {id} of items) {
    if (pendingPhoneAcks.has(id)) await acknowledgePhoneImport(id);
  }
  const entries = items.filter(item => !item.folder && !queuedPhoneIds.has(item.id) && !failedPhoneIds.has(item.id));
  if (entries.length) await importPhoneEntries(entries,true);
}

async function importPhoneEntries(entries, incoming) {
  let imported = 0;
  const failures = [];
  const bar = $("phoneProgress");
  phoneCanceled = false;
  $("phoneCancel").hidden = false;
  bar.hidden = false;
  try {
    for (const entry of entries) {
      if (phoneCanceled) break;
      phoneStatus.value = "Importing " + entry.name + "…";
      if (incoming) phoneTransferStatus.value = phoneStatus.value;
      bar.removeAttribute("value");
      try {
        const transfer = await requestPhone("phoneImport",{id:entry.id});
        const item = await api("/api/phone/import/" + transfer.id,{
          method:"POST",headers:{"X-Editor-Token":token}
        });
        addMedia(item);
        queuedPhoneIds.add(entry.id);
        await acknowledgePhoneImport(entry.id);
        queuePreview(item);
        if (incoming && $("phoneAppend").checked && item.kind === "video") await insertClip(item);
        imported++;
      } catch (error) {
        if (phoneCanceled) break;
        failures.push(entry.name + " · " + error.message);
        if (incoming) failedPhoneIds.add(entry.id);
      }
    }
  } finally {
    bar.hidden = true;
    $("phoneCancel").hidden = true;
  }
  const summary = imported ? imported + (imported === 1 ? " video added to Media." : " videos added to Media.") : "";
  phoneStatus.value = [summary,phoneCanceled ? "Transfer canceled." : "",...failures].filter(Boolean).join("\n");
  if (incoming) {
    phoneTransferStatus.value = failures.length ? "Phone import failed. See Phone." : phoneStatus.value;
  }
  if (imported) $("importStatus").textContent = summary;
}

$("phoneTab").onclick = () => {
  setPlaying(false);
  pauseGenie();
  selectWorkspace("phone");
  if (!phoneAvailable()) phoneStatus.value = "Open the desktop KinoCut app to connect to your phone.";
};
$("phoneConnect").onsubmit = event => {
  event.preventDefault();
  phoneAction(async () => {
    phoneStatus.value = "Connecting to your phone…";
    const items = await requestPhone("phoneConnect",{link:$("phoneLink").value.trim()});
    $("phoneLink").value = "";
    phonePaired(items);
  });
};
function phonePaired(items) {
  phoneConnected = true;
  failedPhoneIds.clear();
  phoneTrail = [{id:"root",name:"Shared folder"}];
  $("phoneChoices").hidden = true;
  showPhoneFolder(items);
  phoneStatus.value = "Connected. Select videos on your phone or import them here.";
  if (macPocketRelay && macQueueTimer === null) {
    macQueueTimer = setInterval(() => {
      if (!phoneConnected || phoneBusy) return;
      phoneAction(async () => {
        await processPhoneQueue(await requestPhone("phoneQueue"));
      });
    },1600);
  }
}
async function approvePhone(device) {
  $("phoneChoices").hidden = true;
  phoneStatus.value = "Opening a pairing request…";
  try {
    if (macPocketRelay) {
      $("phoneCode").value = await requestPhone("pairCode",{index:device.index});
      $("phoneComparison").hidden = false;
      phoneStatus.value = "Tap Approve on your phone if the codes match.";
    }
    phonePaired(await requestPhone("phoneApprovePair",{index:device.index}));
  }
  finally { $("phoneComparison").hidden = true; }
}
$("phoneFind").onclick = () => phoneAction(async () => {
  const choices = $("phoneChoices");
  choices.hidden = true;
  choices.replaceChildren();
  phoneStatus.value = "Looking for phones…";
  const devices = await requestPhone("phoneDiscover");
  if (!devices.length) {
    phoneStatus.value = "No phones found. Start sharing in KinoPortal, then try again.";
  } else if (devices.length === 1) {
    await approvePhone(devices[0]);
  } else {
    phoneStatus.value = "Choose your phone.";
    for (const device of devices) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = device.name;
      button.onclick = () => phoneAction(() => approvePhone(device));
      choices.append(button);
    }
    choices.hidden = false;
  }
});
function cancelPhoneOperation() {
  if (macPocketRelay) macRelayRequest("phoneCancel").catch(()=>{});
  else nativeAudio?.postMessage({type:"phoneCancel"});
}
$("phonePairCancel").onclick = cancelPhoneOperation;
$("phoneDisconnect").onclick = () => phoneAction(async () => {
  await requestPhone("phoneDisconnect");
  phoneConnected = false;
  if (macQueueTimer !== null) {
    clearInterval(macQueueTimer);
    macQueueTimer = null;
  }
  phoneTransferStatus.value = "";
  phoneStatus.value = "Disconnected.";
});
$("phoneUp").onclick = () => phoneAction(async () => {
  const destination = phoneTrail.at(-2);
  if (!destination) return;
  const items = await requestPhone("phoneList",{id:destination.id});
  phoneTrail.pop();
  showPhoneFolder(items);
});
$("phoneImport").onclick = () => {
  const checked = new Set([...$("phoneItems").querySelectorAll(":checked")].map(input => input.value));
  phoneAction(() => importPhoneEntries(phoneItems.filter(entry => checked.has(entry.id)),false));
};
$("phoneCancel").onclick = () => {
  phoneCanceled = true;
  cancelPhoneOperation();
};
async function enableMacPocketRelay() {
  try {
    const session = await api("/api/session");
    macPocketRelay = session.macPocketRelay === true;
    phoneControls();
  } catch {}
}
if (!nativeAudio) enableMacPocketRelay();
phoneControls();

