// Roulette-Felder für das Live (Preis, Neupreis, Online, Jahr).
//
// Ziel: Der echte Wert darf nicht auffallen. Die anderen Felder sind
//   - nicht zu nah dran (sonst kaum zu unterscheiden, z. B. 0,50 neben 0,55),
//   - nicht zu weit weg (sonst sofort als unmöglich erkennbar, z. B. 20 € für ein Taschenbuch),
//   - im selben Stil wie echte Preise (0,50 · 1,20 · 9,99 · DM 14,80 …),
//   - bei jedem Dreh neu gemischt, und der echte Wert sitzt nicht immer in der Mitte.
// "Nah/weit" ist relativ gemessen (Faktor), weil 1 € Abstand bei 0,50 € riesig, bei 20 € klein ist.

// Typische Preise je Rad (aufsteigend)
const GRIDS = {
  // Flohmarkt / online gebraucht, in Euro
  paid: [0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.7, 0.8, 1, 1.2, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 8, 10, 12, 15, 18, 20, 25, 30, 40, 50],
  // Ladenpreise in Euro
  newEUR: [1.99, 2.99, 3.99, 4.95, 5.99, 6.99, 7.95, 8.99, 9.99, 10.99, 11.99, 12.99, 14.95, 16.99, 17.99, 19.99, 22, 24.99, 26, 28, 29.99, 34.99, 39.99, 44, 49.99, 59],
  // Ladenpreise in DM (typisch auf ,80 bzw. glatte Beträge)
  newDM: [2.8, 3.8, 4.8, 5.8, 6.8, 7.8, 8.8, 9.8, 12.8, 14.8, 16.8, 19.8, 22, 24.8, 26, 29.8, 34, 36, 39.8, 44, 48, 49.8, 58, 68, 78, 98],
};

// Erlaubter Abstand als Faktor (min: nicht zu nah, max: nicht zu weit)
const SPREAD = {
  paid: { min: 1.25, max: 4 },
  newEUR: { min: 1.12, max: 2.6 },
  newDM: { min: 1.12, max: 2.6 },
};

const round2 = (n) => Math.round(n * 100) / 100;
const shuffle = (a, rnd) => {
  const b = a.slice();
  for (let i = b.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [b[i], b[j]] = [b[j], b[i]];
  }
  return b;
};

/**
 * Felder für ein Preis-Rad.
 * @param {number} price  echter Preis
 * @param {"paid"|"newEUR"|"newDM"} grid
 * @param {number} n  Anzahl Felder (inkl. echtem Wert)
 * @returns {{ values:number[], target:number }}  aufsteigend sortiert, target = Index des echten Werts
 */
export function priceValues(price, grid = "paid", n = 8, rnd = Math.random) {
  const p = Number(price);
  if (!Number.isFinite(p) || p <= 0) return { values: [], target: -1 };
  const all = GRIDS[grid] || GRIDS.paid;
  let { min, max } = SPREAD[grid] || SPREAD.paid;
  const ratio = (a, b) => Math.max(a, b) / Math.min(a, b);
  let pool = [];
  // Reichen die Kandidaten nicht (sehr billig/teuer), den Rahmen schrittweise weiten
  for (let tries = 0; tries < 6; tries++) {
    pool = all.filter((v) => ratio(v, p) >= min && ratio(v, p) <= max);
    if (pool.length >= n - 1) break;
    max *= 1.5;
    min = Math.max(1.08, min * 0.95);
  }
  const below = shuffle(pool.filter((v) => v < p), rnd);
  const above = shuffle(pool.filter((v) => v > p), rnd);
  // Echter Wert nicht immer in der Mitte: zufällige Aufteilung unten/oben (mind. 1 je Seite, wenn möglich)
  const want = n - 1;
  let nb = Math.round(want * (0.2 + rnd() * 0.6));
  nb = Math.min(below.length, Math.max(below.length ? 1 : 0, nb));
  let na = Math.min(above.length, want - nb);
  nb = Math.min(below.length, want - na);
  // Untereinander nicht zu dicht: aus jeder Seite gleichmäßig über den Bereich verteilt ziehen
  const pick = (arr, k) => {
    const sorted = arr.slice().sort((a, b) => a - b);
    if (k >= sorted.length) return sorted;
    const out = [];
    const step = sorted.length / k;
    for (let i = 0; i < k; i++) {
      const lo = Math.floor(i * step);
      const hi = Math.max(lo, Math.floor((i + 1) * step) - 1);
      out.push(sorted[lo + Math.floor(rnd() * (hi - lo + 1))]);
    }
    return out;
  };
  const values = [...new Set([...pick(below, nb), ...pick(above, na), round2(p)])].sort((a, b) => a - b);
  return { values, target: values.indexOf(round2(p)) };
}

/**
 * Felder für ein Jahres-Rad: Abstände 3–40 Jahre, untereinander mind. 3 Jahre auseinander,
 * nie in der Zukunft, echtes Jahr an zufälliger Position.
 */
export function yearValues(year, n = 8, rnd = Math.random) {
  const y = Number(year);
  const now = new Date().getFullYear();
  if (!Number.isInteger(y) || y < 1450 || y > now) return { values: [], target: -1 };
  const minGap = 3;
  const cand = [];
  for (let d = minGap; d <= 40; d++) {
    if (y - d >= 1450) cand.push(y - d);
    if (y + d <= now) cand.push(y + d);
  }
  const chosen = [y];
  for (const v of shuffle(cand, rnd)) {
    if (chosen.length >= n) break;
    if (chosen.every((c) => Math.abs(c - v) >= minGap)) chosen.push(v);
  }
  const values = chosen.sort((a, b) => a - b);
  return { values, target: values.indexOf(y) };
}
