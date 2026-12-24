import React, { Suspense, lazy, useEffect, useState } from "react";
import { Routes, Route, Navigate, useLocation } from "react-router-dom";
import Layout from "./components/Layout";
import "./styles/css/zr-admin.css";
import Home from "./pages/Home";
import { findComingSoon } from "./utils/comingSoon";
import { API_BASE } from "./api/config";
import { mayHaveUploadQueue } from "./utils/uploadQueueProbe";

// Public pages are loaded on demand too: a visitor downloads only the page
// they open (Home stays in the main file, it is the most common entry page).
const ComingSoonPage = lazy(() => import("./pages/ComingSoonPage"));
const CollectionPage = lazy(() => import("./pages/CollectionPage"));
const LegacyHtmlPage = lazy(() => import("./pages/LegacyHtmlPage"));
const InfoPage = lazy(() => import("./pages/InfoPage"));
const BookThemesPage = lazy(() => import("./pages/BookThemesPage"));
const ThemeBooksPage = lazy(() => import("./pages/ThemeBooksPage"));
const StatsDetailPage = lazy(() => import("./pages/StatsDetailPage"));
const MostReadAuthorsPage = lazy(() => import("./pages/MostReadAuthorsPage"));
const AuthorReadingStatsPage = lazy(() => import("./pages/AuthorReadingStatsPage"));
const AuthorsOverviewPage = lazy(() => import("./pages/AuthorsOverviewPage"));
const AuthorPage = lazy(() => import("./pages/AuthorPage"));
const AuthorProfilePage = lazy(() => import("./pages/AuthorProfilePage"));
const BookPage = lazy(() => import("./pages/BookPage"));
const ThemeSubthemesAuthorsPage = lazy(() => import("./pages/ThemeSubthemesAuthorsPage"));
const NewsPage = lazy(() => import("./pages/NewsPage"));
const HomeTitlesPage = lazy(() => import("./pages/HomeTitlesPage"));
const SubGenrePage = lazy(() => import("./pages/SubGenrePage"));
const KeywordPage = lazy(() => import("./pages/KeywordPage"));
const CoachingPage = lazy(() => import("./pages/CoachingPage"));
const ReadingDiaryPage = lazy(() => import("./pages/ReadingDiaryPage"));
// Live-Ansicht für TikTok LIVE Studio (ohne Seitenrahmen, nur Admin)
const LivePage = lazy(() => import("./pages/LivePage"));
const LiveControlPage = lazy(() => import("./pages/LiveControlPage"));
const LiveBoxPage = lazy(() => import("./pages/LiveBoxPage"));
const LiveImportPage = lazy(() => import("./pages/LiveImportPage"));
const AdminCoverReviewPage = lazy(() => import("./pages/AdminCoverReviewPage"));

// Admin-only widgets shown on every admin page
const ActivitiesToday = lazy(() => import("./components/ActivitiesToday"));
const OpenIssuesBanner = lazy(() => import("./components/OpenIssuesBanner"));

// Admin-only pages are loaded on demand so visitors don't download them.
const AnalyticsPage = lazy(() => import("./pages/AnalyticsPage"));
const AdminCommentsPage = lazy(() => import("./pages/AdminCommentsPage"));
const AdminPage = lazy(() => import("./pages/AdminPage"));
const AdminAuthorsOverviewPage = lazy(() => import("./pages/AdminAuthorsOverviewPage"));
const RegisterPage = lazy(() => import("./pages/RegisterPage"));
const SearchUpdatePage = lazy(() => import("./pages/SearchUpdatePage"));
const SyncIssuePage = lazy(() => import("./pages/SyncIssuePage"));
const BarcodeDashboardPage = lazy(() => import("./pages/BarcodeDashboardPage"));
const AbbreviationsAdminPage = lazy(() => import("./pages/AbbreviationsAdminPage"));
const AdminAuthorTitlesPage = lazy(() => import("./pages/AdminAuthorTitlesPage"));
const AdminAuthorPage = lazy(() => import("./pages/AdminAuthorPage"));
const OpenIssuesPage = lazy(() => import("./pages/OpenIssuesPage"));
const HighlightReceivedPage = lazy(() => import("./pages/HighlightReceivedPage"));
const AdminTitleTranslationsPage = lazy(() => import("./pages/AdminTitleTranslationsPage"));
const AdminCoversPage = lazy(() => import("./pages/AdminCoversPage"));
const AdminStockPage = lazy(() => import("./pages/AdminStockPage"));
const AdminWishlistPage = lazy(() => import("./pages/AdminWishlistPage"));
const AdminGenreSharePage = lazy(() => import("./pages/AdminGenreSharePage"));
const AdminWidthsPage = lazy(() => import("./pages/AdminWidthsPage"));
const AdminDashboardPage = lazy(() => import("./pages/AdminDashboardPage"));
const KauflinkUpdatePage = lazy(() => import("./pages/KauflinkUpdatePage"));
const AdminPhysCodeCheckPage = lazy(() => import("./pages/AdminPhysCodeCheckPage"));
const AdminBarcodeCheckPage = lazy(() => import("./pages/AdminBarcodeCheckPage"));
const ENV_BASE = (import.meta?.env?.VITE_API_BASE_URL || import.meta?.env?.VITE_API_BASE || "").trim();
const BASE = String(ENV_BASE || API_BASE || "/api").replace(/\/$/, "");

function buildApiUrl(path) {
  if (/^https?:\/\//i.test(path)) return path;
  const p = path.startsWith("/") ? path : `/${path}`;
  if (BASE.endsWith("/api") && p.startsWith("/api/")) return `${BASE}${p.slice(4)}`;
  return `${BASE}${p}`;
}

function RequireAdmin({ children }) {
  const location = useLocation();
  const [state, setState] = useState("checking");

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const res = await fetch(buildApiUrl("/admin/me"), { credentials: "include" });
        if (!cancelled) setState(res.ok ? "ok" : "denied");
      } catch {
        if (!cancelled) setState("denied");
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [location.pathname]);

  if (state === "checking") {
    return <div className="zr-card">Checking login…</div>;
  }

  if (state !== "ok") {
    const next = `${location.pathname}${location.search || ""}`;
    return <Navigate to={`/admin?next=${encodeURIComponent(next)}`} replace />;
  }

  return children;
}

// Alle Admin-Seiten: Dashboard "Activities today" + einheitliche Schrift (zr-admin.css).
// plain = eigene große Schrift behalten (Register, Search & Update).
function AdminOnly({ children, plain = false }) {
  return (
    <RequireAdmin>
      <div className={plain ? undefined : "zr-admin"}>
        <Suspense fallback={null}>
          <OpenIssuesBanner />
          <ActivitiesToday />
        </Suspense>
        {children}
      </div>
    </RequireAdmin>
  );
}

// Unknown path: show "coming soon" for pages listed in utils/comingSoon.js,
// otherwise a friendly 404 in the site's design.
function NotFound() {
  const { pathname } = useLocation();
  const soon = findComingSoon(pathname);
  if (soon) return <ComingSoonPage eta={soon.eta} titleKey={soon.title || ""} />;
  return <ComingSoonPage notFound />;
}

export default function App() {
  // Safety net: retry any locally queued registrations/uploads when the app opens or comes online.
  useEffect(() => {
    let alive = true;

    // Only browsers that have queued something (admin devices) need the
    // queue code; everyone else skips the download.
    const run = async () => {
      try {
        if (!(await mayHaveUploadQueue())) return;
        const { processUploadQueue } = await import("./utils/uploadQueue");
        await processUploadQueue({ maxJobs: 10 });
      } catch {
        // ignore (queue persists)
      }
    };

    run();

    const onOnline = () => alive && run();
    const onVis = () => {
      if (!alive) return;
      if (document.visibilityState === "visible") run();
    };

    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      alive = false;
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  return (
    <Suspense fallback={null}>
    <Routes>
      {/* Live-Ansicht ohne Header/Footer, damit sie sauber in LIVE Studio passt */}
      <Route path="/live" element={<RequireAdmin><LivePage /></RequireAdmin>} />
      <Route path="/live/control" element={<RequireAdmin><LiveControlPage /></RequireAdmin>} />
      <Route path="/live/box" element={<RequireAdmin><LiveBoxPage /></RequireAdmin>} />
      <Route path="/live/import" element={<RequireAdmin><LiveImportPage /></RequireAdmin>} />
      <Route path="/admin/cover-review" element={<RequireAdmin><AdminCoverReviewPage /></RequireAdmin>} />

      {/* ✅ Make the layout route explicit */}
      <Route path="/" element={<Layout />}>
        <Route index element={<Home />} />
        {/* Social-media entry points: show the home page, but keep the
            path so Cloudflare Web Analytics can tell the channels apart.
            Linked as christopherspages.com/youtube and /tiktok, which
            Cloudflare redirects here. */}
        <Route path="youtube" element={<Home />} />
        <Route path="tiktok" element={<Home />} />
        <Route path="titles" element={<HomeTitlesPage />} />
        <Route path="collection" element={<CollectionPage />} />

        {/* book themes */}
        <Route path="bookthemes" element={<BookThemesPage />} />
        <Route path="bookthemes/:abbr" element={<ThemeBooksPage />} />
        <Route path="bookthemes.html" element={<Navigate to="/bookthemes" replace />} />

        <Route path="news" element={<NewsPage />} />
        <Route path="beta-test" element={<Navigate to="/news" replace />} />
        <Route path="coaching" element={<CoachingPage />} />

        {/* analytics */}
        <Route path="analytics/*" element={<AnalyticsPage />} />

        {/* removed public merch/equipment pages for the DHDL-facing site */}
        <Route path="merch" element={<Navigate to="/" replace />} />
        <Route path="checkout" element={<Navigate to="/" replace />} />
        <Route path="order/:orderId" element={<Navigate to="/" replace />} />
        <Route path="merchandise.html" element={<Navigate to="/" replace />} />

        {/* newsletter */}
{    /*    <Route path="newsletter" element={<NewsletterPage />} />
        <Route path="newsletter.html" element={<Navigate to="/newsletter" replace />} />
*/}
        {/* static info pages (React + i18n) */}
        <Route path="info/:slug" element={<InfoPage />} />
        <Route path="info/so-funktionierts" element={<Navigate to="/info/how-it-works" replace />} />
        <Route path="info/beschaffung" element={<Navigate to="/info/sourcing" replace />} />

        {/* legacy static routes → info/:slug */}
        <Route path="technik.html" element={<Navigate to="/info/how-it-works" replace />} />
        <Route path="info/technik" element={<Navigate to="/info/how-it-works" replace />} />
        <Route path="info/ausruestung" element={<Navigate to="/info/how-it-works" replace />} />
        <Route path="ausruestung.html" element={<Navigate to="/info/how-it-works" replace />} />
        <Route path="beschaffung.html" element={<Navigate to="/info/sourcing" replace />} />
        <Route path="faq.html" element={<Navigate to="/info/faq" replace />} />
        <Route path="haeufige_fragen.html" element={<Navigate to="/info/faq" replace />} />
        <Route path="haeufige_fragen_d.html" element={<Navigate to="/info/faq" replace />} />
        <Route path="recent-highlights" element={<Navigate to="/titles" replace />} />
        <Route path="impressum.html" element={<Navigate to="/info/impressum" replace />} />
        <Route path="impressum_d.html" element={<Navigate to="/info/impressum" replace />} />
        <Route path="datenschutz.html" element={<Navigate to="/info/datenschutz" replace />} />
        <Route path="admin/authors/:authorId" element={<AdminOnly><AdminAuthorPage /></AdminOnly>} />
        <Route path="admin/authors/:authorId/titles" element={<AdminOnly><AdminAuthorTitlesPage /></AdminOnly>} />
        {/* book detail */}
        <Route path="book/:id" element={<BookPage />} />
        <Route path="sub-genre/:id" element={<SubGenrePage />} />
        <Route path="tag/:slug" element={<KeywordPage />} />
        {/* author detail */}
        <Route path="author/:author" element={<AuthorPage />} />
        {/* author profile: name | finished | abandoned | favourite */}
        <Route path="autor/:author" element={<AuthorProfilePage />} />
        {/* alphabetical authors overview (public) */}
        
        <Route path="authors" element={<AuthorsOverviewPage />} />
        <Route path="bookthemes/:abbr/subthemes" element={<ThemeSubthemesAuthorsPage />} />
        {/* admin */}
        <Route path="admin/abbreviations" element={<AdminOnly><AbbreviationsAdminPage /></AdminOnly>} />
        <Route path="admin" element={<AdminPage />} />
        <Route path="admin/register" element={<AdminOnly plain><RegisterPage createReadingStatus="in_progress" /></AdminOnly>} />
        <Route path="admin/authors" element={<AdminOnly><AdminAuthorsOverviewPage /></AdminOnly>} />
        <Route path="admin/search-update" element={<AdminOnly plain><SearchUpdatePage /></AdminOnly>} />
        <Route path="admin/check-book" element={<AdminOnly><AdminPhysCodeCheckPage /></AdminOnly>} />
        <Route path="admin/barcode-check" element={<AdminOnly><AdminBarcodeCheckPage /></AdminOnly>} />
        <Route path="admin/sync-issues" element={<AdminOnly><SyncIssuePage /></AdminOnly>} />
        <Route path="admin/open-issues" element={<AdminOnly><OpenIssuesPage /></AdminOnly>} />
        <Route path="admin/barcodes" element={<AdminOnly><BarcodeDashboardPage /></AdminOnly>} />
        <Route path="admin/comments" element={<AdminOnly><AdminCommentsPage /></AdminOnly>} />
        <Route path="login" element={<Navigate to="/admin" replace />} />
        <Route path="login.html" element={<Navigate to="/admin" replace />} />
<Route
  path="admin/books/:bookId/kauflink"
  element={
    <AdminOnly>
      <KauflinkUpdatePage />
    </AdminOnly>
  }
/>
<Route
  path="admin/highlights/received"
  element={
    <AdminOnly>
      <HighlightReceivedPage />
    </AdminOnly>
  }
/>
<Route path="admin/title-translations" element={<AdminOnly><AdminTitleTranslationsPage /></AdminOnly>} />
<Route path="admin/covers" element={<AdminOnly><AdminCoversPage /></AdminOnly>} />
<Route path="admin/stock" element={<AdminOnly><AdminStockPage /></AdminOnly>} />
<Route path="admin/wishlist" element={<AdminOnly><AdminWishlistPage /></AdminOnly>} />
<Route path="admin/genre-share" element={<AdminOnly><AdminGenreSharePage /></AdminOnly>} />
<Route path="admin/widths" element={<AdminOnly><AdminWidthsPage /></AdminOnly>} />
<Route path="admin/dashboard" element={<AdminOnly><AdminDashboardPage /></AdminOnly>} />
        {/* legacy admin links */}
        <Route path="register" element={<Navigate to="/admin/register" replace />} />
        <Route path="update" element={<Navigate to="/admin/search-update" replace />} />
        <Route path="admin.html" element={<Navigate to="/admin" replace />} />

        {/* stats */}
        <Route path="stats/:type" element={<StatsDetailPage />} />

        {/* Top authors */}
        <Route path="top-authors" element={<MostReadAuthorsPage />} />
        <Route path="author-stats" element={<AuthorReadingStatsPage />} />
        {/* Lesetagebuch */}
        <Route path="reading-diary" element={<ReadingDiaryPage />} />
        <Route path="lesetagebuch" element={<Navigate to="/reading-diary" replace />} />
        <Route path="autoren_meistgelesen.html" element={<Navigate to="/top-authors" replace />} />
        <Route path="autoren_meist_gelesen.html" element={<Navigate to="/top-authors" replace />} />

        {/* other legacy html routes (fallback) */}
        <Route path=":page.html" element={<LegacyHtmlPage />} />

        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
    </Suspense>
  );
}
