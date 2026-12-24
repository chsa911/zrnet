// Live-Menü: Schritte des TikTok-Live-Ablaufs, in Arbeitsreihenfolge.
// Wird vom Menü "🎬 Live" in der oberen Leiste (TopBar) und von der Knopfleiste
// LiveNavRow auf den Live-Arbeitsseiten benutzt. Nur für Admins sichtbar.
// Die Browser-Ansicht /live selbst (läuft im Stream) zeigt kein Menü.
export const LIVE_MENU = [
  {
    group: "Vorbereitung",
    items: [
      { to: "/admin/register", label: "Register fürs Live", icon: "📝", hint: "ohne Breite = „Speichern fürs Live“" },
      { to: "/live/box", label: "Live-Kiste & Reihenfolge", icon: "📦" },
      { to: "/live/import", label: "Recherche importieren", icon: "🔎" },
      { to: "/admin/cover-review", label: "Cover-Werkstatt", icon: "🖼" },
    ],
  },
  {
    group: "Im Live",
    items: [
      { to: "/live/control", label: "Steuerung (Handy)", icon: "🎛" },
      { to: "/live?bare=1", label: "Browser-Ansicht für LIVE Studio", icon: "📺", external: true },
    ],
  },
  {
    group: "Bald",
    items: [
      { label: "Photo Studio", icon: "📷", soon: true },
      { label: "Data Grab", icon: "🗂", soon: true },
    ],
  },
];
