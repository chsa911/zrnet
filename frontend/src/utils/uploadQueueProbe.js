// frontend/src/utils/uploadQueueProbe.js
// Cheap check whether this browser has ever used the upload queue
// (utils/uploadQueue.js keeps it in IndexedDB "zrnet_upload_queue").
// Visitors who never registered a book don't have it, so they don't need
// to download or run the queue code at all.

const DB_NAME = "zrnet_upload_queue";

export async function mayHaveUploadQueue() {
  try {
    if (typeof indexedDB === "undefined") return false;
    // Browsers without indexedDB.databases(): we can't tell, so behave as before.
    if (typeof indexedDB.databases !== "function") return true;
    const dbs = await indexedDB.databases();
    return dbs.some((d) => d?.name === DB_NAME);
  } catch {
    return true;
  }
}
