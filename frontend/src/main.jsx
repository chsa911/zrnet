// frontend/src/main.jsx
import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";

import App from "./App";
import { AppProvider } from "./context/AppContext"; // keep if you have it
import { I18nProvider, detectInitialLocale, loadLocale } from "./context/I18nContext";
import "./index.css";
import "./styles/css/zr-ui.css";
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
