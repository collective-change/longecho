import { register } from "register-service-worker";

// The ready(), registered(), cached(), updatefound() and updated()
// events passes a ServiceWorkerRegistration instance in their arguments.
// ServiceWorkerRegistration: https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerRegistration

// ---- Silent, guarded auto-reload on a new service worker ------------------
// A new SW activates immediately and claims this page (skipWaiting +
// clientsClaim), which fires `controllerchange`. We then reload ONCE so the tab
// stops running the old bundle - but never on the first install, and never
// while the user could lose work.
const SAFE_RETRY_MS = 5000;
// Elements the user has typed into (the app has no shared "dirty" signal, so
// we track real user input events ourselves).
const touchedInputs = new WeakSet();
document.addEventListener(
  "input",
  (e) => {
    if (e.isTrusted && e.target) touchedInputs.add(e.target);
  },
  true
);

function isSafeToReload() {
  // Any open Quasar dialog (or menu-less modal) blocks the reload.
  if (document.querySelector(".q-dialog, .q-dialog__inner")) return false;
  // Any connected, user-edited field that still holds text blocks it.
  const fields = document.querySelectorAll(
    "input, textarea, [contenteditable='true']"
  );
  for (const el of fields) {
    if (!touchedInputs.has(el)) continue;
    const value = "value" in el ? el.value : el.textContent;
    if (value && String(value).trim() !== "") return false;
  }
  return true;
}

if ("serviceWorker" in navigator) {
  // Only a *change* of controller is an update; null -> controller is the
  // first install and must not reload.
  let hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  const reloadWhenSafe = () => {
    if (reloading) return;
    if (isSafeToReload()) {
      reloading = true;
      window.location.reload();
    } else {
      setTimeout(reloadWhenSafe, SAFE_RETRY_MS); // next safe moment
    }
  };
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController) {
      hadController = true; // first install: just remember it
      return;
    }
    reloadWhenSafe();
  });
}

register(import.meta.env.QUASAR_SERVICE_WORKER_FILE, {
  // The registrationOptions object will be passed as the second argument
  // to ServiceWorkerContainer.register()
  // https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerContainer/register#Parameter

  // registrationOptions: { scope: './' },

  ready() {
    console.log("App is being served from cache by a service worker.");
  },

  registered(/* registration */) {
    console.log("Service worker has been registered.");
  },

  cached(/* registration */) {
    console.log("Content has been cached for offline use.");
  },

  updatefound(/* registration */) {
    console.log("New content is downloading.");
  },

  updated(/* registration */) {
    // No toast: the new SW takes control by itself (skipWaiting + clientsClaim)
    // and the controllerchange handler below reloads the page.
    console.log("New content is available; reloading when safe.");
  },

  offline() {
    console.log(
      "No internet connection found. App is running in offline mode."
    );
  },

  error(err) {
    console.error("Error during service worker registration:", err);
  }
});
