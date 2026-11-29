/* KinoPose — native Windows bridge (app/native-bridge.js).
 *
 * Loaded only by the native Windows build (Build.ps1 injects the <script>
 * tag at stage time). In a browser there is no chrome.webview, so this
 * file sets window.KinoNative = { isNative: false } and does nothing else
 * — the web version of the app is untouched.
 *
 * What it does in the native app:
 *  - Talks to the C# host (KinoPoseWindow.cs) over WebView2
 *    chrome.webview.postMessage: native file dialogs, Runtime scanning,
 *    reading Runtime files, Reveal in Explorer.
 *  - Wires disk Runtime items into the app's OWN library: a .json pose in
 *    Runtime/Poses/ is added with libAdd('pose', ...) so it appears in the
 *    app's Library pane next to the built-in poses; same for Face
 *    expressions (applyExpression) and Hand poses (applyHandPack).
 *  - Adds a "Native Library" panel (bottom-right button) listing every
 *    file under <Documents>\KinoPose\Runtime\, grouped by folder. Click a
 *    JSON item to apply it through the app's own appliers (poses,
 *    expressions, hand poses, outfits, disk figures, hair, props, lights,
 *    cameras, materials), a scene file to load it through the app's own
 *    Load Scene File path, a .pz3/.cr2/.pp2 file to run the Poser subset
 *    importer, anything else to reveal it in Explorer. Drop a file in a
 *    Runtime folder, hit Refresh, it shows up.
 *  - Adds a "Check for updates" button in the panel (host replies
 *    "not configured" until an update URL is set in KinoPoseWindow.cs).
 *    There is no baked-in item count: the library grows with the disk.
 *
 * Disk item formats (all plain JSON, see Runtime/README.md):
 *  Poses/  { "app":"KinoPose", "kind":"pose", "name":"...", "pose":{...} }
 *          (pose = the same object as an entry of the app's POSES map:
 *           { bones:{ "upperArm.L":[x,y,z], ... }, rootY, rootRot })
 *  Face/   { "app":"KinoPose", "kind":"expression", "name":"...",
 *            "expression":{ "smile":70, "blink":0, "brows":10,
 *                           "mouth":0, "head":[0,0,3] } }
 *  Hands/  { "app":"KinoPose", "kind":"hand", "name":"...",
 *            "hand":{ "hand":[-55,0,15], "fore":-8, "fingers":[...] } }
 *  Clothing/ { "app":"KinoPose", "kind":"outfit", "name":"...",
 *            "outfit":{ "cHair":"#2b2b30", "cSkin":"#f0c09a", "cTop":"#2e4057",
 *                       "cVest":"#1f2c3d", "cSkirt":"#8fa3bd" } }
 *  Figures/ { "app":"KinoPose", "kind":"figure", "name":"Scout",
 *            "base":"girl", "scale":0.92, "outfit":{...}, "hairStyle":"ponytail" }
 *  Hair/   { "app":"KinoPose", "kind":"hair", "name":"...",
 *            "style":"ponytail", "length":130, "thick":110, "shine":60,
 *            "color":"#6e3f1f" }
 *  Props/  { "app":"KinoPose", "kind":"prop", "name":"Pedestal",
 *            "position":[0.9,0,-0.6], "parts":[{ "shape":"box", ... }] }
 *  Lights/ { "app":"KinoPose", "kind":"light", "name":"Candle",
 *            "lightType":"point", "color":"#ffc98a", "intensity":0.9,
 *            "position":[0.4,0.9,0.6] }
 *          or { "kind":"lightPreset", "name":"Moonlight",
 *            "key":0.35, "fill":0.12, "rim":0.8, "hemi":0.25, "exp":1.0,
 *            "bg":"#141a26" }
 *  Cameras/ { "app":"KinoPose", "kind":"camera", "name":"Low angle",
 *            "theta":0.5, "phi":1.65, "dist":3.2, "ty":0.7, "focal":42 }
 *  Materials/ { "app":"KinoPose", "kind":"material", "name":"Chrome vest",
 *            "mat":"vest", "color":"#c9a227", "rough":30, "metal":90 }
 *  Scenes/ a kinopose-scene.json as saved by the app's Save Scene button
 *          ({ "app":"KinoPose", "kind":"scene", ... }).
 *  A .pz3 / .cr2 / .pp2 file anywhere in Runtime is imported through
 *  the app's own Poser subset importer (importPoserText) when clicked.
 */
(function () {
  'use strict';
  var NATIVE = { isNative: false };
  window.KinoNative = NATIVE;
  if (!window.chrome || !window.chrome.webview || !window.chrome.webview.postMessage) return;

  var pending = {}, nextId = 1;
  NATIVE.isNative = true;
  NATIVE.dataRoot = null;
  NATIVE.appRoot = null;
  NATIVE.runtimeRoot = null;

  function post(type, payload) {
    return new Promise(function (resolve, reject) {
      var id = 'm' + (nextId++);
      pending[id] = { resolve: resolve, reject: reject };
      var msg = { type: type, id: id };
      if (payload) for (var k in payload) msg[k] = payload[k];
      try { window.chrome.webview.postMessage(JSON.stringify(msg)); }
      catch (e) { delete pending[id]; reject(e); return; }
      setTimeout(function () {
        if (pending[id]) { delete pending[id]; reject(new Error('Native request timed out: ' + type)); }
      }, 30000);
    });
  }

  window.chrome.webview.addEventListener('message', function (e) {
    var m;
    try { m = JSON.parse(e.data); } catch (err) { return; }
    if (m && m.id && pending[m.id]) {
      var p = pending[m.id]; delete pending[m.id];
      if (m.ok === false) p.reject(new Error(m.error || 'Native error'));
      else p.resolve(m);
    }
  });

  NATIVE.post = post;
  NATIVE.openFile = function (opts) { return post('openFile', opts || {}); };
  NATIVE.saveFile = function (opts) { return post('saveFile', opts || {}); };
  NATIVE.scanLibrary = function () { return post('scanLibrary', {}); };
  NATIVE.readLibraryFile = function (relativePath) {
    return post('readLibraryFile', { relativePath: relativePath });
  };
  NATIVE.reveal = function (path) { return post('revealInExplorer', { path: path }); };
  NATIVE.externalLink = function (url) { return post('externalLink', { url: url }); };
  NATIVE.checkForUpdates = function () { return post('checkForUpdates', {}); };

  function baseName(path) {
    var p = path.split('/').pop();
    return p.replace(/\.[^.]+$/, '');
  }
  function extOf(path) { var m = /\.([^.]+)$/.exec(path); return m ? m[1].toLowerCase() : ''; }

  var wiredPaths = {};
  var lastScan = [];

  function looksLikePose(o) { return o && (o.kind === 'pose' || (o.bones && typeof o.bones === 'object')); }
  function looksLikeExpression(o) {
    return o && (o.kind === 'expression' ||
      (typeof o.smile === 'number' || typeof o.brows === 'number') && o.bones === undefined);
  }
  function looksLikeHand(o) {
    return o && (o.kind === 'hand' || (o.hand && Array.isArray(o.hand)));
  }
  function looksLikeOutfit(o) {
    return o && (o.kind === 'outfit' ||
      (typeof o.cTop === 'string' || typeof o.cVest === 'string' || typeof o.cSkirt === 'string'));
  }
  function looksLikeFigure(o) {
    return o && o.kind === 'figure' && typeof o.base === 'string';
  }
  function looksLikeHair(o) {
    return o && o.kind === 'hair' && typeof o.style === 'string';
  }
  function looksLikeProp(o) {
    return o && o.kind === 'prop' && Array.isArray(o.parts);
  }
  function looksLikeLight(o) {
    return o && o.kind === 'light' && typeof o.lightType === 'string';
  }
  function looksLikeLightPreset(o) {
    return o && o.kind === 'lightPreset';
  }
  function looksLikeCamera(o) {
    return o && o.kind === 'camera' && typeof o.theta === 'number';
  }
  function looksLikeMaterial(o) {
    return o && o.kind === 'material' && typeof o.mat === 'string';
  }

  /* Apply one parsed disk JSON through the app's own appliers. Returns a
     status string, or null when no applier matches (scenes are handled
     by the caller through the app's own scene loader). */
  function applyJsonObject(obj, name) {
    var label = (obj && obj.name) || baseName(name);
    if (looksLikePose(obj) && typeof window.applyPose === 'function') {
      window.applyPose(obj.pose || obj, true);
      return 'Applied pose: ' + label;
    }
    if (looksLikeExpression(obj) && typeof window.applyExpression === 'function') {
      window.applyExpression(obj.expression || obj);
      return 'Applied expression: ' + label;
    }
    if (looksLikeHand(obj) && typeof window.applyHandPack === 'function') {
      window.applyHandPack(obj.hand || obj);
      return 'Applied hand pose: ' + label;
    }
    if (looksLikeOutfit(obj) && typeof window.applyOutfitColors === 'function') {
      window.applyOutfitColors(obj.outfit || obj);
      return 'Applied outfit: ' + label;
    }
    if (looksLikeFigure(obj) && typeof window.applyDiskFigure === 'function') {
      return window.applyDiskFigure(obj);
    }
    if (looksLikeHair(obj) && typeof window.applyDiskHair === 'function') {
      return window.applyDiskHair(obj);
    }
    if (looksLikeProp(obj) && typeof window.applyDiskProp === 'function') {
      return window.applyDiskProp(obj);
    }
    if (looksLikeLight(obj) && typeof window.applyDiskLight === 'function') {
      return window.applyDiskLight(obj);
    }
    if (looksLikeLightPreset(obj) && typeof window.applyDiskLightPreset === 'function') {
      return window.applyDiskLightPreset(obj);
    }
    if (looksLikeCamera(obj) && typeof window.applyDiskCamera === 'function') {
      return window.applyDiskCamera(obj);
    }
    if (looksLikeMaterial(obj) && typeof window.applyDiskMaterial === 'function') {
      return window.applyDiskMaterial(obj);
    }
    return null;
  }

  function wireItem(item, text) {
    var obj;
    try { obj = JSON.parse(text); } catch (e) { return 'not JSON'; }
    var label = obj.name || baseName(item.relativePath);
    var cat = item.relativePath.split('/')[0];
    try {
      if ((cat === 'Poses' || cat === 'Scenes') && looksLikePose(obj) &&
          typeof window.applyPose === 'function') {
        var pose = obj.pose || obj;
        window.libAdd('pose', '\u{1F4BE} ' + label, function () { window.applyPose(pose, true); });
        return 'pose -> Library';
      }
      if (cat === 'Face' && looksLikeExpression(obj) &&
          typeof window.applyExpression === 'function') {
        var expr = obj.expression || obj;
        window.libAdd('face', '\u{1F4BE} ' + label, function () { window.applyExpression(expr); });
        return 'expression -> Library';
      }
      if (cat === 'Hands' && looksLikeHand(obj) &&
          typeof window.applyHandPack === 'function') {
        var hand = obj.hand || obj;
        window.libAdd('hand', '💾 ' + label, function () { window.applyHandPack(hand); });
        return 'hand pose -> Library';
      }
      if (cat === 'Clothing' && looksLikeOutfit(obj) &&
          typeof window.applyOutfitColors === 'function') {
        var outfit = obj.outfit || obj;
        window.libAdd('clothing', '💾 ' + label, function () { window.applyOutfitColors(outfit); });
        return 'outfit -> Library';
      }
      if (looksLikeFigure(obj) && typeof window.applyDiskFigure === 'function') {
        window.libAdd('figure', '💾 ' + label + ' (disk)', function () { window.applyDiskFigure(obj); });
        return 'figure -> Library';
      }
      if (looksLikeHair(obj) && typeof window.applyDiskHair === 'function') {
        window.libAdd('hair', '💾 ' + label, function () { window.applyDiskHair(obj); });
        return 'hair -> Library';
      }
      if (looksLikeProp(obj) && typeof window.applyDiskProp === 'function') {
        window.libAdd('prop', '💾 ' + label, function () { window.applyDiskProp(obj); });
        return 'prop -> Library';
      }
      if (looksLikeLight(obj) && typeof window.applyDiskLight === 'function') {
        window.libAdd('light', '💾 ' + label, function () { window.applyDiskLight(obj); });
        return 'light -> Library';
      }
      if (looksLikeLightPreset(obj) && typeof window.applyDiskLightPreset === 'function') {
        window.libAdd('light', '💾 ' + label + ' (preset)', function () { window.applyDiskLightPreset(obj); });
        return 'light preset -> Library';
      }
      if (looksLikeCamera(obj) && typeof window.applyDiskCamera === 'function') {
        window.libAdd('camera', '💾 ' + label, function () { window.applyDiskCamera(obj); });
        return 'camera -> Library';
      }
      if (looksLikeMaterial(obj) && typeof window.applyDiskMaterial === 'function') {
        window.libAdd('material', '💾 ' + label, function () { window.applyDiskMaterial(obj); });
        return 'material -> Library';
      }
    } catch (e) { return 'error: ' + e.message; }
    return 'listed in Native Library panel only';
  }

  function loadSceneViaInput(text, name) {
    // Reuse the app's own Load Scene File path: feed the file to its
    // hidden #impScene input so the app's own loader validates it.
    try {
      var input = document.getElementById('impScene');
      if (input && window.DataTransfer && window.File) {
        var dt = new DataTransfer();
        dt.items.add(new File([text], name, { type: 'application/json' }));
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
    } catch (e) { /* fall through to the event below */ }
    var parsed = null;
    try { parsed = JSON.parse(text); } catch (e) { return false; }
    window.dispatchEvent(new CustomEvent('kinonative:open-scene',
      { detail: { name: name, scene: parsed } }));
    return true;
  }

  function applyItem(item) {
    var name = item.name, cat = item.relativePath.split('/')[0];
    var ext = extOf(name);
    if (ext === 'pz3' || ext === 'cr2' || ext === 'pp2') {
      NATIVE.readLibraryFile(item.relativePath).then(function (r) {
        if (typeof window.importPoserText === 'function') {
          setStatus(window.importPoserText(r.content, name));
        } else {
          setStatus('Poser import is not available in this build');
        }
      }).catch(function (e) { setStatus('Could not read ' + name + ': ' + e.message); });
      return;
    }
    if (ext !== 'json') {
      NATIVE.reveal(NATIVE.runtimeRoot + '\\' + item.relativePath.replace(/\//g, '\\'));
      return;
    }
    NATIVE.readLibraryFile(item.relativePath).then(function (r) {
      var obj = null;
      try { obj = JSON.parse(r.content); } catch (e) { setStatus('Could not parse ' + name); return; }
      if (cat === 'Scenes' || (obj && obj.kind === 'scene')) {
        loadSceneViaInput(r.content, name);
        setStatus('Loaded scene: ' + (obj.name || baseName(name)));
        return;
      }
      var status = applyJsonObject(obj, name);
      if (status) { setStatus(status); return; }
      setStatus(name + ': JSON loaded, no matching applier — see Runtime/README.md');
      window.dispatchEvent(new CustomEvent('kinonative:open-file',
        { detail: { name: name, path: item.relativePath, data: obj } }));
    }).catch(function (e) { setStatus('Could not read ' + name + ': ' + e.message); });
  }

  /* ---- Native Library panel ---- */
  var panel = null, listEl = null, statusEl = null, countEl = null;
  function setStatus(t) { if (statusEl) statusEl.textContent = t; }

  function buildPanel() {
    var btn = document.createElement('button');
    btn.textContent = 'Native Library';
    btn.title = 'Files on disk in <Documents>\\KinoPose\\Runtime\\';
    btn.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:9999;' +
      'background:#2a2438;color:#e8e2f2;border:1px solid #6a5a8a;border-radius:6px;' +
      'padding:8px 12px;font:13px Segoe UI,sans-serif;cursor:pointer;';
    btn.addEventListener('click', function () {
      if (!panel) buildPanelBody();
      panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
      if (panel.style.display === 'block') refreshLibrary();
    });
    document.body.appendChild(btn);
  }

  function buildPanelBody() {
    panel = document.createElement('div');
    panel.style.cssText = 'position:fixed;right:12px;bottom:52px;z-index:9999;width:340px;' +
      'max-height:70vh;overflow:auto;background:#1b1820;color:#e8e2f2;' +
      'border:1px solid #6a5a8a;border-radius:8px;padding:12px;' +
      'font:13px Segoe UI,sans-serif;display:none;box-shadow:0 8px 30px rgba(0,0,0,.5);';
    panel.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;">' +
      '<b>Native Library</b><span id="knCount"></span></div>' +
      '<div id="knRoot" style="color:#9a8fb8;font-size:11px;margin:4px 0 8px;word-break:break-all;"></div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">' +
      '<button id="knRefresh">Refresh</button>' +
      '<button id="knOpen">Open file\u2026</button>' +
      '<button id="knReveal">Open Runtime folder</button>' +
      '<button id="knUpdate">Check for updates</button></div>' +
      '<div id="knList"></div>' +
      '<div id="knStatus" style="color:#9a8fb8;font-size:11px;margin-top:8px;"></div>' +
      '<div style="color:#9a8fb8;font-size:11px;margin-top:4px;">Drop files into Runtime ' +
      'folders, then Refresh. Poses, expressions, hand poses, outfits, ' +
      'figures, hair, props, lights, cameras and materials also appear ' +
      'in the app\u2019s own Library pane. Click a .pz3 / .cr2 / .pp2 file ' +
      'to import it (subset — see Runtime/README.md).</div>';
    document.body.appendChild(panel);
    listEl = panel.querySelector('#knList');
    statusEl = panel.querySelector('#knStatus');
    countEl = panel.querySelector('#knCount');
    panel.querySelector('#knRoot').textContent = NATIVE.runtimeRoot || '';
    panel.querySelector('#knRefresh').addEventListener('click', refreshLibrary);
    panel.querySelector('#knReveal').addEventListener('click', function () {
      NATIVE.reveal(NATIVE.runtimeRoot);
    });
    panel.querySelector('#knUpdate').addEventListener('click', function () {
      setStatus('Checking for updates\u2026');
      NATIVE.checkForUpdates().then(function (r) {
        if (r.configured === false) {
          setStatus('Update check is not configured for this build (v' + (r.version || '?') + '). See installer/README.md.');
        } else if (r.updateAvailable) {
          setStatus('Update available: v' + r.latestVersion + ' (you have v' + r.version + '). Download the new installer to update.');
        } else {
          setStatus('You are up to date (v' + (r.version || '?') + ').');
        }
      }).catch(function (e) { setStatus('Update check failed: ' + e.message); });
    });
    panel.querySelector('#knOpen').addEventListener('click', function () {
      NATIVE.openFile({
        title: 'Open KinoPose file',
        filter: 'KinoPose files (*.json)|*.json|Poser files (*.pz3;*.cr2;*.pp2)|*.pz3;*.cr2;*.pp2|All files (*.*)|*.*'
      }).then(function (r) {
        if (!r.ok || r.cancelled) return;
        var ext = extOf(r.name);
        if (ext === 'pz3' || ext === 'cr2' || ext === 'pp2') {
          if (typeof window.importPoserText === 'function') setStatus(window.importPoserText(r.content, r.name));
          else setStatus('Poser import is not available in this build');
          return;
        }
        if (ext !== 'json') { setStatus(r.name + ': opened as text only'); return; }
        var obj = null;
        try { obj = JSON.parse(r.content); } catch (e) { setStatus('Could not parse ' + r.name); return; }
        if (obj && obj.kind === 'scene') { loadSceneViaInput(r.content, r.name); setStatus('Loaded scene: ' + r.name); }
        else {
          var status = applyJsonObject(obj, r.name);
          setStatus(status || (r.name + ': JSON loaded, no matching applier'));
        }
      }).catch(function (e) { setStatus('Open failed: ' + e.message); });
    });
  }

  function renderList(items) {
    listEl.innerHTML = '';
    var groups = {};
    items.forEach(function (it) {
      var cat = it.relativePath.split('/')[0] || 'Runtime';
      (groups[cat] = groups[cat] || []).push(it);
    });
    Object.keys(groups).sort().forEach(function (cat) {
      var h = document.createElement('div');
      h.textContent = cat + ' (' + groups[cat].length + ')';
      h.style.cssText = 'font-weight:600;margin:8px 0 2px;color:#c6b8e8;';
      listEl.appendChild(h);
      groups[cat].forEach(function (it) {
        var b = document.createElement('button');
        b.textContent = it.name;
        b.title = it.relativePath;
        b.style.cssText = 'display:block;width:100%;text-align:left;background:none;' +
          'border:none;color:#e8e2f2;padding:3px 4px;cursor:pointer;font:inherit;';
        b.addEventListener('click', function () { applyItem(it); });
        listEl.appendChild(b);
      });
    });
    if (!items.length) {
      listEl.textContent = 'Runtime is empty — drop files in and Refresh.';
    }
  }

  function refreshLibrary() {
    setStatus('Scanning Runtime\u2026');
    return NATIVE.scanLibrary().then(function (r) {
      lastScan = r.items || [];
      /* The panel body (countEl/listEl) only exists after the user
         opens the Native Library panel once; the wiring below must
         still run at startup, so the panel-only updates are guarded. */
      if (countEl) countEl.textContent = lastScan.length + ' files';
      if (listEl) renderList(lastScan);
      // Wire new disk JSONs into the app's own Library pane.
      var jobs = lastScan.filter(function (it) {
        return extOf(it.name) === 'json' && !wiredPaths[it.relativePath];
      }).map(function (it) {
        return NATIVE.readLibraryFile(it.relativePath).then(function (rr) {
          var note = wireItem(it, rr.content);
          wiredPaths[it.relativePath] = true;
          return note;
        }).catch(function () { return 'unreadable'; });
      });
      return Promise.all(jobs).then(function () {
        if (typeof window.renderLibrary === 'function') window.renderLibrary();
        setStatus('Runtime scanned: ' + lastScan.length + ' files.');
      });
    }).catch(function (e) { setStatus('Scan failed: ' + e.message); });
  }
  NATIVE.refreshLibrary = refreshLibrary;

  function init() {
    post('nativeInfo', {}).then(function (info) {
      NATIVE.dataRoot = info.dataRoot;
      NATIVE.appRoot = info.appRoot;
      NATIVE.runtimeRoot = info.runtimeRoot;
      buildPanel();
      return refreshLibrary();
    }).catch(function (e) {
      if (window.console) console.warn('[KinoNative] native host unavailable:', e.message);
    });
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
