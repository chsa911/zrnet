// backend/tests/draftMatch.test.js – ohne Datenbank (Pool ist nachgestellt)
jest.mock("../utils/covers", () => ({
  ...jest.requireActual("../utils/covers"),
  resolveCoverUrl: (id) => (String(id).endsWith("0") ? null : `/cover/${id}.jpg`),
}));
const { call } = require("./helpers/txHarness");
const { sameTitle, sameAuthor, findDraftsWithoutIsbnMatch, draftMismatch } = require("../utils/draftMatch");
const { registerBook, registerExistingBook } = require("../controllers/booksPgController");

const ISBN_TUEV = "9783499624919";
const ISBN_SOL = "9783426616260";
const id = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const foto = { id: id(1), title_display: null, author: null, pages: 190 };
const tuev = { id: id(2), title_display: "Der Moslem-TÜV", author: "Fatih Çevikkollu", pages: 190, isbn13: ISBN_TUEV };
const sol = { id: id(3), title_display: "Ein Tag im Leben des Iwan Denissowitsch", author: "Alexander Solschenizyn", pages: 190 };

describe("Vergleich", () => {
  test("Titel", () => {
    expect(sameTitle("Der weiße Tiger", "Der weisse Tiger")).toBe(true);
    expect(sameTitle("Die Klasse: Thriller", "Die Klasse")).toBe(true);
    expect(sameTitle("Désirée", "Desiree")).toBe(true);
    expect(sameTitle("Die Schachnovelle", "Die Schatzinsel")).toBe(false);
    expect(sameTitle("China", "China von innen gesehen")).toBe(false);
    expect(sameTitle("", "")).toBe(false);
  });
  test("Autor", () => {
    expect(sameAuthor("Jack London", "London, Jack")).toBe(true);
    expect(sameAuthor("Wolfgang Hohlbein", "Gary Jennings")).toBe(false);
  });
  test("Lager ohne ISBN-Treffer", () => {
    const f = (i) => findDraftsWithoutIsbnMatch([foto, tuev, sol], i).map((m) => [m.draft.id, m.reason]);
    expect(f({ title: "Der Moslem-TÜV", author: "Cevikkollu", pages: 190 })).toEqual([[id(1), "pages_exact"], [id(2), "title_author"]]);
    expect(f({ title: "Etwas anderes", author: "X", pages: 0 })).toEqual([]);
    expect(f({ title: "Etwas anderes", author: "X", pages: 191 })).toEqual([]);
  });
  test("gewählter Eintrag", () => {
    const all = [foto, tuev, sol];
    const m = (d, i) => draftMismatch(d, i, all);
    expect(m(sol, { title: "Der Moslem-TÜV", isbns: [ISBN_TUEV] })).toMatchObject({ reason: "other_draft_isbn", better: { id: id(2) } });
    expect(m(sol, { title: "Der Moslem-TÜV", isbns: [] })).toEqual({ reason: "title" });
    expect(m(sol, { title: sol.title_display, author: "Leo Tolstoi", isbns: [] })).toEqual({ reason: "author" });
    expect(m(sol, { title: "Ein Tag im Leben des Iwan Denissowitsch", author: "Solschenizyn", isbns: [ISBN_SOL] })).toBeNull();
    expect(m(foto, { title: "Neu", isbns: [] })).toEqual({ reason: "photo_only" });
    expect(m(tuev, { title: "ganz anders", isbns: [ISBN_TUEV] })).toBeNull();
    expect(m(foto, { isbns: [] })).toBeNull();
    expect(m(tuev, { title: tuev.title_display, isbns: [ISBN_TUEV], typedIsbns: [ISBN_SOL] })).toEqual({ reason: "isbn" });
  });
});

describe("Server fragt nach, bevor etwas gespeichert wird", () => {
  const writes = [];
  const row = (d) => ({ ...d, author_name_display: d.author, reading_status: "in_stock" });
  const stock = [foto, tuev, sol];
  const PAST = "past_checks"; // Anfrage ist durch alle Prüfungen durch
  const pool = {
    query: async (sql) => {
      if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) { writes.push(sql); throw new Error(PAST); }
      if (/size_rules/i.test(sql)) return { rows: [{ id: 1, name: "x", min_width: 1, max_width: 9999, min_height: 0, eq_heights: [], prefix: "ds", threshold_mm: 1, pos: "d" }], rowCount: 1 };
      if (/information_schema/i.test(sql)) return { rows: [], rowCount: 0 };
      if (/WHERE b\.reading_status = 'in_stock'/.test(sql) && !/\$1/.test(sql)) return { rows: stock.map(row), rowCount: 3 };
      return { rows: [], rowCount: 0 };
    },
    connect: async () => { throw new Error(PAST); },
  };
  const book = { title_display: "Der Moslem-TÜV", name_display: "Fatih Çevikkollu", publisher_name_display: "Rowohlt", pages: 190, width_cm: 12.4, height_cm: 19 };
  beforeEach(() => { writes.length = 0; });

  test("ISBN eingegeben, Lagereintrag nur mit Foto -> anbieten", async () => {
    const r = await call(registerBook, pool, { body: { ...book, isbn13: "9783453023925" } });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("in_stock_similar_match");
    expect(r.body.candidates.map((c) => c.id)).toEqual([id(1), id(2)]);
    expect(writes).toEqual([]);
  });
  test("falscher Upload gewählt -> Rückfrage mit dem richtigen Eintrag", async () => {
    const r = await call(registerExistingBook, pool, { params: { id: id(3) }, body: { ...book, isbn13: ISBN_TUEV } });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ error: "draft_needs_confirmation", reason: "other_draft_isbn", better: { id: id(2) } });
    expect(writes).toEqual([]);
  });
  test.each([
    ["am Foto bestätigt", id(3), { ...book, isbn13: ISBN_TUEV, confirm_draft: true }],
    ["passt", id(2), { ...book, isbn13: ISBN_TUEV }],
    ["Live schickt nur die Breite", id(1), { width_cm: 12.4 }],
  ])("keine Rückfrage: %s", async (_n, bookId, body) => {
    const r = await call(registerExistingBook, pool, { params: { id: bookId }, body }).catch((e) => ({ passed: e.message }));
    expect(r.passed || r.body?.error).not.toBe("draft_needs_confirmation");
    expect(writes.length + (r.passed ? 1 : 0)).toBeGreaterThan(0);
  });
  test("neues Buch erzwingen -> keine Rückfrage", async () => {
    const r = await call(registerBook, pool, { body: { ...book, isbn13: "9783453023925", force_new_entry: true } }).catch((e) => ({ passed: e.message }));
    expect(r.passed || r.body?.error).not.toBe("in_stock_similar_match");
    expect(writes.length + (r.passed ? 1 : 0)).toBeGreaterThan(0);
  });
});
