const express = require("express");
const router = express.Router();
const { requireAdmin } = require("./adminAuth");
const { units } = require("../config/units");
const { availabilityCollection, bookingsCollection, stayDetailsCollection, staySplitsCollection } = require("../lib/db");
const { buildMonth, cleanDetail, cleanSplit, detailDocId } = require("../lib/boardSchedule");
const { generateBoardPdf } = require("../lib/boardPdf");

// -----------------------------------------------------------------
// Board tab: the month's check-ins, check-outs and cleans as a list and
// a printable PDF for the whiteboard, plus the guest details for
// platform stays (name, guests, pets, phone) that the Airbnb /
// Booking.com / Lekkeslaap calendar feeds don't carry.
//
// Read-only towards bookings and the calendar: stay details never block
// dates, send emails or count in booking stats.
//
// requireAdmin is applied per route, NOT with router.use() — see the
// note in routes/rentInvoices.js.
// -----------------------------------------------------------------

const isMonth = s => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s || ""));

async function loadBoard(month) {
  const [availSnap, bookingsSnap, detailsSnap, splitsSnap] = await Promise.all([
    availabilityCollection.get(),
    bookingsCollection.where("status", "in", ["awaiting_payment", "submitted", "confirmed"]).get(),
    stayDetailsCollection.get(),
    staySplitsCollection.get()
  ]);
  const rangesByUnit = {};
  const feedRangesByUnit = {};
  availSnap.forEach(d => {
    rangesByUnit[d.id] = d.data().busyRanges || [];
    feedRangesByUnit[d.id] = d.data().feedRanges || [];
  });
  const bookings = bookingsSnap.docs.map(d => d.data());
  const details = detailsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  return buildMonth({ month, units: units.map(u => ({ id: u.id, name: u.name })), rangesByUnit, feedRangesByUnit, bookings, details, splits: splitsSnap.docs.map(d => d.data()) });
}

// GET /api/admin/board?month=2026-12  -> the month list as JSON
router.get("/admin/board", requireAdmin, async (req, res) => {
  if (!isMonth(req.query.month)) return res.status(400).json({ ok: false, error: "Pick a month" });
  try {
    res.json({ ok: true, board: await loadBoard(req.query.month), units: units.map(u => ({ id: u.id, name: u.name })) });
  } catch (err) {
    console.error("[board] load failed:", err);
    res.status(500).json({ ok: false, error: "Could not load the board" });
  }
});

// GET /api/admin/board/pdf?month=2026-12&layout=grid|list  -> printable PDF
// grid (default): one A4 landscape page like the whiteboard; list: every detail.
router.get("/admin/board/pdf", requireAdmin, async (req, res) => {
  if (!isMonth(req.query.month)) return res.status(400).json({ ok: false, error: "Pick a month" });
  try {
    const layout = req.query.layout === "list" ? "list" : "grid";
    const pdf = await generateBoardPdf(await loadBoard(req.query.month), layout);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="Welverdiend board ${req.query.month} ${layout}.pdf"`);
    res.send(pdf);
  } catch (err) {
    console.error("[board] pdf failed:", err);
    res.status(500).json({ ok: false, error: "Could not make the PDF" });
  }
});

// GET /api/admin/stay-details  -> every saved platform stay detail
router.get("/admin/stay-details", requireAdmin, async (req, res) => {
  try {
    const snap = await stayDetailsCollection.get();
    const details = snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => a.checkIn.localeCompare(b.checkIn));
    res.json({ ok: true, details });
  } catch (err) {
    console.error("[board] list details failed:", err);
    res.status(500).json({ ok: false, error: "Could not load guest details" });
  }
});

// POST /api/admin/stay-details/import   body: { stays: [ {...}, ... ] }
// Adds or updates (same reservation = same record). Rows that can't be
// read are reported back and skipped; the rest are still saved.
router.post("/admin/stay-details/import", requireAdmin, async (req, res) => {
  const rows = Array.isArray(req.body) ? req.body : req.body && Array.isArray(req.body.stays) ? req.body.stays : null;
  if (!rows) return res.status(400).json({ ok: false, error: "Paste a list of stays" });
  if (rows.length > 500) return res.status(400).json({ ok: false, error: "Too many stays in one go (max 500)" });
  const errors = [];
  const good = [];
  rows.forEach((raw, i) => {
    const r = cleanDetail(raw, units);
    if (r.error) errors.push(`Row ${i + 1}: ${r.error}`);
    else good.push(r.value);
  });
  try {
    const now = new Date().toISOString();
    const batch = stayDetailsCollection.firestore.batch();
    good.forEach(d => batch.set(stayDetailsCollection.doc(detailDocId(d)), { ...d, updatedAt: now }));
    if (good.length) await batch.commit();
    res.json({ ok: true, saved: good.length, errors });
  } catch (err) {
    console.error("[board] import failed:", err);
    res.status(500).json({ ok: false, error: "Could not save the guest details" });
  }
});

// PUT /api/admin/stay-details/:id  -> edit one (by hand)
router.put("/admin/stay-details/:id", requireAdmin, async (req, res) => {
  const r = cleanDetail(req.body, units);
  if (r.error) return res.status(400).json({ ok: false, error: r.error });
  try {
    const ref = stayDetailsCollection.doc(req.params.id);
    if (!(await ref.get()).exists) return res.status(404).json({ ok: false, error: "Not found" });
    // Keep the id in step with the reservation (reference, or unit +
    // platform + check-in), so a later import of the same stay updates
    // this record instead of adding a second one.
    const newId = detailDocId(r.value);
    const batch = stayDetailsCollection.firestore.batch();
    if (newId !== req.params.id) batch.delete(ref);
    batch.set(stayDetailsCollection.doc(newId), { ...r.value, updatedAt: new Date().toISOString() });
    await batch.commit();
    res.json({ ok: true, id: newId });
  } catch (err) {
    console.error("[board] update detail failed:", err);
    res.status(500).json({ ok: false, error: "Could not save" });
  }
});

// POST /api/admin/stay-splits   body: { unitId, start, end, dates: ["2026-12-29"] }
// Marks where one Booking.com guest leaves and the next arrives inside a
// block Booking.com joined together. An empty list joins it again. Display
// only: the calendar's booked dates are not touched.
router.post("/admin/stay-splits", requireAdmin, async (req, res) => {
  try {
    const unitId = String((req.body && req.body.unitId) || "");
    const avail = units.some(u => u.id === unitId) ? await availabilityCollection.doc(unitId).get() : null;
    const r = cleanSplit(req.body, units, avail && avail.exists ? avail.data().busyRanges || [] : []);
    if (r.error) return res.status(400).json({ ok: false, error: r.error });
    const { start, end, dates } = r.value;
    const saved = await staySplitsCollection.where("unitId", "==", unitId).get();
    const batch = staySplitsCollection.firestore.batch();
    saved.docs.forEach(d => {
      const { date } = d.data();
      if (date > start && date < end && !dates.includes(date)) batch.delete(d.ref);
    });
    const now = new Date().toISOString();
    dates.forEach(date => batch.set(staySplitsCollection.doc(`${unitId}_${date}`), { unitId, date, updatedAt: now }));
    await batch.commit();
    res.json({ ok: true, dates });
  } catch (err) {
    console.error("[board] split failed:", err);
    res.status(500).json({ ok: false, error: "Could not save the split" });
  }
});

// DELETE /api/admin/stay-details/:id
router.delete("/admin/stay-details/:id", requireAdmin, async (req, res) => {
  try {
    await stayDetailsCollection.doc(req.params.id).delete();
    res.json({ ok: true });
  } catch (err) {
    console.error("[board] delete detail failed:", err);
    res.status(500).json({ ok: false, error: "Could not delete" });
  }
});

module.exports = router;
