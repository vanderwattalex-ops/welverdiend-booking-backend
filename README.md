# Welverdiend Accommodation — Booking Platform

Unified booking calendar for Unit 1 and Unit 2, syncing with Airbnb,
Booking.com and Lekkeslaap via iCal every 5 minutes, plus a direct
booking flow: guest requests dates → you approve → guest pays and
uploads proof → you give final confirmation — embeddable on your
Squarespace site.

## The booking flow, step by step

1. **Guest submits a request** through `booking-widget.html` — dates,
   guest details, extras. No payment yet. You get an email.
2. **You approve or decline** in `admin-dashboard.html`. Approving
   re-checks live availability first, so if a sync gap let something
   slip through, you'll see a conflict warning instead of approving a
   double-booking. **The dates block on the calendar the moment you
   approve** — not only once the deposit is paid — so nobody else can
   request the same dates while this guest is paying.
3. **The guest gets an email** with your bank details and a link to
   `upload-proof.html`, asking for a **50% deposit** to secure the dates.
4. **You get a second email** once they've uploaded it, and give final
   confirmation in the dashboard. (If you've confirmed payment some
   other way — bank statement, WhatsApp — you can skip waiting for the
   guest's upload with **Mark deposit received (no proof)** on the
   booking's card; see below.)
5. **If 24 hours pass with no deposit proof and no final confirmation**,
   the booking automatically expires and the dates are released — see
   "Auto-expiring unpaid holds" below.
6. **Before check-in**, use **Send balance reminder** in the dashboard —
   this emails the guest the same upload link, now asking for the
   remaining 50%. Once they upload it (or you confirm payment another
   way), click **Mark balance received**.

**Booked with you directly instead?** Steps 1–3 are replaced by
**+ New booking** in the dashboard, where you capture the guest's
details yourself and pick which stage the booking is already at —
everything after that is identical. See "Taking a booking yourself
(WhatsApp, phone, walk-in)" below.

## How it fits together

```
Airbnb .ics ─┐
Booking.com .ics ─┼──► Cloud Scheduler (every 5 min) ──► Cloud Run backend ──► Firestore
Lekkeslaap .ics ─┘                                              │
                                                                  ▼
                                    Squarespace site (booking-widget.html) — guest requests dates
                                                                  │
                                    email to you ──► admin-dashboard.html — you Approve
                                                                  │
                                    email to guest ──► upload-proof.html — guest pays + uploads
                                                                  │
                                    email to you ──► admin-dashboard.html — you Confirm
                                                                  │
                                    dates now block, exported to /ical/unit1.ics
                                    and /ical/unit2.ics for Airbnb/Booking.com/Lekkeslaap
```

## Part 1 — Deploy the backend to Cloud Run

1. **Install the gcloud CLI** if you don't have it, then:
   ```
   gcloud auth login
   gcloud config set project YOUR_PROJECT_ID
   ```

2. **Create a Cloud Storage bucket** for proof-of-payment uploads:
   ```
   gcloud storage buckets create gs://welverdiend-proof-of-payment --location=europe-west1
   ```
   (Keep it private — the admin dashboard reads files via short-lived signed URLs.)

3. **Enable Firestore** (Native mode) in the Cloud Console for your project, if not already on.

4. **Fill in `backend/config/units.js`:**
   - iCal source links for each unit/platform
   - `pricePerNight` per unit
   - `extras` — cleaning, laundry, firewood, breakfast, etc.
   - `ownerNotificationEmail` — where booking-request emails go (defaults to bookings@welverdiendaccommodation.com)
   - `bankDetails` — shown to guests once you approve their request
   - `frontendBaseUrl` — the web address where you'll host `upload-proof.html` (see Part 2). Leave blank while testing locally; **must be set before going live**, or the guest's approval email won't have a working upload link.

5. **Set up email sending** (so you get notified of requests, and guests get the approval/confirmation emails):
   - Use a Gmail address (personal or Google Workspace on your own domain).
   - Turn on **2-Step Verification** on that account if it isn't already: https://myaccount.google.com/security
   - Go to https://myaccount.google.com/apppasswords, create a new App Password (name it "Welverdiend Booking"), and copy the 16-character code it gives you.
   - You'll set this as `EMAIL_APP_PASSWORD` in the deploy step below, alongside `EMAIL_USER` (the Gmail address itself).

6. **Generate an admin token** (keep it secret):
   ```
   openssl rand -hex 32
   ```

7. **Deploy**, from inside `backend/`:
   ```
   gcloud run deploy welverdiend-booking \
     --source . \
     --region europe-west1 \
     --allow-unauthenticated \
     --set-env-vars ADMIN_TOKEN=YOUR_GENERATED_TOKEN,PROOF_OF_PAYMENT_BUCKET=welverdiend-proof-of-payment,EMAIL_USER=your-email@gmail.com,EMAIL_APP_PASSWORD=your16charapppassword
   ```
   Cloud Run gives you a service URL like `https://welverdiend-booking-xxxxx-ew.a.run.app` — copy it, you'll need it in Part 2.

8. **Grant the Cloud Run service account access** to Firestore and the
   bucket (usually automatic; if you get permission errors, add "Cloud
   Datastore User" and "Storage Object Admin" roles in IAM).

9. **Set up the 5-minute sync schedule** with Cloud Scheduler:
   ```
   gcloud scheduler jobs create http welverdiend-sync \
     --schedule="*/5 * * * *" \
     --uri="https://YOUR-CLOUD-RUN-URL/api/sync" \
     --http-method=GET \
     --headers="x-admin-token=YOUR_GENERATED_TOKEN" \
     --location=europe-west1
   ```
   (If you already created this job at the old 10-minute schedule, update
   it instead: `gcloud scheduler jobs update http welverdiend-sync --schedule="*/5 * * * *" --location=europe-west1`.)

10. **Run one sync manually** to check it works:
    ```
    curl -H "x-admin-token: YOUR_GENERATED_TOKEN" https://YOUR-CLOUD-RUN-URL/api/sync
    ```
    You should get back `{"ok":true,"synced":[...]}`.

## Part 2 — Your three pages, live at your Cloud Run URL

Every page — the booking page, payment page, admin dashboard and the whole
marketing site — lives in **`backend/site/`** (images and scripts in
`backend/public/`, served at `/assets/`). That folder is the only copy:
edit the pages there, and they deploy **together with the backend**.

*(There used to be a separate `frontend/` folder that was copied into
`backend/site/` before each deploy. It was retired in October 2026 after
it had fallen a month behind; it is still in the git history if ever needed.)*

Once deployed, these are live at your Cloud Run URL (and at
welverdiendaccommodation.com):

- **`https://YOUR-CLOUD-RUN-URL/booking-widget.html`** — the public
  booking calendar. This is a real, shareable web page — post this exact
  link on Facebook, Instagram, WhatsApp, anywhere. No embedding required,
  though you can still embed it in Squarespace too (see below).
- **`https://YOUR-CLOUD-RUN-URL/upload-proof.html`** — where guests pay
  and upload proof, reached via the link in your approval email.
- **`https://YOUR-CLOUD-RUN-URL/admin-dashboard.html`** — for you only,
  don't share this one.

Set `API_BASE` at the top of each file's `<script>` to this same Cloud
Run URL before deploying — since all three now live on it too, `API_BASE`
and the page's own address are the same domain.

Also set `frontendBaseUrl` in `backend/config/units.js` to this same
Cloud Run URL, so approval emails link to the right place, then redeploy.

**Optional — embedding on Squarespace too:** edit the page → add a
**Code Block** → embed:
```html
<iframe src="https://YOUR-CLOUD-RUN-URL/booking-widget.html"
        style="width:100%; border:none; min-height:900px;"
        title="Welverdiend Accommodation booking calendar"></iframe>
```


## Part 3 — Using your admin dashboard day to day

Open https://welverdiendaccommodation.com/admin-dashboard.html (the
"Welverdiend Admin" shortcut on the desktop), paste in your admin token, and you'll see
every booking as a card with guest details, extras, and total. The
buttons shown change depending on where a booking is in the flow:

- **New request** → Approve (re-checks availability first) or Decline
- **Awaiting payment** → just a note that you're waiting on the guest;
  a Cancel option if needed
- **Ready to confirm** → View proof of payment, then Confirm or Reject
- **Confirmed / Rejected** → final states, proof still viewable

Declining or rejecting lets you type an optional short reason, which
gets included in the email sent to the guest.

## WhatsApp button

A floating WhatsApp button appears on every guest-facing page (the
whole marketing site, the booking widget, and the payment page — not
the admin dashboard), linking straight to a chat with
+27 79 118 3173, with a friendly pre-filled opening message.

## FAQ page

A new page, self-editable from the Website tab — add/remove
question-and-answer pairs, shown on their own page linked in the nav
everywhere.

## Location page recommendations

The Location page now has a genuine "our recommendations" section
below the maps — your own favorite nearby restaurants, attractions,
and shops, each with an optional category and a short note. Fully
self-editable from the Website tab; the section only appears once
you've added at least one.

## SEO basics

- `sitemap.xml` and `robots.txt` — tell search engines about every
  page, while explicitly keeping the admin dashboard and payment page
  out of search results.
- Canonical URL tags on every page, pointing at your real domain — this
  matters now that the same content is reachable at both your domain
  and the long Cloud Run address, so search engines treat your domain
  as the authoritative version rather than seeing duplicate content.
- Structured data (JSON-LD) on the Home page telling Google this is a
  lodging business, with a live price range and star rating — built
  dynamically from your actual settings and reviews each time the page
  loads, so it's never out of date. The rating only appears once you've
  added real reviews (fabricating one would violate Google's
  guidelines and risk being penalized).

## Basic visit analytics

A new **Analytics** tab in the dashboard — no external account, no
cookies, no third-party scripts. Every guest-facing page quietly
records a visit (just the page and where the visitor came from), and
the tab shows: total views over the last 30 days, your most-visited
pages, where traffic is coming from (Facebook, Instagram, Google,
direct, etc.), and a day-by-day breakdown. This finally gives you
actual visibility into whether the site is working, at zero cost.

## Photo uploads are automatically resized

Every photo uploaded through the Website tab — gallery or Home page —
gets automatically shrunk to a sensible size (max 1600px wide,
compressed) before storage. This means you never need to resize a
photo yourself before uploading, even a large original straight from a
phone or camera.

## Bulk photo upload

Every photo upload area in the Website tab (Unit 1, Unit 2, Wildlife
galleries) now accepts selecting multiple files at once — pick 5, 10,
however many, and they upload one after another automatically with a
progress indicator, instead of one at a time.

## Welverdiend Wildlife page

A new page (`wildlife.html`, linked in the nav on every page) for
photos of the wildlife roaming the property — self-manageable from the
Website tab exactly like the unit galleries.

## Location page

A new page showing your exact address on an embedded Google Map, plus
a second map showing nearby restaurants and shops. This uses Google's
free map embed (no API key or billing account needed) — good enough
for "here's exactly where we are" and "here's what's around us," though
a paid Google Places API key would be needed for something more
interactive like live search/filtering, if you ever want that later.

## Availability counter on the Home page

Each unit now shows a live counter — how many nights are open in the
next 30 days, and the next available check-in date — computed directly
from the same synced calendar data as the booking widget, so it's
always accurate and needs no separate upkeep.

## Back button on the booking page

`booking-widget.html` now has a Back link at the top, consistent with
the rest of the site.

## Managing your website yourself — photos and About text

The **Website** tab in `admin-dashboard.html` lets you manage the
marketing site's content directly, no code or redeploy needed:

- **About page text** — edit both paragraphs and save, live immediately.
- **Unit 1 / Unit 2 photos** — upload new photos (drag a file in, click
  upload) or remove existing ones. Photos upload straight to their own
  public storage bucket and appear on the live site right away.

**One-time setup required** before photo uploads will work — a second,
*public* Cloud Storage bucket (kept separate from the private
proof-of-payment bucket on purpose, since these images need to load
directly for site visitors):

```
gcloud storage buckets create gs://welverdiend-site-assets --location=europe-west1 --uniform-bucket-level-access
gcloud storage buckets add-iam-policy-binding gs://welverdiend-site-assets --member=allUsers --role=roles/storage.objectViewer
```

That second command makes uploaded photos publicly viewable — this is
intentional and expected for a photo gallery, but don't reuse this
bucket for anything private.

## Marketing site (parallel to Squarespace)

Alongside the booking system, there's now a full marketing site —
Home, About, Unit 1, Unit 2, Contact — built to match your existing
Squarespace site's content and branding, served the same way as
everything else (`backend/site/`, so it deploys and lives at the same
Cloud Run URL). Edit the pages directly in `backend/site/`.

**Important — this doesn't touch your live Squarespace site or domain.**
Your actual `welverdiendaccommodation.com` keeps working exactly as
before on Squarespace until you decide to point it elsewhere. This new
site just gets its own working address to test freely first:
`https://welverdiend-booking-478269051372.europe-west1.run.app/index.html`
(and now also the bare root URL, since `index.html` auto-serves there).

**Things to know:**
- Unit 2's gallery currently shows its existing Squarespace CDN photos
  by default — these still work today, but would stop loading if you
  ever cancel Squarespace. Since photo management now lives in the
  **Website tab**, the easiest fix is: download each Squarespace photo,
  then re-upload it there — this replaces the Squarespace-hosted
  version with one hosted on your own bucket, with zero code changes.
- Unit 1's gallery starts empty — upload real photos there the same way.
- If you do decide to switch your domain over later, that's a DNS
  change at your domain registrar (pointing `welverdiendaccommodation.com`
  at Cloud Run instead of Squarespace) — a separate, deliberate step,
  not something that happens automatically.

## Home page photos and Guest Reviews

The Website tab now also covers two more things:

- **Home page photos** — two specific, clearly labeled photo slots ("top
  hero photo" and "second photo — the grounds"), each with its own
  "Replace this photo" button. Unlike gallery photos, these are single
  named spots, not a growing list — uploading replaces exactly that
  one photo on the Home page and nothing else.
- **Guest reviews** — add a name, star rating, and review text; remove
  any review with one click. Reviews show on their own dedicated
  **Reviews** page (linked in the nav on every page) and as a preview
  on the Home page.

## Design refresh

The marketing site got a real visual pass beyond just "matching
Squarespace": a larger, more prominent logo in the header; hero photos
with the headline overlaid directly on the image instead of sitting
below it; a soft, large Welverdiend "W" watermark in the section
between the hero and the intro text; numbered "at a glance" feature
cards; and a warm gold accent used sparingly for star ratings and call-
to-action buttons. Every unit/about/contact/reviews page also has a
**Back** link at the top now, so navigating away from a page and back
feels natural instead of dead-ending.

## Photo sections, reordering, and click-to-enlarge

Unit 1 and Unit 2 galleries are now organized into sections (Bedroom 1,
Bathroom, Kitchen, etc. by default) — fully editable from the Website
tab:

- **Reorder photos** with "◀ Earlier / Later ▶" buttons — moves a photo
  within its own section (arrows rather than drag-and-drop, since
  arrows are far more reliable on mobile).
- **Move a photo to a different section** via the dropdown under each photo.
- **Add, rename, or remove sections** freely — removing a section moves
  its photos to "Other" rather than deleting them.
- **Upload directly into a section** — pick the section before
  uploading a batch of photos.

Existing photos from before this feature were automatically placed in
an "Other" section — nothing was lost, just needs sorting into the
right places when you get a chance.

Every gallery (including Wildlife) now supports **click-to-enlarge** —
click any photo to open it full-size with next/previous navigation
(arrow keys work too) and a close button.

## Weather forecast

The Home page shows a real 7-day forecast for Bloemfontein, using
Open-Meteo — a genuinely free weather service with no API key or
billing account needed, consistent with how the maps and analytics
were kept free too.

## AI chat assistant

A chat widget (the 💬 button, stacked above the WhatsApp button on
every guest page) lets guests ask questions in plain English — about
the units, amenities, nearby recommendations, FAQs, anything already
on the site. It always reads the **current, live** site content on
every single question — any FAQ, review, recommendation, or price you
add through the Website/Settings tabs is reflected immediately, with
no rebuild or delay.

**Two honest limits, by design, not by accident:**
- It answers only from what's actually on your site — it will not
  invent prices, amenities, or restaurant names that aren't listed
  anywhere.
- It can't know about live/real-time things — today's weather, what's
  on this weekend, current opening hours. Asked something like that,
  it says so honestly and points the guest to WhatsApp or a web search,
  rather than guessing.

**One-time setup required** — this uses Google's Gemini API, which has
a genuinely free tier (no credit card), but only on a project with
**billing turned off**. Since this Cloud Run project already has
billing enabled for other things, the API key needs to come from a
**separate, fresh Google Cloud project**:

1. Go to https://aistudio.google.com/apikey
2. Create a new project when prompted (don't attach it to any existing
   billing-enabled project) and generate an API key
3. Set it as an environment variable on the Cloud Run service:
   `GEMINI_API_KEY=<your key>`

Without that key set, the chat widget still shows up but replies with
a message saying it isn't set up yet — nothing breaks.

## Editing prices, extras, and bank details

The **Settings** tab in `admin-dashboard.html` covers everything you'll
want to change day to day — no code editing or redeploy required,
changes take effect immediately:

- Nightly rate, description, beds, bathrooms, and amenities per unit
- The full extras list — edit prices, add new ones, remove ones you
  don't want
- Bank details (shown to guests once approved, and in the approval email)
- The email address booking-request notifications go to

These are stored in Firestore now rather than the code, which is why
they update live. What's *not* in Settings (and still lives in
`backend/config/units.js`, requiring a redeploy to change) is
deliberately kept there since it changes rarely and is more technical:
each unit's iCal source links, and `frontendBaseUrl`.

## Seeing (and editing) the emails guests get

Every guest email is sent through the `EMAIL_USER` Gmail account — its
**Sent** folder is a complete history of everything that's gone out, no
extra setup needed.

To change the wording, scroll to **Email templates** at the bottom of
the **Settings** tab. Each of the 7 guest-facing emails (approved,
confirmed, declined/rejected, expired, balance reminder, check-in
reminder, paid-in-full) has its own subject and HTML body field, with
the placeholders it supports listed above it (e.g. `{{guestName}}`,
`{{checkIn}}`) — these get filled in automatically when the email is
actually sent. Leave the subject or body blank to keep the built-in
default wording for that half; **Reset to default** clears both at
once. Changes apply immediately, no redeploy — the very next matching
email uses the new wording.

## Seeing why a day is blocked, and unblocking one if needed

The **Calendar** tab in `admin-dashboard.html` lists every booked date
range per unit, showing exactly which platform(s) caused it (Airbnb,
Booking.com, Lekkeslaap, or a direct booking — with the guest's name for
direct bookings). Guests browsing `booking-widget.html` see a lighter
version of this too: hovering a booked day shows "Booked via Airbnb"
etc, without any guest name attached.

If a day is showing as booked but shouldn't be (a cancelled reservation
that hasn't cleared from a platform's feed yet, or a sync delay), use
**Unblock** next to that range, or the date-range form at the bottom of
each unit's card for a custom range. This only affects what your own
calendar shows and lets guests book — it does **not** cancel anything on
Airbnb, Booking.com or Lekkeslaap themselves, so only use it when you're
sure the dates are genuinely free. An unblock sticks around through
future syncs until you remove it with **Re-block**.

## Board tab — printing the month for the whiteboard

**Board** (in **More** on the phone) lists every check-out, check-in and
clean for a month, for both units, built from your own bookings plus the
synced Airbnb, Booking.com and Lekkeslaap calendars.

- **Grid PDF (A4)**: one A4 landscape page laid out like the whiteboard,
  Mon–Sun. Each day shows `x1` / `x2` (units to clean, one per unit with a
  check-out), then per unit "Airbnb uit", "Booking in · Name", **PETS**
  when the guest brings pets, and "—" while a guest is staying.
- **List PDF**: day by day with every detail (guests, pets, phone, arrival
  time, nights, reservation number, notes).

The platforms' calendar feeds only carry dates, so guest names, pets and
phone numbers for their stays are added here: **Add details** on an
arrival, or **Import a list of guest details** (a JSON list; importing the
same reservation again updates it). Saved details are stored in the
`stayDetails` Firestore collection and never block dates, send emails or
count in stats.

Booking.com joins back-to-back reservations into one block (e.g. two
one-night guests on 22 and 23 Dec arrive as one 22→24 block), marked
"(2?)" on the grid. Adding each guest's details with their own dates
splits the block and puts the changeover on the right day.

## Sync warnings

If any of the six iCal feeds stops working — a dead or rotated export
link being the most common cause, as happened with Booking.com's Unit
1 and Unit 2 links — a red warning banner appears at the top of the
dashboard automatically, naming exactly which unit and platform is
affected and why. This is checked every time you open the dashboard or
the Calendar tab, so a broken feed won't sit silently missing bookings
without you knowing.

## Automatic check-in reminders

Two days before a confirmed booking's check-in date, the system emails
the guest automatically: how much they've paid so far, and — if the
balance is still unpaid — a reminder with the payment link. This needs
one more Cloud Scheduler job (separate from the sync job), which runs
once a day:

```
gcloud scheduler jobs create http welverdiend-checkin-reminders \
  --schedule="0 9 * * *" \
  --uri="https://YOUR-CLOUD-RUN-URL/api/reminders/checkin" \
  --http-method=GET \
  --headers="x-admin-token=YOUR_GENERATED_TOKEN" \
  --location=europe-west1
```

This runs daily at 9am and only emails each booking once (it tracks
this internally), so it's safe to leave running indefinitely. You can
also still send a balance reminder manually any time from a booking's
card, regardless of how close check-in is.

## Taking a booking yourself (WhatsApp, phone, walk-in)

Not every guest comes through the website. When somebody books directly
— a WhatsApp message, a phone call, someone at the gate — click
**+ New booking** at the top right of the Bookings tab and capture it
yourself. From that point on it behaves exactly like a booking made on
the site: same invoice, same emails, same calendar blocking, same
balance tracking.

**Filling in the form**

- **Stay** — unit and dates. The number of nights appears as you pick
  them.
- **Guest** — name, phone, and **email is optional**. A WhatsApp guest
  often won't give one; leave it blank and nothing is emailed, but you
  still get the invoice PDF via **Download invoice** on the booking's
  card, ready to send them yourself.
- **Booked via** — WhatsApp, phone, walk-in, email, or other. This shows
  as a badge on the booking card so you can tell at a glance which
  bookings came in directly.
- **Pricing** — the nightly rate is pre-filled from your Settings tab,
  but you can change it **for this booking only** when you've agreed a
  different rate. Tick any extras, add a **discount** if you've given
  one (it appears as its own line on the guest's invoice), and the
  running total, deposit and balance update as you type. The deposit
  defaults to half the total — type over it if you agreed something
  else, or set it to the full amount if they're paying everything up
  front.
- **Where is this booking up to?** — this is the important one:

  | Choice | What it does | What the guest gets |
  |---|---|---|
  | **Send the deposit invoice** | Holds the dates, waits for payment | Invoice PDF, your bank details, upload link |
  | **Deposit already paid** | Goes straight to *Ready to confirm* | Nothing — confirming it is what emails them |
  | **Confirmed** | Fully confirmed, balance still owing | Confirmation email + invoice PDF |
  | **Paid in full** | Confirmed and settled | "Paid in full" receipt PDF |

- **Email the guest** — untick it to create the booking silently. It
  switches itself off automatically when there's no email address, and
  on the *Deposit already paid* stage, which never emails anyone.

**Things worth knowing**

- **The dates block immediately**, at every stage — as soon as the
  booking exists, nobody can request those dates on the website, and
  they're exported to Airbnb, Booking.com and Lekkeslaap on the next
  sync.
- **Manual bookings never auto-expire.** An approved website request is
  released after 24 unpaid hours (see below), but a booking you took on
  the phone holds its dates until you say otherwise — you're already in
  contact with that guest, and an automatic "your request expired" email
  would be both wrong and alarming. To release the dates, use **Cancel
  booking** on the card.
- **If the dates clash** with something already on the calendar, you get
  a warning naming the conflicting booking and can either pick different
  dates or go ahead anyway — useful when you're recording a booking
  that's already blocking those dates through a platform's calendar.
- **Nothing is trusted from the form.** The total, deposit and balance
  are all recalculated on the server from the rate, extras and nights
  before anything is saved — the figures on screen are a live preview of
  that same calculation.

**Sending the invoice again**

Any booking with an email address on file has an **Email invoice**
button (**Email receipt** once it's paid in full). It sends the guest
the invoice exactly as it stands at that moment, as a PDF attachment —
handy if the first email went missing or they've asked for another
copy. It tells you whether it actually sent, rather than failing
quietly.

The wording of the first email a manual booking sends is editable like
every other one — **Settings → Email templates → "Manual booking
captured"**.

## Long stay invoices (monthly guests)

For a guest who rents a unit month to month, the **Long stay** tab makes
their monthly invoice — rent, electricity, water, cleaning, wood,
payments received, and credits for things the guest bought on your
behalf. It replaces the separate invoicing site these used to be made on,
and the PDF looks the same as those did.

It is completely separate from bookings: its own invoices, its own
numbering and its own banking/terms details. Nothing in this tab blocks
dates on the calendar, sends booking emails, or counts towards booking
stats.

**Setting it up once** — at the bottom of the tab, under *Invoice
details*: set **Next invoice number** (carry on from your last invoice
on the old site), check the terms, and fill in your **banking details**
(one item per line). A warning shows at the top of the tab until the
banking details are filled in. They're stored in the database, not in
the code — the code is on a public GitHub repository.

**Each month**

1. On the latest invoice, click **Next month's invoice**. It opens a new
   invoice, already filled in the way these invoices have always worked:
   - last month's lines, followed by a **Payment** line for the amount
     that settled them (so that block adds up to R0),
   - then this month's lines, **highlighted**: the rent with its month
     moved on (e.g. "October 2026 Rent"), and electricity, water,
     cleaning and wood with their **quantity left blank**.
2. Fill in each blank quantity — the meter reading in kWh (decimals are
   fine, e.g. 364.8), the number of cleans, the bags of wood — and add the
   period to the electricity description if you like.
3. Click **Save invoice**. It gets the next number.
4. On its card: **Download PDF** to send it yourself (e.g. on WhatsApp),
   or **Email to guest** to email the PDF straight to them.
5. When the guest pays, click **Mark paid**. Next month's invoice then
   includes the payment line automatically.

Things worth knowing:

- **An invoice can't be saved with a blank quantity.** That's on purpose
  — it makes it impossible to send last month's electricity reading again
  by accident. The message tells you which line still needs one.
- **If an invoice isn't marked paid** when you make the next one, you'll
  be asked first: without a payment line, the unpaid amount carries over
  as still owing, which is right if the guest genuinely hasn't paid.
- **Payments and credits have negative prices.** The *Payment received*
  and *Credit* buttons ask for the amount and do that for you — Credit is
  for things like cat food the guest paid for on your behalf, and these
  are never repeated into the next month.
- **The quick-add buttons remember your prices** — a new Wood line comes
  in as "Wood (20 bags)" at your last price, rent at your last rent.
- **Edit** changes an invoice at any time; its number never changes.
  **Delete** removes it permanently, and its number is never reused.
- A normal month (up to about 14 lines) fits on one page, with the
  banking details on the same page as the total.
- The email wording is fixed in `backend/lib/emailTemplates.js`
  (`rentInvoice`); it isn't in the Settings tab, to keep long stays
  separate from the booking emails.

## Confirming a deposit without proof of payment

Sometimes you've confirmed a guest's deposit some other way — a bank
statement, a WhatsApp screenshot, cash — and there's no need to wait
for them to use the upload link. On any booking that's **Awaiting
deposit**, click **Mark deposit received (no proof)** to skip straight
to **Ready to confirm**, exactly as if the guest had uploaded proof
themselves. Nothing is emailed to the guest at this step — you'll give
final confirmation (and trigger their confirmation email + invoice) the
same way as normal, with **Confirm booking**.

## Auto-expiring unpaid holds

A booking blocks its dates the moment you **approve** it, not only once
it's fully confirmed — this is what stops the same dates being
requested and approved twice while a guest is still paying. To make
sure an approved-but-never-paid request doesn't hold those dates
forever, a booking automatically **expires** (status: Expired) if 24
hours pass after approval and the deposit still hasn't been settled.
The guest is emailed that their request expired, and the dates are
released immediately — you don't need to do anything.

Bookings you captured yourself (**+ New booking** — see "Taking a
booking yourself" above) are skipped entirely by this sweep, whatever
stage they're at. They hold their dates until you cancel them.

Only bookings still sitting on **Awaiting deposit** can expire. Once a
booking reaches **Ready to confirm** — the guest uploaded proof, or you
clicked *Mark deposit received* — the deposit is settled and it will
**never** auto-expire, no matter how long it waits for you to confirm.
It's holding dates someone has actually paid for, so releasing them (or
emailing that guest "we never got your payment") would be wrong.

This needs one more Cloud Scheduler job, which checks for stale
bookings once an hour:

```
gcloud scheduler jobs create http welverdiend-expire-stale \
  --schedule="0 * * * *" \
  --uri="https://YOUR-CLOUD-RUN-URL/api/reminders/expire-stale" \
  --http-method=GET \
  --headers="x-admin-token=YOUR_GENERATED_TOKEN" \
  --location=europe-west1
```

An expired booking is left in place (not deleted) so you still have a
record of it — filter to it with the **Expired** tab in the dashboard,
and delete it manually if you don't need to keep it.

## Invoices

You now get a real, letterhead-branded PDF at every payment stage —
each one generated fresh and attached automatically, no manual step:

1. **When you approve a request** — an invoice showing the full amount
   outstanding (deposit + balance), attached to the approval email.
2. **When you give final confirmation** — an updated invoice showing
   the deposit as paid and the balance still due, attached to the
   confirmation email.
3. **When you mark the balance as received** — a "Paid in Full" receipt,
   attached to a final email to the guest.

You can also download the current invoice for any booking past the
"requested" stage at any time from its card in the dashboard. The
letterhead logo is `backend/public/letterhead-logo.png` — replace that
file if you ever want to update the branding (no code change needed).

## Declining or rejecting with a reason

Clicking Decline or Reject now opens a proper in-app text box instead
of a browser popup, where you can add an optional note — it's included
in the email sent to the guest.

## Unit details: bedrooms, beds, sleeps

Alongside bed and bathroom counts, units now also show **bedrooms**
and **max occupancy (sleeps)** — editable in the Settings tab, and
shown to guests in the "View details" panel on the booking widget.

## Deposits and balance payments

Every total is automatically split 50/50: a deposit due to secure the
booking, and a balance due before check-in. Both stages use the same
guest-facing page (`upload-proof.html`) — it automatically shows
whichever payment is currently due based on the booking's status, so
there's only one link to ever share with a guest.

## Cleaning up test or unwanted bookings

Every booking card in the dashboard has a **Delete** button. This is a
hard delete (no undo, no email sent) — use it for test bookings or
anything you don't need a record of. If you ever see a booking with an
unrecognized status (from testing an older version of this system), it
won't have any action buttons except Delete — safe to remove.

## Verifying email delivery

The **Settings** tab has a **Send test email** button next to the
notification address — use it any time to confirm emails are actually
arriving, without needing a real booking to test with. If a test email
doesn't arrive within a couple of minutes, check: the address isn't
just an alias with no real inbox behind it, it isn't going to spam, and
`EMAIL_USER` / `EMAIL_APP_PASSWORD` are both still set correctly on the
Cloud Run service.

## Costs

Cloud Run, Firestore, Cloud Storage, Cloud Scheduler and Gmail sending
all have generous free tiers — for two units synced every 5 minutes
plus occasional bookings, you should stay within GCP's free tier or pay
only a few dollars a month at most.

## What's intentionally left for you to plug in

- `ownerNotificationEmail`, `bankDetails`, `frontendBaseUrl` in `backend/config/units.js` (set `frontendBaseUrl` to your Cloud Run URL)
- `EMAIL_USER` / `EMAIL_APP_PASSWORD` at deploy time
- `API_BASE` in the pages in `backend/site/`, set to your Cloud Run URL
