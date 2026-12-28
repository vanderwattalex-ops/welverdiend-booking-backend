const { firestore, settingsCollection } = require("./db");
const { rangesOverlap, subtractRanges } = require("./rangeUtils");
const { calendarRanges } = require("./boardSchedule");

// -----------------------------------------------------------------
// A permanent record of every Airbnb / Booking.com / Lekkeslaap stay the
// sync has ever seen. The iCal feeds are a live view only — Airbnb drops a
// reservation from its feed around check-in — and `availability` is
// overwritten on every sync, so without this the booking-stats app loses a
// stay the moment the guest arrives.
//
//   bookingHistory   one doc per range, id = `${unitId}_${start}_${end}`
//
// status:
//   live       in the feed as of the last sync
//   kept       left the feed on/after its check-in date — a real stay
//   cancelled  left the feed before its check-in date
//   replaced   left the feed while an overlapping range is live (dates
//              changed, or a later sync re-merged it differently)
//
// Each platform's own stay is recorded separately, even where Booking.com
// has the same nights closed. (Until 28 Dec 2026 the joined block was
// recorded instead. Once Booking.com dropped the nights already passed,
// what was left matched another platform's stay, and the whole block was
// marked "replaced": Unit 1's 23→26 Dec went missing from the stats.
// restoreStarted() below brings such nights back when reading.)
//
// Direct bookings aren't recorded — they live in `bookings` for good.
// Nothing here blocks dates or feeds the calendar.
// -----------------------------------------------------------------

const bookingHistoryCollection = firestore.collection("bookingHistory");
const BACKFILL_DOC = settingsCollection.doc("bookingHistory");

const isCopy = r => String(r.sources || "") === "booking.com";

function dateSA(when) {
  return new Date(when).toLocaleDateString("en-CA", { timeZone: "Africa/Johannesburg" });
}
const todaySA = () => dateSA(Date.now());

function historyKey(unitId, r) {
  return `${unitId}_${r.start}_${r.end}`;
}

/**
 * Works out what to write for one unit, given this sync's busy ranges and
 * the unit's existing history docs ({ id, ...data }). Pure, so it can be
 * tested without Firestore. Returns [{ id, data }] to merge-write.
 */
function planHistoryWrites(unitId, busyRanges, existing, today, nowIso) {
  const current = (busyRanges || []).filter(r => !(r.sources || []).includes("direct"));
  const currentKeys = new Set(current.map(r => historyKey(unitId, r)));
  const byId = new Map(existing.map(d => [d.id, d]));
  const writes = [];

  const active = existing
    .filter(d => d.status === "live" || d.status === "kept")
    .sort((a, b) => a.start.localeCompare(b.start));
  const seen = new Set();

  for (const r of current) {
    let id = historyKey(unitId, r);
    let prev = byId.get(id);
    if (!prev) {
      // Booking.com and Lekkeslaap trim the nights already passed off an
      // in-progress stay, so 26 Sep → 2 Oct comes back as 27 Sep → 2 Oct
      // the next day. That's the same stay, not a new one — carry it on
      // under its original check-in instead of losing the earlier nights.
      // Only within one platform (or a Booking.com copy of the stay).
      const parent = active.find(d => d.start < r.start && r.start <= today && d.end > r.start && !seen.has(d.id)
        && (d.blocked === true) === (r.blocked === true)
        && (String(d.sources) === String(r.sources) || isCopy(r)));
      if (parent) { id = parent.id; prev = parent; }
    }
    seen.add(id);
    // Airbnb can drop a stay from its feed while Booking.com still has its
    // copy of those nights closed. It is still the Airbnb guest.
    const keepSource = prev && !prev.blocked && isCopy(r) && prev.start <= today && ["live", "kept"].includes(prev.status) && (prev.sources || []).length === 1;
    const data = { unitId, start: prev ? prev.start : r.start, end: r.end, sources: keepSource ? prev.sources : r.sources || [], blocked: r.blocked === true, status: "live", lastSeenAt: nowIso };
    if (!prev) data.firstSeenAt = nowIso;
    if (!prev || prev.status !== "live" || prev.end !== data.end || prev.blocked !== data.blocked || String(prev.sources) !== String(data.sources)) {
      writes.push({ id, data });
    } else {
      // Unchanged — only refresh lastSeenAt once a day to keep writes low.
      if (String(prev.lastSeenAt || "").slice(0, 10) !== nowIso.slice(0, 10)) writes.push({ id, data: { lastSeenAt: nowIso } });
    }
  }

  for (const d of existing) {
    if (currentKeys.has(d.id) || seen.has(d.id)) continue;
    if (d.status !== "live" && d.status !== "kept") continue;
    const overlapsLive = current.some(r => rangesOverlap(r.start, r.end, d.start, d.end));
    let status;
    if (overlapsLive) status = "replaced";
    else if (d.status === "kept") continue;
    else status = d.start <= today ? "kept" : "cancelled";
    writes.push({ id: d.id, data: { status, leftFeedAt: nowIso } });
  }

  return writes;
}

/**
 * Called after every sync of a unit. Never allowed to fail the sync.
 */
async function recordBookingHistory(unitId, busyRanges, feedRanges) {
  const snap = await bookingHistoryCollection.where("unitId", "==", unitId).get();
  const existing = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  const writes = planHistoryWrites(unitId, calendarRanges(busyRanges, feedRanges), existing, todaySA(), new Date().toISOString());
  if (!writes.length) return;
  const batch = firestore.batch();
  writes.forEach(w => batch.set(bookingHistoryCollection.doc(w.id), w.data, { merge: true }));
  await batch.commit();
}

/**
 * One-off: the Reviews tab has remembered every started OTA stay since
 * 23 Sep 2026 (`reviewStays`). Those are exactly the stays the feed has
 * since dropped, so bring them into the history once.
 */
async function backfillFromReviewStays() {
  const flag = await BACKFILL_DOC.get();
  if (flag.exists && flag.data().reviewStaysImportedAt) return;
  const [staysSnap, histSnap] = await Promise.all([
    firestore.collection("reviewStays").get(),
    bookingHistoryCollection.get()
  ]);
  const have = new Set(histSnap.docs.map(d => d.id));
  const batch = firestore.batch();
  let n = 0;
  staysSnap.docs.forEach(doc => {
    const s = doc.data();
    if (!s.unitId || !s.start || !s.end) return;
    const id = historyKey(s.unitId, s);
    if (have.has(id)) return;
    batch.set(bookingHistoryCollection.doc(id), {
      unitId: s.unitId, start: s.start, end: s.end, sources: s.sources || [], blocked: false,
      status: "kept", firstSeenAt: s.firstSeenAt || null, importedFrom: "reviewStays"
    });
    n++;
  });
  batch.set(BACKFILL_DOC, { reviewStaysImportedAt: new Date().toISOString(), reviewStaysImported: n }, { merge: true });
  await batch.commit();
}

/**
 * Folds overlapping records of one unit into a single stay (earliest
 * check-in, latest check-out). The Reviews-tab import holds one record per
 * day of a trimmed stay, and a unit can't host two stays at once, so any
 * overlap is the same stay. Back-to-back stays (checkout = next check-in)
 * don't overlap and stay separate.
 */
function foldStays(records) {
  const out = [];
  const byUnit = {};
  records.forEach(r => (byUnit[r.unitId] = byUnit[r.unitId] || []).push(r));
  Object.values(byUnit).forEach(list => {
    list.sort((a, b) => a.start.localeCompare(b.start));
    for (const r of list) {
      const last = out.length && out[out.length - 1].unitId === r.unitId ? out[out.length - 1] : null;
      if (last && r.start < last.end) {
        if (r.end > last.end) last.end = r.end;
        last.sources = [...new Set([...last.sources, ...(r.sources || [])])];
        last.blocked = last.blocked && r.blocked === true;
      } else {
        out.push({ unitId: r.unitId, start: r.start, end: r.end, sources: [...(r.sources || [])], blocked: r.blocked === true });
      }
    }
  });
  return out;
}

/**
 * Nights of "replaced" records that had already been slept when the record
 * was replaced and that no other stay covers: a real stay, not a changed
 * one. `taken` = every other known stay ({ unitId, start, end }), our own
 * bookings included. Records replaced before their check-in are left out.
 */
function restoreStarted(replaced, taken) {
  const out = [];
  [...replaced].sort((a, b) => String(b.leftFeedAt).localeCompare(String(a.leftFeedAt))).forEach(d => {
    if (d.blocked || !d.leftFeedAt) return;
    const left = dateSA(d.leftFeedAt);
    const end = d.end < left ? d.end : left;
    if (d.start >= end) return;
    const others = [...taken, ...out].filter(t => t.unitId === d.unitId);
    subtractRanges([{ start: d.start, end }], others)
      .forEach(p => out.push({ unitId: d.unitId, start: p.start, end: p.end, sources: [(d.sources || [])[0]], blocked: false }));
  });
  return out;
}

/**
 * Every OTA stay on record — still in the feed or already dropped by it.
 * `direct` = our own bookings, whose nights are never given to a platform.
 */
async function getRecordedStays(direct = []) {
  await backfillFromReviewStays()
    .catch(err => console.error("[bookingHistory] reviewStays backfill failed:", err.message));
  const snap = await bookingHistoryCollection.where("status", "in", ["live", "kept", "replaced"]).get();
  const docs = snap.docs.map(d => d.data()).filter(s => !(s.sources || []).includes("direct"));
  const stays = foldStays(docs.filter(s => s.status !== "replaced"));
  return [...stays, ...restoreStarted(docs.filter(s => s.status === "replaced"), [...stays, ...direct])];
}

module.exports = { recordBookingHistory, getRecordedStays, restoreStarted, planHistoryWrites, foldStays, historyKey };
