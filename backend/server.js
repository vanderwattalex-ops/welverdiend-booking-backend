require("dotenv").config();
const express = require("express");
const cors = require("cors");
const path = require("path");
const compression = require("compression");
const { prerender, handles } = require("./lib/prerender");

const app = express();
app.disable("x-powered-by"); // don't advertise the framework
app.use(cors()); // widget is embedded cross-origin on Squarespace — allow it
app.use(express.json());

// gzip/br for HTML, CSS and JS. Must come before the static handlers so
// it can compress what they serve.
app.use(compression());

// Baseline security headers. HSTS only on the custom domain (and www, which
// redirects to it): the run.app URL is Google's and not ours to pin. Every
// page refuses to be framed by other sites except the booking widget, which
// may still be embedded elsewhere. Location access is left to the Google
// Maps embeds on the location page; camera, mic, payment and USB are off.
// Private pages (admin, deposit upload, invoice links) are kept out of
// search results with X-Robots-Tag (and a robots meta tag). They are not
// listed in robots.txt: a crawler blocked there never sees the noindex, and
// the list would only advertise the paths.
const NOINDEX_PATHS = /^\/(admin-dashboard\.html|guide-admin\.html|upload-proof\.html|i\/|unit[12](\/|$))/;
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", 'camera=(), microphone=(), payment=(), usb=(), geolocation=(self "https://www.google.com")');
  if (req.path !== "/booking-widget.html") {
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'self'");
  }
  if (NOINDEX_PATHS.test(req.path)) res.setHeader("X-Robots-Tag", "noindex, nofollow");
  const host = (req.headers.host || "").toLowerCase();
  if (host === "welverdiendaccommodation.com" || host === "www.welverdiendaccommodation.com") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});

// Canonical host: 301 www -> non-www and http -> https.
// Scoped deliberately:
//   - GET only, so POST bodies are never lost to a redirect
//   - /api excluded, because the booking widget and admin dashboard call
//     it cross-origin and a redirect breaks preflight
//   - only the custom domain, so the *.run.app URL keeps working as-is
app.use((req, res, next) => {
  if (req.method !== "GET" || req.path.startsWith("/api")) return next();
  const host = (req.headers.host || "").toLowerCase();
  if (!host.endsWith("welverdiendaccommodation.com")) return next();
  const proto = req.headers["x-forwarded-proto"] || req.protocol;
  if (host === "welverdiendaccommodation.com" && proto === "https") return next();
  return res.redirect(301, "https://welverdiendaccommodation.com" + req.originalUrl);
});


// Old Squarespace-era addresses without ".html" (/contact, /about ...) used to
// 404. Send them permanently to the page that replaced them, keeping any query
// string. An explicit list on purpose: /unit1 and /unit2 are the guest guides,
// and an unknown address must still get a real 404.
const OLD_PAGES = /^\/(about|contact|faq|location|pets|policies|reviews|wildlife)\/?$/i;
app.get(OLD_PAGES, (req, res) => {
  const q = req.originalUrl.indexOf("?");
  res.redirect(301, "/" + req.path.match(OLD_PAGES)[1].toLowerCase() + ".html" + (q >= 0 ? req.originalUrl.slice(q) : ""));
});

// llms.txt, the live sitemap, icons, IndexNow key (see routes/seo.js).
app.use(require("./routes/seo"));

// Guest guides (/unit2, /unit1) and their admin endpoints -- see routes/guestGuide.js.
// Before express.static so saved edits are swapped into the page.
app.use(require("./routes/guestGuide"));

// Serve the site pages with their content already in the HTML. Crawlers that
// do not run JavaScript -- Bing at times, and most AI crawlers -- otherwise
// receive a page whose body just says "Loading...". Falls through to the
// static file on any failure, which is the previous behaviour exactly.
// Mounted before express.static so it wins for these paths.
// /index.html is the same page as / -- send it to the one address so search
// engines see a single URL for the homepage. Query string is preserved.
app.get("/index.html", (req, res) => {
  const q = req.originalUrl.indexOf("?");
  res.redirect(301, "/" + (q >= 0 ? req.originalUrl.slice(q) : ""));
});

app.get(["/", "/:page.html"], async (req, res, next) => {
  const page = req.path === "/" ? "index.html" : req.path.slice(1);
  if (!handles(page)) return next();
  const html = await prerender(path.join(__dirname, "site", page), page);
  if (!html) return next();
  res.type("html").send(html);
});

// Tracked Google-review links sent to guests (see routes/reviews.js).
app.get("/r/:token", require("./routes/reviews").redirectPage);

// Per-booking invoice links sent to guests over WhatsApp (see routes/invoiceLink.js).
app.get("/i/:id/:key", require("./routes/invoiceLink").invoicePage);

// Browser caching. Without it every page view re-downloaded the logos, badge
// and stylesheet (max-age=0). File names here aren't versioned, so lifetimes
// are kept modest: images a week, CSS/JS an hour -- long enough to cover a
// browsing session, short enough that a deploy shows up the same day.
// HTML is left at the default (always revalidated via ETag).
function cacheFor(res, filePath) {
  // Font files are never edited in place (a new font gets a new name), so they can be cached for a year
  if (/\.woff2$/i.test(filePath)) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  else if (/\.(png|jpe?g|webp|svg|ico|mp4)$/i.test(filePath)) res.setHeader("Cache-Control", "public, max-age=604800");
  else if (/\.(css|js)$/i.test(filePath)) res.setHeader("Cache-Control", "public, max-age=3600");
}
app.use("/assets", express.static(path.join(__dirname, "public"), { setHeaders: cacheFor })); // unit photos
app.use(express.static(path.join(__dirname, "site"), { setHeaders: cacheFor })); // booking-widget.html, admin-dashboard.html, upload-proof.html

app.get("/", (req, res) => res.json({ ok: true, service: "welverdiend-booking-backend" }));
app.get("/healthz", (req, res) => res.json({ ok: true }));

app.use("/api", require("./routes/config"));
app.use("/api", require("./routes/siteContent"));
app.use("/api", require("./routes/availability"));
app.use("/api", require("./routes/bookings"));
app.use("/api", require("./routes/sync"));
app.use("/api", require("./routes/reminders"));
app.use("/api", require("./routes/track"));
app.use("/api", require("./routes/chatbot"));
app.use("/api", require("./routes/rentInvoices")); // guards each route itself, so order doesn't matter
app.use("/api", require("./routes/reviews")); // same — per-route guards; /review-click is public
app.use("/api", require("./routes/board")); // same — per-route guards
// admin.js is mounted LAST on purpose — its router-wide requireAdmin
// middleware has no path scoping, so it would silently intercept any
// route mounted after it (this exact bug broke /api/site-content, then
// /api/track and /api/chatbot, on three separate earlier occasions).
// Mounting it last means nothing can ever be shadowed by it again,
// including routes added in the future.
app.use("/api", require("./routes/admin"));
app.use("/", require("./routes/icalExport"));

// Nothing matched: a real page for people, JSON for API callers.
app.use((req, res) => {
  if (req.path.startsWith("/api")) return res.status(404).json({ ok: false, error: "Not found" });
  res.status(404).sendFile(path.join(__dirname, "site", "404.html"));
});

app.use((err, req, res, next) => {
  console.error("[server] unhandled error:", err.message);
  if (res.headersSent) return next(err);
  res.status(400).json({ ok: false, error: err.message || "Something went wrong processing that request." });
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`Welverdiend booking backend listening on ${PORT}`));
