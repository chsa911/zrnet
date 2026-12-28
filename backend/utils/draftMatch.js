// backend/utils/draftMatch.js
//
// Gehört ein Lagereintrag (in_stock) zu dem Buch, das gerade registriert wird?
// Reine Funktionen ohne Datenbank, benutzt von booksPgController:
//   findDraftsWithoutIsbnMatch  Buch hat eine ISBN, im Lager liegt es aber ohne (oder mit anderer) ISBN
//   draftMismatch               gewählter Lagereintrag passt nicht zu den Eingaben

const { isbnVariants } = require("../services/isbnSources");

function norm(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/ß/g, "ss")
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const MIN_PREFIX = 6;

// Gleich, oder der eine ist der Anfang des anderen (Untertitel steht mal mit drin, mal nicht).
function sameTitle(a, b) {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length < y.length ? [x, y] : [y, x];
  return short.length >= MIN_PREFIX && long.startsWith(`${short} `);
}

// Mindestens ein Namensteil gemeinsam ("Jack London" / "London, Jack" / "London").
function sameAuthor(a, b) {
  const x = new Set(norm(a).split(" ").filter((t) => t.length > 2));
  return norm(b).split(" ").some((t) => t.length > 2 && x.has(t));
}

const isbnsOf = (b) => isbnVariants(b?.isbn13, b?.isbn10, b?.isbn13_raw);
const sameIsbn = (list, b) => isbnsOf(b).some((i) => list.includes(i));

/**
 * @param drafts Lagereinträge { id, title_display, author, author_id, pages, isbn13, isbn10, isbn13_raw }
 * @param input  Eingaben      { title, author, authorId, pages, isbns: string[] }
 * @returns [{ draft, reason: "title_author" | "pages_exact" }]
 */
function findDraftsWithoutIsbnMatch(drafts, input) {
  const out = [];
  for (const draft of drafts || []) {
    const titleSame = sameTitle(draft.title_display, input.title);
    const draftHasAuthor = !!(draft.author_id || draft.author);
    const authorSame =
      (!!input.authorId && draft.author_id === input.authorId) || sameAuthor(draft.author, input.author);
    if (titleSame && (authorSame || !draftHasAuthor)) {
      out.push({ draft, reason: "title_author" });
      continue;
    }
    // Gleiche Seitenzahl zählt nur, solange der Lagereintrag weder ISBN noch Titel hat:
    // sonst ist schon klar, dass es ein anderes Buch ist. 0 = Buch ohne Seitenzahlen.
    if (
      input.pages > 0 &&
      Number(draft.pages) === Number(input.pages) &&
      !isbnsOf(draft).length &&
      !norm(draft.title_display)
    ) {
      out.push({ draft, reason: "pages_exact" });
    }
  }
  return out;
}

/**
 * Passt der gewählte Lagereintrag zu den Eingaben?
 * @returns null (passt) oder { reason, better? }
 *   "other_draft_isbn" ein ANDERER Lagereintrag hat genau diese ISBN (better)
 *   "title" | "author" | "isbn"  Angabe widerspricht dem Lagereintrag
 *   "photo_only"       Lagereintrag hat nur Foto und Seitenzahl -> nur am Foto erkennbar
 */
function draftMismatch(draft, input, otherDrafts = []) {
  const isbns = input.isbns || [];
  const hasInput = isbns.length > 0 || !!norm(input.title);
  if (!hasInput) return null; // z.B. Live: nur die Breite wird geschickt

  // ISBN, die vor der Auswahl eingetippt war und durch die Auswahl überschrieben wurde
  const typed = input.typedIsbns || [];
  if (typed.length && isbnsOf(draft).length && !sameIsbn(typed, draft)) {
    const betterTyped = otherDrafts.find((o) => o.id !== draft.id && sameIsbn(typed, o));
    return betterTyped ? { reason: "other_draft_isbn", better: betterTyped } : { reason: "isbn" };
  }
  if (isbns.length && sameIsbn(isbns, draft)) return null;

  const better = isbns.length ? otherDrafts.find((o) => o.id !== draft.id && sameIsbn(isbns, o)) : null;
  if (better) return { reason: "other_draft_isbn", better };

  if (norm(draft.title_display) && norm(input.title)) {
    if (!sameTitle(draft.title_display, input.title)) return { reason: "title" };
    const authorKnown = !!(norm(draft.author) && norm(input.author));
    const authorSame =
      (!!input.authorId && draft.author_id === input.authorId) || sameAuthor(draft.author, input.author);
    return authorKnown && !authorSame ? { reason: "author" } : null;
  }

  if (isbns.length && isbnsOf(draft).length) return { reason: "isbn" };
  if (!norm(draft.title_display)) return { reason: "photo_only" };
  return null;
}

module.exports = { norm, sameTitle, sameAuthor, findDraftsWithoutIsbnMatch, draftMismatch };
