"use strict";

const nativeAudio = window.chrome?.webview;
const audioNode = document.createElement("audio");
const audioSelector = document.getElementById("audioOutput");
const auditionCache = new Map();
let playingAudition = null;
let auditionSerial = 0;
let audioDevices = [];
let pendingOutput = null;

function askWindowsOutputs() {
  if (pendingOutput) return pendingOutput.promise;
  const request = {};
  request.promise = new Promise(resolve => { request.finish = resolve; });
  pendingOutput = request;
  nativeAudio.postMessage({type:"audioDevices"});
  setTimeout(() => {
    if (pendingOutput === request) {
      pendingOutput = null;
      request.finish();
    }
  },1200);
  return request.promise;
}

function setOutputDevices(devices) {
  const current = audioSelector.value;
  audioDevices = devices;
  audioSelector.replaceChildren(...devices.map(device => new Option(device.name,device.id)));
  if (devices.some(device => device.id === current)) audioSelector.value = current;
  if (pendingOutput) {
    const request = pendingOutput;
    pendingOutput = null;
    request.finish();
  }
}
function refreshAudioOutputs() {
  if (nativeAudio) askWindowsOutputs();
  else if (navigator.mediaDevices && audioNode.setSinkId) {
    navigator.mediaDevices.enumerateDevices().then(devices => setOutputDevices([
      {name:"System default",id:""},
      ...devices.filter(device => device.kind === "audiooutput" && device.deviceId && device.deviceId !== "default")
        .map((device,index) => ({name:device.label || "Output " + (index+1),id:device.deviceId}))
    ])).catch(() => {});
  }
}
audioSelector.addEventListener("focus",refreshAudioOutputs);
audioSelector.addEventListener("change",() => {
  if (nativeAudio) {
    if (playingAudition) finishAudition("Output changed. Press play to continue.");
    nativeAudio.postMessage({type:"audioOutput",id:audioSelector.value});
  }
  else if (audioNode.setSinkId) audioNode.setSinkId(audioSelector.value).catch(() => { audioSelector.value = ""; });
});
window.addEventListener("DOMContentLoaded",refreshAudioOutputs);

async function prepareAudition(clips,loop = false,checkOutput = false,audio = [],mix = undefined,automation = undefined) {
  if (nativeAudio && (checkOutput || !audioDevices.length)) await askWindowsOutputs();
  const {rate,channels,codec} = audioDevices.find(device => device.id === audioSelector.value) || {};
  const device = rate ? {rate,channels,codec} : undefined;
  const segments = clips.map(({asset,start,end,speed,volume,fadeIn,fadeOut}) =>
    ({asset,start,end,speed,volume,fadeIn,fadeOut,crop:[0,0,0,0]}));
  const audioClips = audio.map(({asset,start,end,at}) => ({asset,start,end,at}));
  const key = JSON.stringify({clips:segments,loop,device,audioClips,mix,automation});
  let pending = auditionCache.get(key);
  if (!pending) {
    pending = (async () => {
      const {id} = await api("/api/audio-preview",{
        method:"POST",headers:{"Content-Type":"application/json","X-Editor-Token":token},body:key
      });
      while (true) {
        const job = await api("/api/jobs/"+id);
        if (job.state === "done") return id;
        if (job.state === "error") throw new Error(job.error);
        await delay(120);
      }
    })().catch(error => { auditionCache.delete(key); throw error; });
    auditionCache.set(key,pending);
  }
  return pending;
}

function stopAudition(owner) {
  if (playingAudition?.owner !== owner) return;
  if (nativeAudio) nativeAudio.postMessage({type:"auditionStop",key:playingAudition.key});
  else audioNode.pause();
  playingAudition = null;
}

function finishAudition(error) {
  const stream = playingAudition;
  if (!stream) return;
  stopAudition(stream.owner);
  stream.done(error);
}

async function startAudition(owner,clips,time,tick,done,loop = false,audio = [],mix = undefined,automation = undefined) {
  if (playingAudition) stopAudition(playingAudition.owner);
  const stream = {owner,tick,done,key:++auditionSerial};
  playingAudition = stream;
  try {
    const id = await prepareAudition(clips,loop,true,audio,mix,automation);
    if (playingAudition !== stream) return;
    if (nativeAudio) {
      nativeAudio.postMessage({type:"audioOutput",id:audioSelector.value});
      nativeAudio.postMessage({type:"auditionPlay",id,time,key:stream.key,loop});
    }
    else {
      audioNode.loop = loop;
      audioNode.src = "/audio/"+id;
      audioNode.currentTime = time;
      await audioNode.play();
      if (playingAudition === stream) requestAnimationFrame(() => auditionFrame(stream));
    }
  } catch (error) {
    if (playingAudition === stream) finishAudition(error.message);
  }
}

nativeAudio?.addEventListener("message",event => {
  const message = event.data;
  if (message.type === "audioDevices") setOutputDevices(message.devices);
  else if (message.key === playingAudition?.key) {
    if (message.type === "auditionTime") playingAudition.tick(message.time);
    else if (message.type === "auditionEnd") finishAudition();
    else if (message.type === "auditionError") finishAudition(message.message);
  }
});
audioNode.addEventListener("ended",() => { if (!nativeAudio) finishAudition(); });
function auditionFrame(stream) {
  if (playingAudition !== stream) return;
  if (!audioNode.paused) stream.tick(audioNode.currentTime);
  requestAnimationFrame(() => auditionFrame(stream));
}

