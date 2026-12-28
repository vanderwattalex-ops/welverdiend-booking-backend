const express = require("express");
const router = express.Router();
const { bookingsCollection, bucket, siteAssetsBucket, availabilityCollection, overridesCollection, stayDetailsCollection, staySplitsCollection } = require("../lib/db");
const { calendarRanges, withSplits } = require("../lib/boardSchedule");
const { requireAdmin } = require("./adminAuth");
const { units } = require("../config/units");
const { rangesOverlap, subtractRanges } = require("../lib/rangeUtils");
const { randomUUID: uuidv4 } = require("crypto"); // same random IDs as the old uuid package
const multer = require("multer");
const sharp = require("sharp");
const {
  notifyGuestApproved, notifyGuestConfirmed, notifyGuestDeclined,
  notifyGuestBalanceDue, notifyGuestPaidInFull, notifyGuestManualBooking, sendTestEmail
} = require("../lib/email");
const { nightsBetween, calculateTotal } = require("../lib/pricing");
const { bestDiscount } = require("../lib/promotions");
const { getSettings, saveSettings } = require("../lib/settings");
const { DEFAULT_EMAIL_TEMPLATES } = require("../lib/emailTemplates");
const { generateInvoice } = require("../lib/invoice");
const { invoiceLinkKey } = require("./invoiceLink");
const { syncUnitAndSave } = require("../lib/availabilitySync");
const { getRecordedStays } = require("../lib/bookingHistory");
const {
  getSiteContent,
  saveAboutParagraphs, savePetCaptions, saveFeatureText, addGalleryPhoto, removeGalleryPhoto, movePhoto, setPhotoSection, reorderGallery, setHeroFocus,
  addGallerySection, renameGallerySection, removeGallerySection,
  setHeroPhoto, addReview, removeReview, addFaq, updateFaq, removeFaq, addRecommendation, updateRecommendation, removeRecommendation,
  GALLERY_IDS, SECTIONED_GALLERY_IDS, CAPTIONED_GALLERY_IDS, setPhotoCaption
} = require("../lib/siteContent");
const { getAnalyticsSummary } = require("../lib/analytics");
const { saveThumbnail, saveHeroVariants, IMMUTABLE } = require("../lib/thumbnails");
const { notifyIndexNow } = require("../lib/indexnow");
const { getBlocklist, addBlock, removeBlock } = require("../lib/blocklist");

const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB — generous, since every upload gets auto-compressed below anyway
  fileFilter: (req, file, cb) => {
    const ok = ["image/jpeg", "image/png", "image/webp"].includes(file.mimetype);
    cb(ok ? null : new Error("Please upload a JPG, PNG, or WebP image"), ok);
  }
});

/**
 * Resizes and compresses an uploaded photo before it's stored — so
 * nobody ever has to manually shrink a photo before uploading it.
 * Caps width at 1600px (plenty for a website gallery) and re-encodes
 * as a reasonably-compressed JPEG.
 */
async function compressPhoto(buffer) {
  return sharp(buffer)
    .rotate() // respects the photo's original orientation (important for phone photos)
    .resize({ width: 1600, withoutEnlargement: true })
    .jpeg({ quality: 82 })
    .toBuffer();
}

router.use(requireAdmin);
router.use(express.json());

function unitName(unitId) {
  const u = units.find(x => x.id === unitId);
  return u ? u.name : unitId;
}

function logEmailFail(label) {
  return err => console.error(`[admin] ${label} email failed to send:`, err);
}

// GET /api/admin/bookings?status=requested
router.get("/admin/bookings", async (req, res) => {
  try {
    // Filtering by status AND sorting by date in the same Firestore query
    // needs a manually-created composite index. Simpler and just as fast
    // at this scale: filter in Firestore, sort here instead.
    let q = bookingsCollection;
    if (req.query.status) q = q.where("status", "==", req.query.status);
    const snap = await q.get();
    const bookings = snap.docs.map(d => d.data()).sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    res.json({ ok: true, bookings });
  } catch (err) {
    console.error("[admin] list bookings failed:", err);
    res.status(500).json({ ok: false, error: "Could not load bookings" });
  }
});

// GET /api/admin/booking-stats
// A unified, read-only list of confirmed bookings across all four sources
// (Airbnb, Booking.com, Lekkeslaap, Direct), for external reporting tools
// (the booking-stats app). Direct bookings come from `bookings` with full
// detail; OTA bookings only ever exist as anonymized busy ranges in
// `availability` (iCal feeds carry no price or guest identity), so those
// come back with guestName/totalAmount left null — the caller is expected
// to apply its own per-source nightly rate, same as the admin calendar
// already treats these sources as date-only.
router.get("/admin/booking-stats", async (req, res) => {
  try {
    const bookingsSnap = await bookingsCollection.where("status", "==", "confirmed").get();
    const direct = bookingsSnap.docs.map(d => {
      const b = d.data();
      return {
        id: b.id,
        unitId: b.unitId,
        source: "direct",
        checkIn: b.checkIn,
        checkOut: b.checkOut,
        nights: b.nights,
        guestName: b.guestName || "",
        totalAmount: typeof b.totalAmount === "number" ? b.totalAmount : null
      };
    });

    const availSnap = await availabilityCollection.get();
    const ota = [];
    availSnap.docs.forEach(doc => {
      const unitId = doc.id;
      // Taken apart per platform, so Booking.com 5→6 and Lekkeslaap 6→7 are
      // two stays even though Booking.com has all of 5→7 closed.
      const stays = calendarRanges(doc.data().busyRanges || [], doc.data().feedRanges || []);
      stays.forEach(range => {
        // A single stay can block more than one platform's calendar at once
        // (e.g. a channel-manager sync, or a host-side block mirrored across
        // sites) — mergeRanges() already folds that overlap into one range
        // with multiple `sources`. Counting one income entry per source in
        // that array would double- (or triple-) count the same stay, so
        // this only ever emits ONE entry per range, using its first
        // non-direct source.
        // A confirmed direct booking's dates get exported to the OTA
        // calendars (so they don't get double-booked) and then re-synced
        // back in, so `sources` can be ["direct", "airbnb"] even though
        // there's no real Airbnb booking. Any presence of "direct" here
        // means it's already covered by the `direct` array above.
        if ((range.sources || []).includes("direct")) return;
        const source = (range.sources || [])[0];
        ota.push({
          id: `${range.start}_${unitId}_${source}`,
          unitId,
          source,
          checkIn: range.start,
          checkOut: range.end,
          nights: null,
          guestName: "",
          totalAmount: null,
          // Owner-blocked dates rather than a guest reservation (see
          // isOwnerBlock in lib/icalSync.js). Still reported, because the
          // unit genuinely isn't available then — but the caller must not
          // count it as that platform's booking or income.
          blocked: range.blocked === true
        });
      });
    });

    // The live calendar only shows what the feeds list right now: Airbnb
    // drops a reservation around check-in, and Booking.com/Lekkeslaap trim
    // the nights already passed off an in-progress stay. So stays come from
    // the permanent history (lib/bookingHistory.js), with the live calendar
    // only filling in anything history hasn't recorded yet. If history
    // can't be read, the live calendar is used on its own, as before.
    const recorded = await getRecordedStays(direct.map(b => ({ unitId: b.unitId, start: b.checkIn, end: b.checkOut }))).catch(err => {
      console.error("[admin] booking history unavailable:", err.message);
      return null;
    });
    if (recorded) {
      const live = ota.splice(0);
      const fromHistory = recorded.map(historyEntry);
      live.forEach(b => {
        const match = fromHistory.find(h => h.unitId === b.unitId && rangesOverlap(h.checkIn, h.checkOut, b.checkIn, b.checkOut));
        if (!match) return ota.push(b);
        // History lags the feed by up to one sync (e.g. a just-extended stay).
        if (b.checkOut > match.checkOut) match.checkOut = b.checkOut;
      });
      ota.push(...fromHistory);
    }

    // Joined Booking.com blocks the owner split on the Calendar or Board, and
    // guest names saved there. Without them the stats still load.
    const [splits, details] = await Promise.all([staySplitsCollection, stayDetailsCollection].map(c =>
      c.get().then(s => s.docs.map(d => d.data())).catch(err => {
        console.error("[admin] booking-stats extras failed:", err.message);
        return [];
      })));
    const separate = ota.flatMap(b =>
      withSplits([{ start: b.checkIn, end: b.checkOut, sources: [b.source], blocked: b.blocked }], { unitId: b.unitId, splits, details })
        .map(p => ({ ...b, id: `${p.start}_${b.unitId}_${b.source}`, checkIn: p.start, checkOut: p.end, guestName: p.guest ? p.guest.guestName : "" })));

    function historyEntry(s) {
      const source = (s.sources || [])[0];
      return {
        id: `${s.start}_${s.unitId}_${source}`,
        unitId: s.unitId,
        source,
        checkIn: s.start,
        checkOut: s.end,
        nights: null,
        guestName: "",
        totalAmount: null,
        blocked: s.blocked === true
      };
    }

    const bookings = [...direct, ...separate].sort((a, b) => (a.checkIn || "").localeCompare(b.checkIn || ""));
    res.json({ ok: true, bookings });
  } catch (err) {
    console.error("[admin] booking-stats failed:", err);
    res.status(500).json({ ok: false, error: "Could not load booking stats" });
  }
});

/**
 * Streams a proof-of-payment file straight from Cloud Storage through
 * the backend, rather than generating a Cloud Storage "signed URL" —
 * signed URLs need an extra IAM permission (signBlob) that Cloud Run's
 * default service account doesn't have by default, which is what was
 * causing "could not get file link" errors. Streaming it ourselves only
 * needs the read permission the service already has.
 */
async function streamProof(req, res, pathField) {
  try {
    const doc = await bookingsCollection.doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ ok: false, error: "Booking not found" });
    const booking = doc.data();
    const objectPath = booking[pathField];
    if (!objectPath) return res.status(404).json({ ok: false, error: "No proof of payment uploaded yet" });

    const file = bucket.file(objectPath);
    const [exists] = await file.exists();
    if (!exists) return res.status(404).json({ ok: false, error: "That file couldn't be found in storage — it may not have finished uploading." });

    const [meta] = await file.getMetadata();
    res.setHeader("Content-Type", meta.contentType || "application/octet-stream");
    res.setHeader("Content-Disposition", `inline; filename="${objectPath.split("/").pop()}"`);
    file.createReadStream()
      .on("error", err => {
        console.error("[admin] proof stream failed:", err);
        if (!res.headersSent) res.status(500).json({ ok: false, error: "Could not read that file from storage" });
      })
      .pipe(res);
  } catch (err) {
    console.error("[admin] proof download failed:", err);
    if (!res.headersSent) res.status(500).json({ ok: false, error: "Could not load that file" });
  }
}

// GET /api/admin/bookings/:id/proof  -> the deposit proof file
router.get("/admin/bookings/:id/proof", (req, res) => streamProof(req, res, "proofOfPaymentPath"));

// GET /api/admin/bookings/:id/balance-proof  -> the final-payment proof file
router.get("/admin/bookings/:id/balance-proof", (req, res) => streamProof(req, res, "balanceProofPath"));

// GET /api/admin/bookings/:id/invoice  -> the invoice PDF, generated fresh each time
router.get("/admin/bookings/:id/invoice", async (req, res) => {
  try {
    const doc = await bookingsCollection.doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ ok: false, error: "Not found" });
    const booking = doc.data();
    if (!["awaiting_payment", "submitted", "confirmed"].includes(booking.status)) {
      return res.status(409).json({ ok: false, error: "An invoice is only available once a booking has been approved." });
    }
    const buffer = await generateInvoice(booking, unitName(booking.unitId));
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="invoice-${booking.id.slice(0, 8)}.pdf"`);
    res.send(buffer);
  } catch (err) {
    console.error("[admin] invoice generation failed:", err);
    res.status(500).json({ ok: false, error: "Could not generate invoice" });
  }
});

// GET /api/admin/bookings/:id/invoice-link  -> { link } the guest can open
// without the admin token, for sending the invoice over WhatsApp.
router.get("/admin/bookings/:id/invoice-link", async (req, res) => {
  try {
    const doc = await bookingsCollection.doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ ok: false, error: "Not found" });
    const { frontendBaseUrl } = await getSettings();
    const base = frontendBaseUrl || `${req.protocol}://${req.get("host")}`;
    res.json({ ok: true, link: `${base}/i/${req.params.id}/${invoiceLinkKey(req.params.id)}` });
  } catch (err) {
    console.error("[admin] invoice link failed:", err);
    res.status(500).json({ ok: false, error: "Could not make an invoice link" });
  }
});

// -----------------------------------------------------------------
// MANUAL BOOKINGS — for a guest who booked directly over WhatsApp, by
// phone, or in person, so there's no request coming in through the
// site to approve. You capture their details here and the booking
// joins the normal flow from whichever payment stage it's already at.
//
// Deliberately reuses the existing statuses rather than inventing new
// ones: every downstream action (confirm, balance reminder, mark
// balance paid, invoice, calendar blocking, check-in reminder) then
// works on a manual booking exactly as it does on a guest's own.
// -----------------------------------------------------------------

// Which status a manual booking starts in, per stage picked on the form.
const MANUAL_STAGES = {
  // Dates held, deposit invoice emailed — the usual starting point.
  invoice_sent: { status: "awaiting_payment", balanceStatus: "unpaid" },
  // Deposit already settled; sits in "Ready to confirm" for your final say.
  deposit_paid: { status: "submitted", balanceStatus: "unpaid" },
  // Deposit settled and confirmed outright; balance still outstanding.
  confirmed: { status: "confirmed", balanceStatus: "unpaid" },
  // Guest paid the whole stay up front.
  paid_in_full: { status: "confirmed", balanceStatus: "paid" }
};

// POST /api/admin/bookings
// body: { unitId, checkIn, checkOut, guestName, email?, phone?, adults?,
//         children?, childrenAges?, hasPets?, petDetails?, arrivalTime?,
//         notes?, extras?, ratePerNight?, discount?, depositAmount?,
//         bookingChannel?, stage?, sendEmail?, force?, applyPromotions? }
router.post("/admin/bookings", async (req, res) => {
  try {
    const {
      unitId, checkIn, checkOut, guestName, email, phone,
      adults, children, childrenAges, hasPets, petDetails, arrivalTime, notes,
      extras: extrasBody, ratePerNight, discount, depositAmount,
      bookingChannel, stage, sendEmail, force, applyPromotions
    } = req.body;

    const { units: settingsUnits, extras, promotions } = await getSettings();
    const unit = settingsUnits.find(u => u.id === unitId);
    if (!unit) return res.status(400).json({ ok: false, error: "Unknown unit" });
    // Dates are compared as strings elsewhere in the system, so they
    // have to genuinely be YYYY-MM-DD — anything else would sail past a
    // ">=" comparison and then turn the night count into NaN.
    const isDate = d => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(d).getTime());
    if (!isDate(checkIn) || !isDate(checkOut) || checkIn >= checkOut) {
      return res.status(400).json({ ok: false, error: "Check-out must be a later date than check-in." });
    }
    if (!guestName || !guestName.trim()) {
      return res.status(400).json({ ok: false, error: "A guest name is required." });
    }

    // Email is optional here — a WhatsApp or phone guest often never
    // gives one. Without it the booking still works end to end; you
    // just download the invoice and send it to them yourself.
    const cleanEmail = (email || "").trim();
    if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ ok: false, error: "That email address doesn't look right — check it, or leave it blank." });
    }

    const stageKey = MANUAL_STAGES[stage] ? stage : "invoice_sent";
    const { status, balanceStatus } = MANUAL_STAGES[stageKey];

    // Same conflict check the guest flow does, for the same reason —
    // except you can knowingly override it (`force`), e.g. when the
    // dates show as blocked by this very booking already sitting on an
    // Airbnb calendar you're now recording directly.
    if (!force) {
      const availDoc = await availabilityCollection.doc(unitId).get();
      const busyRanges = availDoc.exists ? availDoc.data().busyRanges || [] : [];
      const own = await ownHoldClash(unitId, checkIn, checkOut, null);
      if (own) {
        return res.status(409).json({
          ok: false,
          conflict: true,
          error: `${unit.name} is already booked ${own.checkIn} → ${own.checkOut} (${own.guestName}, direct).`
        });
      }
      const clash = busyRanges.find(r => rangesOverlap(checkIn, checkOut, r.start, r.end));
      if (clash) {
        return res.status(409).json({
          ok: false,
          conflict: true,
          error: `${unit.name} is already booked ${clash.start} → ${clash.end}${(clash.sources || []).length ? ` (${clash.sources.join(", ")})` : ""}.`
        });
      }
    }

    const nights = nightsBetween(checkIn, checkOut);
    const selectedExtras = Array.isArray(extrasBody) ? extrasBody : [];
    // The website's long-stay discount / running special, worked out on the
    // rate this booking actually uses (a negotiated rate included). On by
    // default; the form's "Apply website discounts" box switches it off.
    const rateGiven = ratePerNight !== undefined && ratePerNight !== null && String(ratePerNight).trim() !== "";
    const rateUsed = rateGiven && Number.isFinite(Number(ratePerNight)) && Number(ratePerNight) >= 0 ? Number(ratePerNight) : unit.pricePerNight;
    const promo = applyPromotions === false ? null : bestDiscount({ unitId, checkIn, nights, rate: rateUsed, promotions });
    const pricing = calculateTotal(unit, nights, selectedExtras, extras, { ratePerNight, discount, depositAmount, promo });

    const now = new Date().toISOString();
    const bookingId = uuidv4();
    const booking = {
      id: bookingId,
      unitId,
      checkIn,
      checkOut,
      nights,
      guestName: guestName.trim(),
      email: cleanEmail,
      phone: (phone || "").trim(),
      adults: Math.max(1, Number(adults) || 1),
      children: Math.max(0, Number(children) || 0),
      childrenAges: childrenAges || "",
      hasPets: !!hasPets,
      petDetails: petDetails || "",
      arrivalTime: arrivalTime || "",
      notes: notes || "",
      extras: selectedExtras,
      lineItems: pricing.lineItems,
      totalAmount: pricing.total,
      depositAmount: pricing.depositAmount,
      balanceAmount: pricing.balanceAmount,
      ratePerNight: pricing.ratePerNight,
      discount: pricing.discount,
      proofOfPaymentPath: null,
      balanceProofPath: null,
      balanceStatus,
      status,
      // Flags the record as owner-captured: shows a badge in the
      // dashboard, and keeps it out of the 24-hour auto-expiry sweep
      // (see routes/reminders.js) — you're already in direct contact
      // with this guest, so an automated "your request expired" email
      // would be both wrong and alarming.
      manual: true,
      bookingChannel: bookingChannel || "",
      createdBy: "admin",
      createdAt: now,
      approvedAt: now
    };
    if (status === "submitted" || status === "confirmed") {
      booking.proofUploadedAt = now;
      booking.depositManuallyMarked = true;
    }
    if (status === "confirmed") booking.decidedAt = now;
    if (balanceStatus === "paid") booking.balancePaidAt = now;

    await bookingsCollection.doc(bookingId).set(booking);

    // Every stage above holds the dates, so block them right away
    // instead of waiting up to 5 minutes for the next scheduled sync.
    syncUnitAndSave(unitId).catch(err => console.error("[admin] immediate sync after manual booking failed:", err));

    // "Deposit already paid" sends nothing on purpose — that booking is
    // waiting on YOUR confirmation, and the Confirm button is what
    // sends the guest their confirmation email.
    const willEmail = sendEmail !== false && !!cleanEmail && stageKey !== "deposit_paid";
    if (willEmail) {
      const uName = unit.name;
      const send = {
        invoice_sent: buf => notifyGuestManualBooking(booking, uName, buf),
        confirmed: buf => notifyGuestConfirmed(booking, uName, buf),
        paid_in_full: buf => notifyGuestPaidInFull(booking, uName, buf)
      }[stageKey];
      generateInvoice(booking, uName).then(send).catch(logEmailFail("manual booking"));
    }

    res.json({
      ok: true,
      bookingId,
      totalAmount: pricing.total,
      depositAmount: pricing.depositAmount,
      balanceAmount: pricing.balanceAmount,
      emailed: willEmail
    });
  } catch (err) {
    console.error("[admin] manual booking failed:", err);
    res.status(500).json({ ok: false, error: "Could not create that booking" });
  }
});

// POST /api/admin/bookings/:id/send-invoice
// Emails the guest the invoice as it stands right now — the deposit
// request, the confirmation invoice, or the paid-in-full receipt,
// whichever matches the booking's current stage. Unlike the automatic
// emails this one is awaited and reports back whether it actually
// sent, since you clicked it expecting something to leave.
router.post("/admin/bookings/:id/send-invoice", async (req, res) => {
  try {
    const doc = await bookingsCollection.doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ ok: false, error: "Not found" });
    const booking = doc.data();
    if (!booking.email) {
      return res.status(400).json({ ok: false, error: "This booking has no email address on file. Use \"Download invoice\" and send the PDF to the guest yourself." });
    }

    const uName = unitName(booking.unitId);
    let send;
    if (booking.status === "awaiting_payment") {
      send = buf => booking.manual ? notifyGuestManualBooking(booking, uName, buf) : notifyGuestApproved(booking, uName, buf);
    } else if (booking.status === "confirmed") {
      send = booking.balanceStatus === "paid"
        ? buf => notifyGuestPaidInFull(booking, uName, buf)
        : buf => notifyGuestConfirmed(booking, uName, buf);
    } else {
      return res.status(409).json({
        ok: false,
        error: `This booking is "${booking.status}" — there's no invoice email for that stage. Confirm it first, or download the invoice and send it yourself.`
      });
    }

    const result = await send(await generateInvoice(booking, uName));
    res.json({ ok: true, sent: result.sent, reason: result.reason || null });
  } catch (err) {
    console.error("[admin] send invoice failed:", err);
    res.status(500).json({ ok: false, error: "Could not send that invoice" });
  }
});

// -----------------------------------------------------------------
// STAGE 1 — approve or decline the initial request, before any
// payment happens. Approving re-checks live availability first, so a
// sync gap (e.g. a same-day Airbnb booking that hasn't synced yet)
// gets caught here instead of double-booking a unit.
// -----------------------------------------------------------------

// Another of our own bookings already holding (part of) these dates. Read
// from the bookings themselves, so two approvals a few seconds apart can't
// both pass before the calendar has been re-synced.
async function ownHoldClash(unitId, checkIn, checkOut, excludeId) {
  const snap = await bookingsCollection
    .where("unitId", "==", unitId)
    .where("status", "in", ["awaiting_payment", "submitted", "confirmed"])
    .get();
  return snap.docs.map(d => d.data())
    .find(b => b.id !== excludeId && rangesOverlap(checkIn, checkOut, b.checkIn, b.checkOut)) || null;
}

// POST /api/admin/bookings/:id/approve
router.post("/admin/bookings/:id/approve", async (req, res) => {
  try {
    const ref = bookingsCollection.doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ ok: false, error: "Not found" });
    const booking = doc.data();
    if (booking.status !== "requested") {
      return res.status(409).json({ ok: false, error: `This booking is already "${booking.status}", not awaiting approval.` });
    }

    // Re-check against the latest synced availability — this is the
    // moment that catches a sync problem before the guest ever pays.
    const availDoc = await availabilityCollection.doc(booking.unitId).get();
    const busyRanges = availDoc.exists ? availDoc.data().busyRanges || [] : [];
    const conflict = busyRanges.some(r => rangesOverlap(booking.checkIn, booking.checkOut, r.start, r.end));
    const clash = await ownHoldClash(booking.unitId, booking.checkIn, booking.checkOut, booking.id);
    if (clash) {
      return res.status(409).json({
        ok: false,
        error: `${clash.guestName}'s booking already holds ${clash.checkIn} → ${clash.checkOut} in this unit. Decline this request, or cancel the other booking first.`
      });
    }
    if (conflict) {
      return res.status(409).json({
        ok: false,
        error: "These dates now show as booked elsewhere (likely a sync update since the request came in). Decline this request and ask the guest to pick different dates."
      });
    }

    await ref.update({ status: "awaiting_payment", approvedAt: new Date().toISOString() });
    // Approving is what actually blocks the dates — re-sync this unit's
    // availability right away so the calendar reflects it immediately,
    // instead of waiting up to 5 minutes for the next scheduled sync.
    syncUnitAndSave(booking.unitId).catch(err => console.error("[admin] immediate sync after approve failed:", err));
    const uName = unitName(booking.unitId);
    generateInvoice({ ...booking, status: "awaiting_payment" }, uName)
      .then(invoiceBuffer => notifyGuestApproved(booking, uName, invoiceBuffer))
      .catch(logEmailFail("approve"));
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin] approve failed:", err);
    res.status(500).json({ ok: false, error: "Could not approve booking" });
  }
});

// POST /api/admin/bookings/:id/mark-deposit-received
// For when payment was confirmed some other way (bank statement,
// WhatsApp, cash) and there's no proof-of-payment file to wait for.
// Skips straight to "submitted" — the same state a guest's own proof
// upload would put it in — so it shows up ready for final confirmation.
router.post("/admin/bookings/:id/mark-deposit-received", async (req, res) => {
  try {
    const ref = bookingsCollection.doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ ok: false, error: "Not found" });
    const booking = doc.data();
    if (booking.status !== "awaiting_payment") {
      return res.status(409).json({ ok: false, error: `This booking is "${booking.status}" — only bookings awaiting a deposit can be marked this way.` });
    }

    await ref.update({ status: "submitted", proofUploadedAt: new Date().toISOString(), depositManuallyMarked: true });
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin] mark-deposit-received failed:", err);
    res.status(500).json({ ok: false, error: "Could not mark deposit as received" });
  }
});

// POST /api/admin/bookings/:id/decline   body: { reason? }
router.post("/admin/bookings/:id/decline", async (req, res) => {
  try {
    const ref = bookingsCollection.doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ ok: false, error: "Not found" });
    const booking = doc.data();
    if (booking.status !== "requested" && booking.status !== "awaiting_payment") {
      return res.status(409).json({ ok: false, error: `This booking is "${booking.status}" — decline is only for requests that haven't been confirmed yet.` });
    }

    await ref.update({ status: "rejected", decidedAt: new Date().toISOString(), declineReason: req.body.reason || "" });
    // If this was already "awaiting_payment", it was holding the dates —
    // release them immediately rather than waiting for the next sync.
    syncUnitAndSave(booking.unitId).catch(err => console.error("[admin] immediate sync after decline failed:", err));
    notifyGuestDeclined(booking, unitName(booking.unitId), req.body.reason).catch(logEmailFail("decline"));
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin] decline failed:", err);
    res.status(500).json({ ok: false, error: "Could not decline booking" });
  }
});

// -----------------------------------------------------------------
// STAGE 2 — final confirm/reject, after the guest has uploaded DEPOSIT
// proof of payment. Confirming is what actually blocks the dates on
// the calendar (via the "confirmed" status feeding into /api/sync),
// and starts the balance (final 50%) tracking.
// -----------------------------------------------------------------

// POST /api/admin/bookings/:id/confirm
router.post("/admin/bookings/:id/confirm", async (req, res) => {
  try {
    const ref = bookingsCollection.doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ ok: false, error: "Not found" });
    const booking = doc.data();
    if (booking.status !== "submitted") {
      return res.status(409).json({ ok: false, error: `This booking is "${booking.status}" — deposit proof of payment hasn't been uploaded yet.` });
    }

    await ref.update({ status: "confirmed", decidedAt: new Date().toISOString(), balanceStatus: booking.balanceStatus || "unpaid" });
    // Note: the dates block as soon as the next /api/sync run picks up
    // this "confirmed" status (every 5 minutes) — or trigger /api/sync
    // manually for it to take effect immediately.
    const uName = unitName(booking.unitId);
    generateInvoice({ ...booking, status: "confirmed" }, uName)
      .then(invoiceBuffer => notifyGuestConfirmed(booking, uName, invoiceBuffer))
      .catch(logEmailFail("confirm"));
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin] confirm failed:", err);
    res.status(500).json({ ok: false, error: "Could not confirm booking" });
  }
});

// POST /api/admin/bookings/:id/reject   body: { reason? }
router.post("/admin/bookings/:id/reject", async (req, res) => {
  try {
    const ref = bookingsCollection.doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ ok: false, error: "Not found" });
    const booking = doc.data();
    if (booking.status !== "submitted") {
      return res.status(409).json({ ok: false, error: `This booking is "${booking.status}" — reject is only for bookings awaiting final confirmation.` });
    }

    await ref.update({ status: "rejected", decidedAt: new Date().toISOString(), declineReason: req.body.reason || "" });
    // This booking was "submitted" — i.e. still holding its dates —
    // release them immediately rather than waiting for the next sync.
    syncUnitAndSave(booking.unitId).catch(err => console.error("[admin] immediate sync after reject failed:", err));
    notifyGuestDeclined(booking, unitName(booking.unitId), req.body.reason).catch(logEmailFail("reject"));
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin] reject failed:", err);
    res.status(500).json({ ok: false, error: "Could not reject booking" });
  }
});

// -----------------------------------------------------------------
// STAGE 3 — the balance (final 50%), due before check-in. You can
// manually mark it paid (e.g. confirmed by phone/cash) or send the
// guest a reminder email with the same upload link.
// -----------------------------------------------------------------

// POST /api/admin/bookings/:id/balance/remind
router.post("/admin/bookings/:id/balance/remind", async (req, res) => {
  try {
    const doc = await bookingsCollection.doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ ok: false, error: "Not found" });
    const booking = doc.data();
    if (booking.status !== "confirmed") {
      return res.status(409).json({ ok: false, error: "This booking isn't confirmed yet." });
    }
    await notifyGuestBalanceDue(booking, unitName(booking.unitId));
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin] balance reminder failed:", err);
    res.status(500).json({ ok: false, error: "Could not send the reminder email" });
  }
});

// POST /api/admin/bookings/:id/balance/mark-paid
router.post("/admin/bookings/:id/balance/mark-paid", async (req, res) => {
  try {
    const ref = bookingsCollection.doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ ok: false, error: "Not found" });
    const booking = doc.data();
    if (booking.status !== "confirmed") {
      return res.status(409).json({ ok: false, error: "This booking isn't confirmed yet — there's no balance to mark paid." });
    }
    await ref.update({ balanceStatus: "paid", balancePaidAt: new Date().toISOString() });
    const uName = unitName(booking.unitId);
    generateInvoice({ ...booking, balanceStatus: "paid" }, uName)
      .then(invoiceBuffer => notifyGuestPaidInFull(booking, uName, invoiceBuffer))
      .catch(logEmailFail("balance-paid"));
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin] mark balance paid failed:", err);
    res.status(500).json({ ok: false, error: "Could not update the balance status" });
  }
});

// DELETE /api/admin/bookings/:id
// For cleaning up test bookings or ones you never want to see again —
// this only removes the record itself, no emails are sent.
router.delete("/admin/bookings/:id", async (req, res) => {
  try {
    const ref = bookingsCollection.doc(req.params.id);
    const doc = await ref.get();
    const booking = doc.exists ? doc.data() : null;
    await ref.delete();
    // If this booking was holding dates (awaiting_payment/submitted/
    // confirmed), releasing them immediately avoids a stale block
    // sitting there until the next scheduled sync.
    if (booking) syncUnitAndSave(booking.unitId).catch(err => console.error("[admin] immediate sync after delete failed:", err));
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin] delete booking failed:", err);
    res.status(500).json({ ok: false, error: "Could not delete that booking" });
  }
});

// -----------------------------------------------------------------
// Calendar view — every unit's busy ranges with source/guest detail,
// so you can see WHY a day is blocked and WHO it's for, plus any
// manual unblocks currently in effect.
// -----------------------------------------------------------------

// GET /api/admin/calendar
router.get("/admin/calendar", async (req, res) => {
  try {
    const availSnap = await availabilityCollection.get();
    const overridesSnap = await overridesCollection.get();
    // Extras for display: if they can't be read, the calendar still loads.
    const [splits, details] = await Promise.all([staySplitsCollection, stayDetailsCollection].map(c =>
      c.get().then(s => s.docs.map(d => ({ id: d.id, ...d.data() }))).catch(err => {
        console.error("[admin] calendar extras failed:", err.message);
        return [];
      })));
    const overridesByUnit = {};
    overridesSnap.forEach(doc => {
      const o = { id: doc.id, ...doc.data() };
      (overridesByUnit[o.unitId] = overridesByUnit[o.unitId] || []).push(o);
    });

    const unitsOut = units.map(u => {
      const avail = availSnap.docs.find(d => d.id === u.id);
      return {
        unitId: u.id,
        unitName: u.name,
        busyRanges: avail ? avail.data().busyRanges || [] : [],
        // the same dates with blocks shared by platforms taken apart, for display
        calendarRanges: avail ? withSplits(calendarRanges(avail.data().busyRanges || [], avail.data().feedRanges || []), { unitId: u.id, splits, details }) : [],
        lastSyncedAt: avail ? avail.data().lastSyncedAt : null,
        feedHealth: avail ? avail.data().feedHealth || {} : {},
        overrides: overridesByUnit[u.id] || []
      };
    });
    res.json({ ok: true, units: unitsOut });
  } catch (err) {
    console.error("[admin] calendar failed:", err);
    res.status(500).json({ ok: false, error: "Could not load calendar" });
  }
});

// POST /api/admin/overrides   body: { unitId, start, end, reason }
// Manually unblocks a date range (e.g. a cancelled booking, or a stale
// sync). Takes effect immediately on the stored availability, and
// survives future syncs because /api/sync re-applies all overrides
// every run.
router.post("/admin/overrides", async (req, res) => {
  try {
    const { unitId, start, end, reason } = req.body;
    if (!units.find(u => u.id === unitId)) return res.status(400).json({ ok: false, error: "Unknown unit" });
    if (!start || !end || start >= end) return res.status(400).json({ ok: false, error: "Invalid date range" });

    const id = uuidv4();
    await overridesCollection.doc(id).set({ id, unitId, start, end, reason: reason || "", createdAt: new Date().toISOString() });

    // Apply immediately rather than waiting for the next sync run.
    const availDoc = await availabilityCollection.doc(unitId).get();
    if (availDoc.exists) {
      const data = availDoc.data();
      data.busyRanges = subtractRanges(data.busyRanges || [], [{ start, end }]);
      await availabilityCollection.doc(unitId).set(data);
    }

    res.json({ ok: true, id });
  } catch (err) {
    console.error("[admin] create override failed:", err);
    res.status(500).json({ ok: false, error: "Could not unblock those dates" });
  }
});

// DELETE /api/admin/overrides/:id
// Removes a manual unblock — the range goes back to whatever the next
// sync determines (blocked again if the source booking is still there).
router.delete("/admin/overrides/:id", async (req, res) => {
  try {
    await overridesCollection.doc(req.params.id).delete();
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin] delete override failed:", err);
    res.status(500).json({ ok: false, error: "Could not remove override" });
  }
});

// -----------------------------------------------------------------
// Settings — pricing, extras, bank details, and the notification
// email, editable from the admin dashboard's Settings tab. Unit names
// and iCal source links stay fixed in the codebase; everything here is
// stored in Firestore and takes effect immediately, no redeploy needed.
// -----------------------------------------------------------------

// GET /api/admin/settings
router.get("/admin/settings", async (req, res) => {
  try {
    const settings = await getSettings();
    // defaultEmailTemplates lets the dashboard show the ACTUAL current
    // wording pre-filled in each email template field (rather than a
    // blank box) even when nothing's been customized yet.
    res.json({ ok: true, settings: { ...settings, defaultEmailTemplates: DEFAULT_EMAIL_TEMPLATES } });
  } catch (err) {
    console.error("[admin] get settings failed:", err);
    res.status(500).json({ ok: false, error: "Could not load settings" });
  }
});

// POST /api/admin/settings
// body: { units: [{id, pricePerNight, description, beds, bathrooms, amenities, photo}],
//         extras: [{id, label, description, price, type, max}], bankDetails, ownerNotificationEmail }
router.post("/admin/settings", async (req, res) => {
  try {
    const { units: unitsBody, extras, bankDetails, ownerNotificationEmail, emailTemplates } = req.body;
    if (unitsBody && !Array.isArray(unitsBody)) return res.status(400).json({ ok: false, error: "units must be a list" });
    if (extras && !Array.isArray(extras)) return res.status(400).json({ ok: false, error: "extras must be a list" });
    if (emailTemplates && (typeof emailTemplates !== "object" || Array.isArray(emailTemplates))) {
      return res.status(400).json({ ok: false, error: "emailTemplates must be an object" });
    }
    await saveSettings({ units: unitsBody, extras, bankDetails, ownerNotificationEmail, emailTemplates });
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin] save settings failed:", err);
    res.status(500).json({ ok: false, error: "Could not save settings" });
  }
});

// POST /api/admin/promotions   body: { promotions: { longStay: {enabled, tiers:[{nights, percent}]}, specials: [...] } }
// Saved on its own so it can't touch the rest of the settings.
router.post("/admin/promotions", async (req, res) => {
  try {
    const { promotions } = req.body;
    if (!promotions || typeof promotions !== "object") return res.status(400).json({ ok: false, error: "promotions is required" });
    await saveSettings({ promotions });
    const { promotions: saved } = await getSettings();
    res.json({ ok: true, promotions: saved });
  } catch (err) {
    console.error("[admin] save promotions failed:", err);
    res.status(500).json({ ok: false, error: "Could not save discounts and specials" });
  }
});

// Blocked guests: their email / phone can't send website booking requests.
// GET    /api/admin/blocklist
// POST   /api/admin/blocklist        body: { name?, email?, phone?, reason?, bookingId? }
// DELETE /api/admin/blocklist/:id
router.get("/admin/blocklist", async (req, res) => {
  try {
    res.json({ ok: true, entries: await getBlocklist() });
  } catch (err) {
    console.error("[admin] load blocklist failed:", err);
    res.status(500).json({ ok: false, error: "Could not load blocked guests" });
  }
});

router.post("/admin/blocklist", async (req, res) => {
  try {
    const entry = await addBlock(req.body || {});
    res.json({ ok: true, entry });
  } catch (err) {
    if (/email address or a phone/.test(err.message)) return res.status(400).json({ ok: false, error: err.message });
    console.error("[admin] block guest failed:", err);
    res.status(500).json({ ok: false, error: "Could not block that guest" });
  }
});

router.delete("/admin/blocklist/:id", async (req, res) => {
  try {
    if (!(await removeBlock(req.params.id))) return res.status(404).json({ ok: false, error: "That guest isn't blocked" });
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin] unblock guest failed:", err);
    res.status(500).json({ ok: false, error: "Could not unblock that guest" });
  }
});

// POST /api/admin/test-email   body: { to? } — defaults to the current
// ownerNotificationEmail. Use this to verify email delivery directly,
// without needing to submit a real booking.
router.post("/admin/test-email", async (req, res) => {
  try {
    const { ownerNotificationEmail } = await getSettings();
    const to = req.body.to || ownerNotificationEmail;
    const result = await sendTestEmail(to);
    if (result.sent) res.json({ ok: true, to });
    else res.status(500).json({ ok: false, error: result.reason || "Email could not be sent — check EMAIL_USER / EMAIL_APP_PASSWORD are set on Cloud Run.", to });
  } catch (err) {
    console.error("[admin] test email failed:", err);
    res.status(500).json({ ok: false, error: "Could not send test email" });
  }
});

// -----------------------------------------------------------------
// Website content — About text and unit photo galleries for the
// marketing site, editable from the admin dashboard's Website tab.
// Photos upload straight to a public Cloud Storage bucket so the
// public site pages load them directly and fast, no backend involved
// per page view.
// -----------------------------------------------------------------

// After any successful change here, tell Bing the public pages changed
// (lib/indexnow.js). The reply waits for that ping (at most 4 s) because
// Cloud Run may pause the instance as soon as the response has gone.
router.use("/admin/site-content", (req, res, next) => {
  if (req.method === "GET") return next();
  const send = res.json.bind(res);
  res.json = body => {
    if (!body || body.ok !== true) return send(body);
    notifyIndexNow().finally(() => send(body));
    return res;
  };
  next();
});

// POST /api/admin/site-content/about   body: { aboutParagraphs: [string, string] }
router.post("/admin/site-content/about", async (req, res) => {
  try {
    const { aboutParagraphs } = req.body;
    if (!Array.isArray(aboutParagraphs)) return res.status(400).json({ ok: false, error: "aboutParagraphs must be a list" });
    await saveAboutParagraphs(aboutParagraphs);
    res.json({ ok: true });
  } catch (err) {
    console.error("[admin] save about text failed:", err);
    res.status(500).json({ ok: false, error: "Could not save About text" });
  }
});

// POST /api/admin/site-content/pet-captions   body: { petCaptions: [c1, c2, c3] }
router.post("/admin/site-content/pet-captions", async (req, res) => {
  try {
    const { petCaptions } = req.body;
    if (!Array.isArray(petCaptions)) return res.status(400).json({ ok: false, error: "petCaptions must be a list" });
    res.json({ ok: true, petCaptions: await savePetCaptions(petCaptions) });
  } catch (err) {
    console.error("[admin] save pet captions failed:", err);
    res.status(500).json({ ok: false, error: "Could not save captions" });
  }
});

// POST /api/admin/site-content/photos   multipart/form-data: gallery ('unit1'|'unit2'|'wildlife'), section (optional, unit1/unit2 only), file "photo"
router.post("/admin/site-content/photos", photoUpload.single("photo"), async (req, res) => {
  try {
    const { gallery, section } = req.body;
    if (!GALLERY_IDS.includes(gallery)) return res.status(400).json({ ok: false, error: `gallery must be one of: ${GALLERY_IDS.join(", ")}` });
    if (!req.file) return res.status(400).json({ ok: false, error: "No photo attached" });

    const objectPath = `gallery-photos/${gallery}/${uuidv4()}.jpg`;
    const compressed = await compressPhoto(req.file.buffer);
    await siteAssetsBucket.file(objectPath).save(compressed, {
      contentType: "image/jpeg",
      metadata: { cacheControl: IMMUTABLE }
    });
    // The grid tile. Best-effort: without it the page falls back to the
    // full photo, so a failure here shouldn't fail the upload.
    try {
      await saveThumbnail(siteAssetsBucket, objectPath, compressed);
    } catch (err) {
      console.error("[admin] thumbnail failed for", objectPath, "-", err.message);
    }
    const publicUrl = `https://storage.googleapis.com/${siteAssetsBucket.name}/${objectPath}`;
    const updated = await addGalleryPhoto(gallery, publicUrl, section);
    res.json({ ok: true, url: publicUrl, gallery: updated });
  } catch (err) {
    console.error("[admin] photo upload failed:", err);
    res.status(500).json({ ok: false, error: "Could not upload photo — check the site-assets bucket exists and allows public objects." });
  }
});

// DELETE /api/admin/site-content/photos   body: { gallery, identifier }
// identifier is a photo id for unit1/unit2, or the raw url for wildlife.
router.delete("/admin/site-content/photos", async (req, res) => {
  try {
    const { gallery, identifier } = req.body;
    if (!GALLERY_IDS.includes(gallery)) return res.status(400).json({ ok: false, error: `gallery must be one of: ${GALLERY_IDS.join(", ")}` });
    if (!identifier) return res.status(400).json({ ok: false, error: "identifier is required" });
    const updated = await removeGalleryPhoto(gallery, identifier);
    res.json({ ok: true, gallery: updated });
  } catch (err) {
    console.error("[admin] photo remove failed:", err);
    res.status(500).json({ ok: false, error: "Could not remove photo" });
  }
});

// POST /api/admin/site-content/photos/caption   body: { gallery: 'pets', photoId, caption }
router.post("/admin/site-content/photos/caption", async (req, res) => {
  try {
    const { gallery, photoId, caption } = req.body;
    if (!CAPTIONED_GALLERY_IDS.includes(gallery)) return res.status(400).json({ ok: false, error: "Captions are only available for the pet photos" });
    if (!photoId) return res.status(400).json({ ok: false, error: "photoId is required" });
    const updated = await setPhotoCaption(gallery, photoId, caption);
    res.json({ ok: true, gallery: updated });
  } catch (err) {
    console.error("[admin] set caption failed:", err);
    res.status(err.userMessage ? 400 : 500).json({ ok: false, error: err.userMessage || "Could not save the caption" });
  }
});

// POST /api/admin/site-content/photos/move   body: { gallery, photoId, direction: 'up'|'down' }
router.post("/admin/site-content/photos/move", async (req, res) => {
  try {
    const { gallery, photoId, direction } = req.body;
    if (!SECTIONED_GALLERY_IDS.includes(gallery)) return res.status(400).json({ ok: false, error: "Reordering is only available for unit1/unit2 galleries" });
    if (!["up", "down"].includes(direction)) return res.status(400).json({ ok: false, error: "direction must be up or down" });
    const updated = await movePhoto(gallery, photoId, direction);
    res.json({ ok: true, gallery: updated });
  } catch (err) {
    console.error("[admin] photo move failed:", err);
    res.status(500).json({ ok: false, error: "Could not reorder photo" });
  }
});

// POST /api/admin/site-content/photos/reorder   body: { gallery, order: [{ key, section? }] }
// Drag-and-drop in the dashboard sends the whole new order of one gallery at once.
router.post("/admin/site-content/photos/reorder", async (req, res) => {
  try {
    const { gallery, order } = req.body;
    if (!GALLERY_IDS.includes(gallery)) return res.status(400).json({ ok: false, error: `gallery must be one of: ${GALLERY_IDS.join(", ")}` });
    if (!Array.isArray(order)) return res.status(400).json({ ok: false, error: "order must be a list" });
    const updated = await reorderGallery(gallery, order);
    res.json({ ok: true, gallery: updated });
  } catch (err) {
    console.error("[admin] photo reorder failed:", err);
    res.status(err.userMessage ? 400 : 500).json({ ok: false, error: err.userMessage || "Could not save the new photo order" });
  }
});

// POST /api/admin/site-content/photos/section   body: { gallery, photoId, section }
router.post("/admin/site-content/photos/section", async (req, res) => {
  try {
    const { gallery, photoId, section } = req.body;
    if (!SECTIONED_GALLERY_IDS.includes(gallery)) return res.status(400).json({ ok: false, error: "Sections are only available for unit1/unit2 galleries" });
    if (!section) return res.status(400).json({ ok: false, error: "section is required" });
    const updated = await setPhotoSection(gallery, photoId, section);
    res.json({ ok: true, gallery: updated });
  } catch (err) {
    console.error("[admin] set photo section failed:", err);
    res.status(500).json({ ok: false, error: "Could not update the photo's section" });
  }
});

// POST /api/admin/site-content/sections   body: { unitId, name }
router.post("/admin/site-content/sections", async (req, res) => {
  try {
    const { unitId, name } = req.body;
    if (!SECTIONED_GALLERY_IDS.includes(unitId)) return res.status(400).json({ ok: false, error: "Sections are only available for unit1/unit2" });
    if (!name || !name.trim()) return res.status(400).json({ ok: false, error: "A section name is required" });
    const sections = await addGallerySection(unitId, name.trim());
    res.json({ ok: true, sections });
  } catch (err) {
    console.error("[admin] add section failed:", err);
    res.status(500).json({ ok: false, error: "Could not add section" });
  }
});

// PUT /api/admin/site-content/sections   body: { unitId, oldName, newName }
router.put("/admin/site-content/sections", async (req, res) => {
  try {
    const { unitId, oldName, newName } = req.body;
    if (!SECTIONED_GALLERY_IDS.includes(unitId)) return res.status(400).json({ ok: false, error: "Sections are only available for unit1/unit2" });
    if (!newName || !newName.trim()) return res.status(400).json({ ok: false, error: "A new name is required" });
    const existing = await getSiteContent();
    if (!(existing.gallerySections[unitId] || []).includes(oldName)) {
      return res.status(404).json({ ok: false, error: `"${oldName}" isn't a current section — nothing to rename.` });
    }
    const result = await renameGallerySection(unitId, oldName, newName.trim());
    res.json({ ok: true, sections: result.sections, gallery: result.photos });
  } catch (err) {
    console.error("[admin] rename section failed:", err);
    res.status(500).json({ ok: false, error: "Could not rename section" });
  }
});

// DELETE /api/admin/site-content/sections   body: { unitId, name }
// POST /api/admin/site-content/feature-text   body: { featureHeading, featureCaptions: [c1, c2, c3] }
router.post("/admin/site-content/feature-text", async (req, res) => {
  try {
    const { featureHeading, featureCaptions } = req.body;
    if (!Array.isArray(featureCaptions)) return res.status(400).json({ ok: false, error: "featureCaptions must be a list" });
    res.json({ ok: true, ...(await saveFeatureText(featureHeading, featureCaptions)) });
  } catch (err) {
    console.error("[admin] save feature text failed:", err);
    res.status(500).json({ ok: false, error: "Could not save the featured photo text" });
  }
});

router.delete("/admin/site-content/sections", async (req, res) => {
  try {
    const { unitId, name } = req.body;
    if (!SECTIONED_GALLERY_IDS.includes(unitId)) return res.status(400).json({ ok: false, error: "Sections are only available for unit1/unit2" });
    if (!name) return res.status(400).json({ ok: false, error: "name is required" });
    const result = await removeGallerySection(unitId, name);
    res.json({ ok: true, sections: result.sections, gallery: result.photos });
  } catch (err) {
    console.error("[admin] remove section failed:", err);
    res.status(500).json({ ok: false, error: "Could not remove section" });
  }
});

// POST /api/admin/site-content/hero-photo   multipart/form-data: slot ('homeTop'|'homeSecond'), file "photo"
// A single-slot replace, not a gallery add — uploading here REPLACES
// that specific named photo on the Home page.
const FEATURE_SLOTS = ["featurePhoto1", "featurePhoto2", "featurePhoto3"];
const HERO_SLOTS = ["homeTop", "homeSecond", "aboutPhoto", "petPhoto1", "petPhoto2", "petPhoto3", ...FEATURE_SLOTS];
router.post("/admin/site-content/hero-photo", photoUpload.single("photo"), async (req, res) => {
  try {
    const { slot } = req.body;
    if (!HERO_SLOTS.includes(slot)) return res.status(400).json({ ok: false, error: `slot must be one of: ${HERO_SLOTS.join(", ")}` });
    if (!req.file) return res.status(400).json({ ok: false, error: "No photo attached" });

    const objectPath = `hero-photos/${slot}/${uuidv4()}.jpg`;
    const compressed = await compressPhoto(req.file.buffer);
    await siteAssetsBucket.file(objectPath).save(compressed, { contentType: "image/jpeg", metadata: { cacheControl: IMMUTABLE } });
    // Phone/desktop WebP copies. Best-effort like the gallery thumbnails:
    // without them the page falls back to the JPEG.
    try {
      await saveHeroVariants(siteAssetsBucket, objectPath, compressed);
    } catch (err) {
      console.error("[admin] hero variants failed for", objectPath, "-", err.message);
    }
    const publicUrl = `https://storage.googleapis.com/${siteAssetsBucket.name}/${objectPath}`;
    const heroPhotos = await setHeroPhoto(slot, publicUrl);
    res.json({ ok: true, url: publicUrl, heroPhotos });
  } catch (err) {
    console.error("[admin] hero photo upload failed:", err);
    res.status(500).json({ ok: false, error: "Could not upload photo" });
  }
});

// DELETE /api/admin/site-content/hero-photo   body: { slot }
// Empties a featured-photo spot (the other named photos can only be replaced, never left empty).
router.delete("/admin/site-content/hero-photo", async (req, res) => {
  try {
    const { slot } = req.body;
    if (!FEATURE_SLOTS.includes(slot)) return res.status(400).json({ ok: false, error: `Only these photos can be removed: ${FEATURE_SLOTS.join(", ")}` });
    const heroPhotos = await setHeroPhoto(slot, "");
    res.json({ ok: true, heroPhotos });
  } catch (err) {
    console.error("[admin] remove feature photo failed:", err);
    res.status(500).json({ ok: false, error: "Could not remove the photo" });
  }
});

// POST /api/admin/site-content/hero-focus   body: { slot, x, y }   x/y in % (0-100)
// Which part of a named photo stays in view when the website crops it.
router.post("/admin/site-content/hero-focus", async (req, res) => {
  try {
    const { slot, x, y } = req.body;
    if (!HERO_SLOTS.includes(slot)) return res.status(400).json({ ok: false, error: `slot must be one of: ${HERO_SLOTS.join(", ")}` });
    if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) return res.status(400).json({ ok: false, error: "x and y must be numbers" });
    const heroFocus = await setHeroFocus(slot, x, y);
    res.json({ ok: true, heroFocus });
  } catch (err) {
    console.error("[admin] hero focus failed:", err);
    res.status(500).json({ ok: false, error: "Could not save the photo position" });
  }
});

// POST /api/admin/site-content/reviews   body: { name, rating, text }
router.post("/admin/site-content/reviews", async (req, res) => {
  try {
    const { name, rating, text } = req.body;
    if (!name || !text) return res.status(400).json({ ok: false, error: "Name and review text are required" });
    const reviews = await addReview({ name, rating, text });
    res.json({ ok: true, reviews });
  } catch (err) {
    console.error("[admin] add review failed:", err);
    res.status(500).json({ ok: false, error: "Could not add review" });
  }
});

// DELETE /api/admin/site-content/reviews   body: { id }
router.delete("/admin/site-content/reviews", async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) return res.status(400).json({ ok: false, error: "id is required" });
    const reviews = await removeReview(id);
    res.json({ ok: true, reviews });
  } catch (err) {
    console.error("[admin] remove review failed:", err);
    res.status(500).json({ ok: false, error: "Could not remove review" });
  }
});

// POST /api/admin/site-content/faqs   body: { question, answer }
router.post("/admin/site-content/faqs", async (req, res) => {
  try {
    const { question, answer } = req.body;
    if (!question || !answer) return res.status(400).json({ ok: false, error: "Both question and answer are required" });
    const faqs = await addFaq({ question, answer });
    res.json({ ok: true, faqs });
  } catch (err) {
    console.error("[admin] add faq failed:", err);
    res.status(500).json({ ok: false, error: "Could not add FAQ" });
  }
});

// PUT /api/admin/site-content/faqs   body: { id, question, answer }
router.put("/admin/site-content/faqs", async (req, res) => {
  try {
    const { id, question, answer } = req.body;
    if (!id) return res.status(400).json({ ok: false, error: "id is required" });
    if (!question || !answer) return res.status(400).json({ ok: false, error: "Both question and answer are required" });
    const faqs = await updateFaq(id, { question, answer });
    res.json({ ok: true, faqs });
  } catch (err) {
    console.error("[admin] update faq failed:", err);
    res.status(err.userMessage ? 404 : 500).json({ ok: false, error: err.userMessage || "Could not save the FAQ" });
  }
});

// DELETE /api/admin/site-content/faqs   body: { id }
router.delete("/admin/site-content/faqs", async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) return res.status(400).json({ ok: false, error: "id is required" });
    const faqs = await removeFaq(id);
    res.json({ ok: true, faqs });
  } catch (err) {
    console.error("[admin] remove faq failed:", err);
    res.status(500).json({ ok: false, error: "Could not remove FAQ" });
  }
});

// POST /api/admin/site-content/recommendations   body: { name, category, description, mapLink, distance }
router.post("/admin/site-content/recommendations", async (req, res) => {
  try {
    const { name, category, description, mapLink, distance } = req.body;
    if (!name) return res.status(400).json({ ok: false, error: "A name is required" });
    const recommendations = await addRecommendation({ name, category, description, mapLink, distance });
    res.json({ ok: true, recommendations });
  } catch (err) {
    console.error("[admin] add recommendation failed:", err);
    res.status(500).json({ ok: false, error: "Could not add recommendation" });
  }
});

// PUT /api/admin/site-content/recommendations   body: { id, name, category, description, mapLink, distance }
router.put("/admin/site-content/recommendations", async (req, res) => {
  try {
    const { id, name, category, description, mapLink, distance } = req.body;
    if (!id) return res.status(400).json({ ok: false, error: "id is required" });
    if (!name) return res.status(400).json({ ok: false, error: "A name is required" });
    const recommendations = await updateRecommendation(id, { name, category, description, mapLink, distance });
    res.json({ ok: true, recommendations });
  } catch (err) {
    console.error("[admin] update recommendation failed:", err);
    res.status(err.userMessage ? 404 : 500).json({ ok: false, error: err.userMessage || "Could not save the recommendation" });
  }
});

// DELETE /api/admin/site-content/recommendations   body: { id }
router.delete("/admin/site-content/recommendations", async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) return res.status(400).json({ ok: false, error: "id is required" });
    const recommendations = await removeRecommendation(id);
    res.json({ ok: true, recommendations });
  } catch (err) {
    console.error("[admin] remove recommendation failed:", err);
    res.status(500).json({ ok: false, error: "Could not remove recommendation" });
  }
});

// GET /api/admin/analytics
router.get("/admin/analytics", async (req, res) => {
  try {
    const summary = await getAnalyticsSummary(30);
    res.json({ ok: true, ...summary });
  } catch (err) {
    console.error("[admin] analytics failed:", err);
    res.status(500).json({ ok: false, error: "Could not load analytics" });
  }
});

module.exports = router;
