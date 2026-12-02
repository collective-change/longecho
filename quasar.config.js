// Quasar App (Vite) configuration
// https://quasar.dev/quasar-cli-vite/quasar-config-file
import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "@quasar/app-vite";
import { loadEnv } from "vite";

const fsAllow = [process.cwd()];
try {
  const nmPath = path.resolve(process.cwd(), "node_modules");
  if (fs.existsSync(nmPath)) {
    const nmRealPath = fs.realpathSync(nmPath);
    if (!fsAllow.includes(nmRealPath)) {
      fsAllow.push(nmRealPath);
    }
  }
} catch {
  // Ignore realpath resolution errors; fall back to cwd
}

// Firebase credentials and app settings live in .env (see .env_sample).
// They are exposed to the app as import.meta.env.<name>.
const ENV_KEYS = [
  "apiKey",
  "authDomain",
  "databaseURL",
  "projectId",
  "storageBucket",
  "messagingSenderId",
  "appId",
  "promptToReloadNumber",
  "useEmulators",
  "VITE_OPERATOR_NAME",
  "VITE_PADDLE_CLIENT_TOKEN",
  "VITE_PADDLE_ENVIRONMENT"
];

export default defineConfig(ctx => {
  const fileEnv = loadEnv(ctx.dev ? "development" : "production", process.cwd(), "");
  const env = Object.fromEntries(ENV_KEYS.map(k => [k, fileEnv[k] ?? ""]));

  return {
    boot: ["correlation", "firebase", "store", "router-auth", "i18n"],

    css: ["app.scss"],

    extras: ["roboto-font", "material-icons"],

    build: {
      target: {
        browser: ["es2022", "firefox115", "chrome115", "safari14"],
        node: "node22"
      },
      vueRouterMode: "history",
      // The app is written with the Options API (Quasar CLI now disables it by default).
      vueOptionsAPI: true,
      defineEnv: env
    },

    devServer: {
      open: false,
      fs: {
        allow: fsAllow
      }
    },

    framework: {
      config: {},
      directives: ["Ripple", "ClosePopup", "TouchHold"],
      plugins: [
        "Notify",
        "Dialog",
        "Loading",
        "LocalStorage",
        "SessionStorage",
        "Cookies",
        "AppVisibility"
      ]
    },

    animations: ["zoomIn", "zoomOut"],

    pwa: {
      workboxMode: "GenerateSW",
      extendPWAGenerateSWOptions(cfg) {
        cfg.skipWaiting = true;
        cfg.clientsClaim = true;
        cfg.maximumFileSizeToCacheInBytes = 8 * 1024 * 1024;
        // public/service-worker.js only retires the old app's service worker
        cfg.globIgnores = [...(cfg.globIgnores || []), "**/service-worker.js"];
      }
    }
  };
});

