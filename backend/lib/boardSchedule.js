// Builds the month list for the Board tab and its PDF: every check-out
// and check-in per day, per unit, with as much guest detail as we have,
// and how many units need a clean that day (one per unit with a
// check-out — the "x1 / x2" on the whiteboard).
//
// Three inputs are combined per unit:
//  - direct bookings (our own bookings collection: full details);
//  - the synced platform calendars (busyRanges: dates only);
//  - stay details imported or typed in for platform stays (name, guests,
//    pets, phone…).
// A platform range that has imported details is replaced by those
// stays. That is what splits a Booking.com block: its feed joins
// back-to-back reservations into one "CLOSED" range, so 22→24 Dec can be
// two guests; importing both stays draws the changeover on the 23rd.
// Any part of the range the imported stays don't cover is kept as an
// unnamed stay, so nothing booked ever disappears from the list.
//
// The sync also merges platforms that overlap each other: Booking.com
// closes nights sold on Airbnb or Lekkeslaap and reports them as its own,
// so Booking.com 5→7 over a Lekkeslaap 6→7 is saved as one 5→7 block.
// Where the sync stored each platform's own dates (feedRanges), the
// block is taken apart again: Airbnb and Lekkeslaap list real
// reservations one by one, so their dates win, and Booking.com keeps
// only the nights nobody else has (5→6 here).
//
// Pure functions only (no Firestore), so this can be tested directly.

const { rangesOverlap, subtractRanges } = require("./rangeUtils");

const SOURCES = ["airbnb", "booking.com", "lekkeslaap"];

const addDays = (ymd, n) => {
  const d = new Date(ymd + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const nights = (a, b) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 86400000);

// Bookings that hold dates — the same statuses that block the calendar
// (lib/availabilitySync.js getOwnBusyRanges).
const HOLDING = ["awaiting_payment", "submitted", "confirmed"];

function directStay(b) {
  return {
    unitId: b.unitId,
    source: "direct",
    checkIn: b.checkIn,
    checkOut: b.checkOut,
    guestName: b.guestName || "",
    adults: b.adults || null,
    children: b.children || 0,
    pets: b.hasPets === true ? true : b.hasPets === false ? false : null,
    petDetails: b.petDetails || "",
    phone: b.phone || "",
    arrivalTime: b.arrivalTime || "",
    reference: "",
    notes: b.notes || "",
    bookingId: b.id || null,
    status: b.status
  };
}

function detailStay(d) {
  return {
    unitId: d.unitId,
    source: d.source,
    checkIn: d.checkIn,
    checkOut: d.checkOut,
    guestName: d.guestName || "",
    adults: d.adults || null,
    children: d.children || 0,
    pets: d.pets === true ? true : d.pets === false ? false : null,
    petDetails: d.petDetails || "",
    phone: d.phone || "",
    arrivalTime: d.arrivalTime || "",
    reference: d.reference || "",
    notes: d.notes || "",
    detailId: d.id || null
  };
}

function unnamedStay(unitId, source, start, end) {
  return {
    unitId, source, checkIn: start, checkOut: end,
    guestName: "", adults: null, children: 0, pets: null, petDetails: "",
    phone: "", arrivalTime: "", reference: "", notes: "",
    // A Booking.com block of more than one night may be several guests.
    maybeSeveral: source === "booking.com" && nights(start, end) > 1
  };
}

// One merged block -> [{ source, start, end }], one per platform stay.
// Always covers every night of the block except owner-blocked ones.
function splitBlock(r, sources, feedRanges) {
  const clip = feedRanges
    .filter(f => sources.includes(f.source) && rangesOverlap(f.start, f.end, r.start, r.end))
    .map(f => ({ source: f.source, blocked: f.blocked === true, start: f.start > r.start ? f.start : r.start, end: f.end < r.end ? f.end : r.end }));
  const listed = clip.filter(f => !f.blocked && f.source !== "booking.com");
  const closed = clip.filter(f => !f.blocked && f.source === "booking.com");
  const out = [...listed, ...subtractRanges(closed, listed)];
  // Nights no feed entry explains (an older sync, a feed that was down):
  // kept as before, under the block's first platform.
  const rest = subtractRanges([{ start: r.start, end: r.end }], clip);
  return [...out, ...rest.map(p => ({ ...p, source: sources[0], loose: true }))];
}

/**
 * Cuts one Booking.com stay at the changeover days inside it. Only days are
 * stored, never ranges: a cut can't add, move or hide a night, and one that no
 * longer falls inside a block (nights passed, booking cancelled) does nothing.
 */
function cutAt(piece, dates) {
  const inside = [...new Set(dates)].filter(d => d > piece.start && d < piece.end).sort();
  const edges = [piece.start, ...inside, piece.end];
  return edges.slice(1).map((end, i) => ({ ...piece, start: edges[i], end }));
}

const cutsFor = (splits, unitId) => splits.filter(s => s.unitId === unitId).map(s => s.date);

/**
 * Adds the owner's changeover days and saved guest details to the Calendar
 * tab's ranges, so it shows the same separate Booking.com stays as the Board.
 */
function withSplits(ranges, { unitId, splits = [], details = [] }) {
  const cuts = cutsFor(splits, unitId);
  const mine = details.filter(d => d.unitId === unitId);
  return ranges.flatMap(r => {
    const sources = r.sources || [];
    if (r.blocked || sources.length !== 1) return [r];
    const own = mine.filter(d => d.source === sources[0]);
    let pieces = [r];
    if (sources[0] === "booking.com" && nights(r.start, r.end) > 1) {
      const fixed = own.flatMap(d => [d.checkIn, d.checkOut]).filter(d => d > r.start && d < r.end);
      const block = { start: r.start, end: r.end, cuts: cuts.filter(d => d > r.start && d < r.end), fixed: [...new Set(fixed)] };
      pieces = cutAt(r, [...cuts, ...fixed]).map(p => ({ ...p, block }));
    }
    // checkIn may be earlier: Booking.com drops nights that have passed
    return pieces.map(p => {
      const guest = own.find(d => d.checkIn <= p.start && d.checkOut === p.end);
      return guest ? { ...p, guest } : p;
    });
  });
}

/**
 * The busy ranges as the Calendar tab draws them: a block that two or more
 * platforms share is shown as each platform's own stay. Display only --
 * availability keeps using busyRanges. Blocks that include one of our own
 * bookings, and calendars saved before feedRanges existed, stay as they are.
 */
function calendarRanges(busyRanges = [], feedRanges = []) {
  return busyRanges.flatMap(r => {
    const sources = r.sources || [];
    if (r.blocked || sources.length < 2 || sources.includes("direct") || !feedRanges.length) return [r];
    const pieces = splitBlock(r, sources, feedRanges);
    const closed = feedRanges.filter(f => f.source === "booking.com" && !f.blocked && sources.includes(f.source));
    const stays = pieces.map(p => ({
      start: p.start, end: p.end, sources: [p.source], details: [], blocked: false,
      // Booking.com has the same nights closed, nearly always a copy of this booking
      alsoClosed: p.source !== "booking.com" && closed.some(f => rangesOverlap(f.start, f.end, p.start, p.end))
    }));
    // Nights that are only blocked (no guest on any platform)
    const blocks = subtractRanges([{ start: r.start, end: r.end }], pieces).map(b => ({
      start: b.start, end: b.end, details: [], blocked: true,
      sources: [...new Set(feedRanges.filter(f => f.blocked && sources.includes(f.source) && rangesOverlap(f.start, f.end, b.start, b.end)).map(f => f.source))]
    }));
    return [...stays, ...blocks].sort((a, b) => a.start.localeCompare(b.start));
  });
}

/**
 * All stays for one unit: direct bookings + platform ranges, with
 * imported details swapped in for the platform ranges they overlap.
 */
function unitStays({ unitId, busyRanges = [], feedRanges = [], bookings = [], details = [], splits = [] }) {
  const cuts = cutsFor(splits, unitId);
  const direct = bookings
    .filter(b => b.unitId === unitId && HOLDING.includes(b.status) && b.checkIn && b.checkOut)
    .map(directStay);
  const stays = [...direct];
  const usedDetails = new Set();

  for (const r of busyRanges) {
    if (r.blocked) continue; // owner blocks aren't guests
    const sources = (r.sources || []).filter(s => s !== "direct");
    if (!sources.length) continue;
    // Never draw a platform stay over our own booking's nights (the
    // platform echo of our own export feed, or an overlap).
    let pieces = subtractRanges(splitBlock(r, sources, feedRanges), direct.map(s => ({ start: s.checkIn, end: s.checkOut })));
    if (!pieces.length) continue;

    const matched = details.filter(d =>
      d.unitId === unitId && sources.includes(d.source) && rangesOverlap(d.checkIn, d.checkOut, r.start, r.end));
    matched.forEach(d => { if (!usedDetails.has(d)) { usedDetails.add(d); stays.push(detailStay(d)); } });
    // Saved details replace their own platform's stay. Booking.com's dates
    // also give way to the others' (they may be copies of those bookings).
    pieces = pieces.flatMap(p => subtractRanges([p], matched
      .filter(d => d.source === p.source || p.source === "booking.com" || p.loose)
      .map(d => ({ start: d.checkIn, end: d.checkOut }))));
    pieces.forEach(p => {
      if (p.source !== "booking.com" || nights(p.start, p.end) < 2) return stays.push(unnamedStay(unitId, p.source, p.start, p.end));
      const block = { start: p.start, end: p.end, cuts: cuts.filter(d => d > p.start && d < p.end), fixed: [] };
      cutAt(p, cuts).forEach(c => stays.push({ ...unnamedStay(unitId, c.source, c.start, c.end), block }));
    });
  }
  return { stays: stays.sort((a, b) => a.checkIn.localeCompare(b.checkIn)), usedDetails };
}

/**
 * The month list. `month` is "YYYY-MM". `units` is [{ id, name }] in
 * the order they should appear (Unit 2 first, like the whiteboard).
 * Returns { month, days: [{ date, cleans, units: [{ unitId, unitName,
 * out: [stay], in: [stay], staying: stay|null }] }], unmatched }.
 * Only days with a check-in or check-out are in `days`; `allDays` has
 * every day of the month (the grid also shows who is staying).
 * `unmatched` = imported details that overlap no platform stay on the
 * calendar this month (cancelled, moved, or typed with wrong dates).
 */
function buildMonth({ month, units, rangesByUnit = {}, feedRangesByUnit = {}, bookings = [], details = [], splits = [] }) {
  const first = month + "-01";
  const next = (() => { const d = new Date(first + "T12:00:00Z"); d.setUTCMonth(d.getUTCMonth() + 1); return d.toISOString().slice(0, 10); })();

  const perUnit = units.map(u => {
    const { stays, usedDetails } = unitStays({ unitId: u.id, busyRanges: rangesByUnit[u.id] || [], feedRanges: feedRangesByUnit[u.id] || [], bookings, details, splits });
    return { unit: u, stays, usedDetails };
  });

  const days = [];
  const allDays = []; // every day of the month, for the grid PDF
  for (let d = first; d < next; d = addDays(d, 1)) {
    const unitsOut = perUnit.map(({ unit, stays }) => ({
      unitId: unit.id,
      unitName: unit.name,
      out: stays.filter(s => s.checkOut === d),
      in: stays.filter(s => s.checkIn === d),
      staying: stays.find(s => s.checkIn < d && s.checkOut > d) || null
    }));
    const day = { date: d, cleans: unitsOut.filter(u => u.out.length).length, units: unitsOut };
    allDays.push(day);
    if (unitsOut.some(u => u.out.length || u.in.length)) days.push(day);
  }

  const used = new Set(perUnit.flatMap(p => [...p.usedDetails]));
  const unmatched = details
    .filter(d => !used.has(d) && d.checkIn < next && d.checkOut >= first)
    .map(d => ({ ...detailStay(d), unitName: (units.find(u => u.id === d.unitId) || {}).name || d.unitId }));

  return { month, days, allDays, unmatched };
}

// ---- Import: tidy one record from the pasted JSON (or the edit form).
// Accepts a unit by id ("unit2") or name ("Unit 2"), and platform names
// the way people write them ("Booking.com", "Airbnb", "Lekke").
function normaliseSource(s) {
  const v = String(s || "").toLowerCase().replace(/\s+/g, "");
  if (v.startsWith("air")) return "airbnb";
  if (v.startsWith("booking")) return "booking.com";
  if (v.startsWith("lekke")) return "lekkeslaap";
  return null;
}

function normaliseUnit(u, units) {
  const v = String(u || "").toLowerCase().replace(/\s+/g, "");
  const hit = units.find(x => x.id.toLowerCase() === v || x.name.toLowerCase().replace(/\s+/g, "") === v);
  return hit ? hit.id : null;
}

const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
const text = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
const count = v => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 && n < 50 ? n : null; };

/**
 * Checks a "split this block" request: { unitId, start, end, dates }. The
 * dates replace every changeover day saved between start and end.
 */
function cleanSplit(raw, units, busyRanges = []) {
  const { unitId, start, end, dates } = raw || {};
  if (!units.some(u => u.id === unitId)) return { error: "Unknown unit" };
  if (!isDate(start) || !isDate(end) || start >= end) return { error: "Bad dates" };
  if (!Array.isArray(dates) || dates.length > 366 || !dates.every(d => isDate(d) && d > start && d < end)) return { error: "Pick changeover days inside the booking" };
  if (!busyRanges.some(r => (r.sources || []).includes("booking.com") && r.start <= start && r.end >= end)) {
    return { error: "This booking has changed on Booking.com. Refresh the page and try again." };
  }
  return { value: { unitId, start, end, dates: [...new Set(dates)].sort() } };
}

function cleanDetail(raw, units) {
  if (!raw || typeof raw !== "object") return { error: "Not a stay record" };
  const unitId = normaliseUnit(raw.unitId || raw.unit, units);
  if (!unitId) return { error: `Unknown unit "${raw.unitId || raw.unit || ""}"` };
  const source = normaliseSource(raw.source || raw.platform);
  if (!source) return { error: `Unknown platform "${raw.source || raw.platform || ""}" (use Airbnb, Booking.com or Lekkeslaap)` };
  const checkIn = String(raw.checkIn || "");
  const checkOut = String(raw.checkOut || "");
  if (!isDate(checkIn) || !isDate(checkOut) || checkIn >= checkOut) return { error: `Bad dates ${checkIn} → ${checkOut}` };
  let pets = raw.pets;
  if (typeof pets === "string") pets = /^(y|yes|true|ja)$/i.test(pets.trim()) ? true : /^(n|no|false|nee)$/i.test(pets.trim()) ? false : null;
  if (pets !== true && pets !== false) pets = null;
  return {
    value: {
      unitId, source, checkIn, checkOut,
      guestName: text(raw.guestName || raw.name, 120),
      adults: count(raw.adults),
      children: count(raw.children) || 0,
      pets,
      petDetails: text(raw.petDetails, 200),
      phone: text(raw.phone, 40),
      arrivalTime: text(raw.arrivalTime, 40),
      reference: text(raw.reference || raw.ref, 60),
      notes: text(raw.notes, 500)
    }
  };
}

// Stable document id, so importing the same reservation twice updates
// it instead of adding a copy. The platform's reference is best (it
// survives a date change); without one, unit + platform + check-in.
function detailDocId(d) {
  const key = d.reference ? `${d.source}|ref|${d.reference}` : `${d.unitId}|${d.source}|${d.checkIn}`;
  return key.toLowerCase().replace(/[^a-z0-9|.-]/g, "-").replace(/[|/]/g, "_");
}

module.exports = { buildMonth, unitStays, calendarRanges, withSplits, cleanSplit, cleanDetail, detailDocId, normaliseSource, SOURCES, nights };
