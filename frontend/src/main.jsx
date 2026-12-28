// frontend/src/main.jsx
import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";

import App from "./App";
import { AppProvider } from "./context/AppContext"; // keep if you have it
import { I18nProvider, detectInitialLocale, loadLocale } from "./context/I18nContext";
import "./index.css";
import "./styles/css/zr-ui.css";
// Testserver unübersehbar kennzeichnen (staging.pagesinline.com), damit dort nicht
// versehentlich echte Bücher hochgeladen oder ins Live gestreamt werden.
(function markTestServer() {
  try {
    const host = String(window.location.hostname || "").toLowerCase();
    if (!/^staging\./.test(host)) return;
    const bar = document.createElement("div");
    bar.textContent = "⚠ TESTSERVER – nicht für echte Bücher und nicht fürs Live";
    bar.setAttribute("role", "alert");
    bar.style.cssText =
      "position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#d1121b;color:#fff;" +
      "font:800 15px/1.2 system-ui,-apple-system,sans-serif;text-align:center;padding:8px 10px;" +
      "padding-top:calc(8px + env(safe-area-inset-top));pointer-events:none;letter-spacing:.02em";
    const add = () => {
      document.body.appendChild(bar);
      document.body.style.paddingTop = `${bar.offsetHeight}px`;
      document.documentElement.style.setProperty("--zr-test-bar", `${bar.offsetHeight}px`);
    };
    if (document.body) add();
    else document.addEventListener("DOMContentLoaded", add);
    const t = () => {
      if (!document.title.startsWith("[TEST] ")) document.title = `[TEST] ${document.title}`;
    };
    t();
    new MutationObserver(t).observe(document.querySelector("title") || document.head, { childList: true, subtree: true, characterData: true });
  } catch {}
})();

// Load the visitor's language file first, so the page doesn't flash in English.
loadLocale(detectInitialLocale()).finally(() =>
ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <BrowserRouter>
      <AppProvider>
        <I18nProvider>
          <App />
        </I18nProvider>
      </AppProvider>
    </BrowserRouter>
  </React.StrictMode>
  )
);
