import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";

// English is the fallback for missing keys, so it is always included.
// The other languages are downloaded only when they are used.
import en from "../i18n/en.json";

const SUPPORTED = ["en", "de", "fr", "es", "pt-BR"];

const LOADERS = {
  de: () => import("../i18n/de.json"),
  fr: () => import("../i18n/fr.json"),
  es: () => import("../i18n/es.json"),
  "pt-BR": () => import("../i18n/pt-BR.json"),
};

const TRANSLATIONS = { en };

/** Download a language file (once). Resolves when it can be used. */
export async function loadLocale(locale) {
  if (TRANSLATIONS[locale] || !LOADERS[locale]) return;
  try {
    const mod = await LOADERS[locale]();
    TRANSLATIONS[locale] = mod.default || mod;
  } catch {
    // offline or failed: English fallback keeps working
  }
}

function interpolate(template, vars) {
  return String(template ?? "").replace(/\{(\w+)\}/g, (_, k) => String(vars?.[k] ?? ""));
}

export function detectInitialLocale() {
  let saved = null;
  try {
    saved = localStorage.getItem("zr_locale");
  } catch {
    /* storage blocked */
  }
  if (saved && SUPPORTED.includes(saved)) return saved;

  const nav = (navigator.language || "").trim(); // e.g. "de-DE"
  if (SUPPORTED.includes(nav)) return nav;

  const base = nav.split("-")[0]; // "de"
  if (SUPPORTED.includes(base)) return base;

  return "en";
}

const I18nContext = createContext(null);

export function I18nProvider({ children }) {
  const [locale, setLocaleState] = useState(detectInitialLocale);
  const [, setLoadedTick] = useState(0);

  useEffect(() => {
    try {
      localStorage.setItem("zr_locale", locale);
    } catch {
      /* storage blocked */
    }
    document.documentElement.lang = locale;
    // normally already loaded by main.jsx / setLocale; this is the safety net
    if (!TRANSLATIONS[locale]) loadLocale(locale).then(() => setLoadedTick((n) => n + 1));
  }, [locale]);

  // switch only once the new language file is there (no flash of English)
  const setLocale = useCallback((next) => {
    if (!SUPPORTED.includes(next)) return;
    loadLocale(next).then(() => setLocaleState(next));
  }, []);

  const dict = TRANSLATIONS[locale];
  const t = useMemo(() => {
    const d = dict || TRANSLATIONS.en || {};
    const fallback = TRANSLATIONS.en || {};
    return (key, vars) => {
      const raw = d[key] ?? fallback[key] ?? key;
      return interpolate(raw, vars);
    };
  }, [dict]);

  const value = useMemo(
    () => ({
      locale,
      setLocale,
      t,
      supported: SUPPORTED,
    }),
    [locale, setLocale, t]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error("useI18n must be used inside <I18nProvider>");
  return ctx;
}
