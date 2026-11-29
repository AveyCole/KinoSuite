// KinoSheet native bridge (packaging-injected, staged copy only;
// the source index.html in the repo is untouched).
// Prefills the Co-editing dialog's LAN relay field with the URL the
// .exe host injected as window.KinoSheetLan, so the user only has to
// pick a session code. Same-machine tabs need no relay at all.
(function () {
  function lanUrl() {
    try { return (window.KinoSheetLan && window.KinoSheetLan.wsUrl) || ""; }
    catch (e) { return ""; }
  }
  // If the app's Collab object is reachable, seed it directly so the
  // dialog input is prefilled by the app itself.
  try {
    if (typeof Collab !== "undefined" && Collab && !Collab.wsUrl && lanUrl())
      Collab.wsUrl = lanUrl();
  } catch (e) {}
  // Fallback: watch for the dialog and fill its relay input.
  function fill() {
    var url = lanUrl();
    if (!url) return;
    var input = document.querySelector("#cb-ws");
    if (input && !input.value) {
      input.value = url;
      try { input.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) {}
    }
  }
  if (document.body && window.MutationObserver)
    new MutationObserver(fill).observe(document.body, { childList: true, subtree: true });
  document.addEventListener("DOMContentLoaded", fill);
})();
