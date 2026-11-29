// backend/tests/pagesMatch.test.js
//
// Without an ISBN the in-stock draft (photo upload) only knows the page count.
// Registering a book with the same page count must offer that draft (so its
// cover is taken over) instead of silently creating a second book row.
//
//   TEST_DATABASE_URL="postgres://..." npx jest tests/pagesMatch.test.js
//
// Runs inside one rolled-back transaction (see helpers/txHarness). Never production.

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

// Cover files go to a temp folder, set before the controller loads utils/covers.
const UPLOAD_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "zr-pages-"));
process.env.UPLOAD_ROOT = UPLOAD_ROOT;

const { txPool, call, openTx, closeTx } = require("./helpers/txHarness");
const { registerBook } = require("../controllers/booksPgController");

const URL = process.env.TEST_DATABASE_URL;
const d = URL ? describe : describe.skip;
jest.setTimeout(60_000);

const tag = () => crypto.randomBytes(4).toString("hex");

d("registration without ISBN: same page count offers the in-stock draft", () => {
  let db, pool, base, size;

  beforeAll(async () => {
    db = await openTx(URL);
    pool = txPool(db);
    const a = await db.query(`SELECT id FROM public.authors ORDER BY created_at LIMIT 1`);
    const p = await db.query(`SELECT id FROM public.publishers LIMIT 1`);
    const s = await db.query(`
      SELECT width, height FROM public.books
      WHERE reading_status = 'in_progress' AND width IS NOT NULL AND height IS NOT NULL LIMIT 1`);
    if (!a.rowCount || !p.rowCount || !s.rowCount) throw new Error("test DB needs authors, publishers, books");
    size = { width_cm: s.rows[0].width / 10, height_cm: s.rows[0].height / 10 };
    base = { author_id: a.rows[0].id, publisher_id: p.rows[0].id, page_num_pos: "ul", chapters: 3, last_word: "Ende" };
  });

  afterAll(async () => {
    await closeTx(db);
    fs.rmSync(UPLOAD_ROOT, { recursive: true, force: true });
  });

  async function makeDraft(pages, withCover) {
    const r = await call(registerBook, pool, {
      body: { ...base, ...size, title_display: `ZRTEST draft ${tag()}`, pages, assign_barcode: false },
    });
    expect(r.status).toBe(201);
    if (withCover) {
      const dir = path.join(UPLOAD_ROOT, "covers", "normalized");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${r.body.id}.jpg`), "x");
    }
    return r.body.id;
  }

  test("draft with cover + same pages -> 409 in_stock_pages_match, nothing saved", async () => {
    const pages = 8000 + Math.floor(Math.random() * 999);
    const draftId = await makeDraft(pages, true);
    const title = `ZRTEST reg ${tag()}`;

    const r = await call(registerBook, pool, { body: { ...base, ...size, title_display: title, pages } });

    expect(r.status).toBe(409);
    expect(r.body?.error).toBe("in_stock_pages_match");
    expect(r.body.candidates.map((c) => c.id)).toContain(draftId);
    const n = await db.query(`SELECT count(*)::int AS n FROM public.books WHERE title_display = $1`, [title]);
    expect(n.rows[0].n).toBe(0);
  });

  test("force_new_entry still creates a new book", async () => {
    const pages = 8000 + Math.floor(Math.random() * 999);
    await makeDraft(pages, true);
    const r = await call(registerBook, pool, {
      body: { ...base, ...size, title_display: `ZRTEST force ${tag()}`, pages, force_new_entry: true },
    });
    expect(r.status).toBe(201);
  });

  test("draft WITHOUT cover is not offered (page count alone proves nothing)", async () => {
    const pages = 8000 + Math.floor(Math.random() * 999);
    await makeDraft(pages, false);
    const r = await call(registerBook, pool, {
      body: { ...base, ...size, title_display: `ZRTEST nocover ${tag()}`, pages },
    });
    expect(r.status).not.toBe(409);
  });
});
