// backend/services/coverCrop.js
//
// Cover-Werkstatt: Buch im Rohfoto finden, zuschneiden, entzerren.
//
//   detect(buffer)            -> { quad, conf }   Ecken (0..1, im EXIF-gedrehten Bild) + Sicherheit
//   render(buffer, quad, rot) -> JPEG-Buffer       entzerrtes Cover, max. 800x1200 (rot = 90°-Schritte)
//
// Verfahren (am 8-Foto-Test abgestimmt): Bild auf 600 px verkleinern, GrabCut mit einem leicht
// eingerückten Startrahmen (Rand = Tisch), größte Fläche, konvexe Hülle -> Viereck, perspektivisch
// entzerren. Rohfoto bleibt immer unverändert; das Ergebnis wird erst nach Bestätigung aktiv.
//
// Ablage je Buch (unter uploads/covers):
//   raw/<id>.<ext> bzw. alt <id>-raw.jpg  Rohfoto (Quelle)
//   crop/<id>.json                         { quad, rot, conf, state, at }  state: proposed|accepted
//   crop/<id>-proposal.jpg                 Vorschlag (noch nicht aktiv)
//   normalized/<id>.jpg + -home.jpg        aktives Cover (nach Bestätigung)
//   crop/<id>-prev.jpg                     das vorher aktive Cover (Sicherung, einmalig)

const fs = require("fs");
const path = require("path");
const sharp = require("sharp");

let cvPromise = null;
function getCv() {
  if (!cvPromise) {
    cvPromise = (async () => {
      const m = require("@techstark/opencv-js");
      if (m && typeof m.then === "function") return await m;
      if (m && m.Mat) return m;
      return await new Promise((r) => {
        m.onRuntimeInitialized = () => r(m);
      });
    })();
  }
  return cvPromise;
}

const UPLOAD_ROOT = process.env.UPLOAD_ROOT || path.resolve(__dirname, "../../uploads");
const COVERS = path.join(UPLOAD_ROOT, "covers");
const DIR = {
  raw: path.join(COVERS, "raw"),
  norm: path.join(COVERS, "normalized"),
  crop: path.join(COVERS, "crop"),
};
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function rawPath(id) {
  if (!ID_RE.test(id)) return null;
  try {
    const hit = fs.readdirSync(DIR.raw).find((f) => f.startsWith(`${id}.`));
    if (hit) return path.join(DIR.raw, hit);
  } catch {}
  for (const p of [path.join(COVERS, `${id}-raw.jpg`), path.join(DIR.norm, `${id}.jpg`), path.join(COVERS, `${id}.jpg`)]) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}
function rawUrl(id) {
  const p = rawPath(id);
  if (!p) return null;
  return "/uploads/covers/" + path.relative(COVERS, p).split(path.sep).join("/");
}

function orderQuad(pts) {
  // [tl, tr, br, bl]
  const s = pts.map((p) => p[0] + p[1]);
  const d = pts.map((p) => p[1] - p[0]);
  const at = (arr, fn) => pts[arr.indexOf(fn(...arr))];
  return [at(s, Math.min), at(d, Math.min), at(s, Math.max), at(d, Math.max)];
}

async function toMat(cv, buffer, maxSide) {
  const img = sharp(buffer).rotate();
  const meta = await img.metadata();
  const { data, info } = await img
    .resize(maxSide, maxSide, { fit: "inside", withoutEnlargement: true })
    .removeAlpha()
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const rgba = cv.matFromImageData({ data: new Uint8ClampedArray(data), width: info.width, height: info.height });
  const rgb = new cv.Mat();
  cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
  rgba.delete();
  return { rgb, w: info.width, h: info.height, meta };
}

/** Ecken des Buchs finden. Ergebnis in Anteilen 0..1 des (EXIF-gedrehten) Bildes. */
async function detect(buffer) {
  const cv = await getCv();
  const { rgb, w, h } = await toMat(cv, buffer, 600);
  const mats = [rgb];
  try {
    const mask = new cv.Mat(h, w, cv.CV_8UC1, new cv.Scalar(0));
    const bgd = new cv.Mat();
    const fgd = new cv.Mat();
    mats.push(mask, bgd, fgd);
    const m = Math.round(0.025 * Math.min(w, h));
    cv.grabCut(rgb, mask, new cv.Rect(m, m, w - 2 * m, h - 2 * m), bgd, fgd, 5, cv.GC_INIT_WITH_RECT);
    const fg = new cv.Mat(h, w, cv.CV_8UC1);
    mats.push(fg);
    for (let i = 0; i < mask.data.length; i++) fg.data[i] = mask.data[i] === 1 || mask.data[i] === 3 ? 255 : 0;
    const k = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(9, 9));
    mats.push(k);
    cv.morphologyEx(fg, fg, cv.MORPH_CLOSE, k, new cv.Point(-1, -1), 2);
    cv.morphologyEx(fg, fg, cv.MORPH_OPEN, k, new cv.Point(-1, -1), 1);
    const contours = new cv.MatVector();
    const hier = new cv.Mat();
    mats.push(contours, hier);
    cv.findContours(fg, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    let best = null;
    let bestA = 0;
    for (let i = 0; i < contours.size(); i++) {
      const c = contours.get(i);
      const a = cv.contourArea(c);
      if (a > bestA) {
        if (best) best.delete();
        best = c;
        bestA = a;
      } else c.delete();
    }
    if (!best) return { quad: [[0, 0], [1, 0], [1, 1], [0, 1]], conf: 0 };
    mats.push(best);
    const hull = new cv.Mat();
    mats.push(hull);
    cv.convexHull(best, hull, false, true);
    const peri = cv.arcLength(hull, true);
    let pts = null;
    for (let e = 0.01; e <= 0.08 && !pts; e += 0.005) {
      const ap = new cv.Mat();
      cv.approxPolyDP(hull, ap, e * peri, true);
      if (ap.rows === 4) pts = [0, 1, 2, 3].map((i) => [ap.data32S[i * 2], ap.data32S[i * 2 + 1]]);
      ap.delete();
    }
    let rectFallback = false;
    if (!pts) {
      const rr = cv.minAreaRect(hull);
      pts = cv.RotatedRect.points(rr).map((p) => [p.x, p.y]);
      rectFallback = true;
    }
    const q = orderQuad(pts);
    // Sicherheit: Flächenanteil, Rechtwinkligkeit, Füllgrad, Bildrand berührt
    const area = bestA / (w * h);
    const polyArea = Math.abs(
      q.reduce((s, p, i) => s + (p[0] * q[(i + 1) % 4][1] - q[(i + 1) % 4][0] * p[1]), 0) / 2
    );
    const fill = polyArea > 0 ? bestA / polyArea : 0;
    let worst = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[(i + 3) % 4], b = q[i], c = q[(i + 1) % 4];
      const v1 = [a[0] - b[0], a[1] - b[1]], v2 = [c[0] - b[0], c[1] - b[1]];
      const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2) || 1);
      worst = Math.max(worst, Math.abs(90 - (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI));
    }
    const edge = 0.012;
    const touches = q.filter((p) => p[0] < w * edge || p[0] > w * (1 - edge) || p[1] < h * edge || p[1] > h * (1 - edge)).length;
    let conf = 1;
    if (area < 0.25 || area > 0.97) conf *= 0.4;
    if (worst > 8) conf *= 0.6;
    if (fill < 0.93) conf *= 0.7;
    if (touches >= 2) conf *= 0.6;
    if (rectFallback) conf *= 0.8;
    return { quad: q.map(([x, y]) => [+(x / w).toFixed(4), +(y / h).toFixed(4)]), conf: +conf.toFixed(2) };
  } finally {
    for (const x of mats) {
      try {
        x.delete();
      } catch {}
    }
  }
}

/** Entzerrtes Cover als JPEG (max. 800x1200, ohne weißen Rand). rot: 0..3 (je 90° im Uhrzeigersinn). */
async function render(buffer, quad, rot = 0, { maxW = 800, maxH = 1200, quality = 90 } = {}) {
  const cv = await getCv();
  const { rgb, w, h } = await toMat(cv, buffer, 2000);
  const mats = [rgb];
  try {
    const q = quad.map(([x, y]) => [x * w, y * h]);
    const len = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    const ow = Math.max(10, Math.round(Math.max(len(q[0], q[1]), len(q[3], q[2]))));
    const oh = Math.max(10, Math.round(Math.max(len(q[0], q[3]), len(q[1], q[2]))));
    const src = cv.matFromArray(4, 1, cv.CV_32FC2, q.flat());
    const dst = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, ow, 0, ow, oh, 0, oh]);
    const M = cv.getPerspectiveTransform(src, dst);
    const out = new cv.Mat();
    mats.push(src, dst, M, out);
    cv.warpPerspective(rgb, out, M, new cv.Size(ow, oh), cv.INTER_CUBIC, cv.BORDER_REPLICATE);
    const raw = Buffer.from(out.data);
    let img = sharp(raw, { raw: { width: ow, height: oh, channels: 3 } });
    const r = ((Number(rot) || 0) % 4 + 4) % 4;
    if (r) img = img.rotate(r * 90);
    return await img
      .resize(maxW, maxH, { fit: "inside", withoutEnlargement: false })
      .jpeg({ quality, progressive: true })
      .toBuffer();
  } finally {
    for (const x of mats) {
      try {
        x.delete();
      } catch {}
    }
  }
}

function readState(id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DIR.crop, `${id}.json`), "utf8"));
  } catch {
    return null;
  }
}
function writeState(id, st) {
  fs.mkdirSync(DIR.crop, { recursive: true });
  fs.writeFileSync(path.join(DIR.crop, `${id}.json`), JSON.stringify({ ...st, at: new Date().toISOString() }));
}

/** Vorschlag erzeugen (Rohfoto -> crop/<id>-proposal.jpg), aktives Cover bleibt. */
async function propose(id, { force = false } = {}) {
  const prev = readState(id);
  if (prev && !force) return prev;
  const src = rawPath(id);
  if (!src) return null;
  const buf = await fs.promises.readFile(src);
  const { quad, conf } = await detect(buf);
  const jpg = await render(buf, quad, 0, { quality: 85 });
  fs.mkdirSync(DIR.crop, { recursive: true });
  await fs.promises.writeFile(path.join(DIR.crop, `${id}-proposal.jpg`), jpg);
  const st = { quad, rot: 0, conf, state: prev?.state === "accepted" && !force ? "accepted" : "proposed" };
  writeState(id, st);
  return { ...st, at: new Date().toISOString() };
}

/** Ecken (ggf. korrigiert) übernehmen: wird das aktive Cover (normalized + home). */
async function accept(id, quad, rot = 0) {
  const src = rawPath(id);
  if (!src) throw new Error("no_raw_photo");
  const buf = await fs.promises.readFile(src);
  const full = await render(buf, quad, rot);
  const home = await sharp(full).resize(400, 600, { fit: "inside" }).jpeg({ quality: 80, progressive: true }).toBuffer();
  fs.mkdirSync(DIR.crop, { recursive: true });
  fs.mkdirSync(DIR.norm, { recursive: true });
  const active = path.join(DIR.norm, `${id}.jpg`);
  const backup = path.join(DIR.crop, `${id}-prev.jpg`);
  if (!fs.existsSync(backup)) {
    const old = fs.existsSync(active) ? active : path.join(COVERS, `${id}.jpg`);
    if (fs.existsSync(old)) await fs.promises.copyFile(old, backup);
  }
  await fs.promises.writeFile(active, full);
  await fs.promises.writeFile(path.join(DIR.norm, `${id}-home.jpg`), home);
  const prev = readState(id) || {};
  writeState(id, { quad, rot, conf: prev.conf ?? null, state: "accepted" });
  return { cover: `/uploads/covers/normalized/${id}.jpg?v=${Date.now()}` };
}

function info(id) {
  const st = readState(id);
  const has = (f) => fs.existsSync(path.join(DIR.crop, f));
  return {
    id,
    raw: rawUrl(id),
    state: st?.state || null,
    quad: st?.quad || null,
    rot: st?.rot || 0,
    conf: st?.conf ?? null,
    at: st?.at || null,
    proposal: has(`${id}-proposal.jpg`) ? `/uploads/covers/crop/${id}-proposal.jpg?v=${Date.parse(st?.at || 0) || 0}` : null,
  };
}

module.exports = { detect, render, propose, accept, info, rawPath, getCv };
