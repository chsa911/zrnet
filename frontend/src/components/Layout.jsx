import React, { Suspense, lazy, useEffect, useState } from "react";
import { Outlet, useLocation } from "react-router-dom";
import TopBar from "./TopBar";
import Footer from "./Footer";
import { mayHaveUploadQueue } from "../utils/uploadQueueProbe";

// Upload queue (floating "Uploads" button): only needed on devices that
// register books, so it is loaded on demand.
const UploadQueueManager = lazy(() => import("./UploadQueueManager"));

export default function Layout() {
  const { pathname } = useLocation();
  const [queue, setQueue] = useState(false);

  useEffect(() => {
    if (queue) return;
    if (pathname.startsWith("/admin")) {
      setQueue(true);
      return;
    }
    let alive = true;
    mayHaveUploadQueue().then((yes) => alive && yes && setQueue(true));
    return () => {
      alive = false;
    };
  }, [pathname, queue]);

  return (
    <div className="zr-page">
      <TopBar />
      <div className="zr-greybar" aria-hidden="true" />
      {/* Public site: no site-wide login gate. Admin routes are
          protected individually via <AdminOnly>/<RequireAdmin> in App.jsx. */}
      <main className="zr-main">
        {/* pages are loaded on demand: keep top bar and footer while one loads */}
        <Suspense fallback={null}>
          <Outlet />
        </Suspense>
      </main>
      <Footer />
      {queue ? (
        <Suspense fallback={null}>
          <UploadQueueManager />
        </Suspense>
      ) : null}
    </div>
  );
}
