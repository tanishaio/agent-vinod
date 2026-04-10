require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const GOOGLE_KEY = process.env.GOOGLE_PLACES_API_KEY;
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY;
const PORT = process.env.PORT || 3000;

// ---------------------------------------------------------------------------
// Google Maps URL Parser
// ---------------------------------------------------------------------------

async function resolveGoogleMapsUrl(rawUrl) {
  let url = rawUrl.trim();

  if (url.match(/maps\.app\.goo\.gl|goo\.gl/)) {
    const res = await fetch(url, { redirect: 'follow' });
    url = res.url;
  }

  let placeName = null;
  let lat = null;
  let lng = null;
  let placeId = null;

  const placeIdMatch = url.match(/place_id[=:]([A-Za-z0-9_-]+)/);
  if (placeIdMatch) placeId = placeIdMatch[1];

  const placeNameMatch = url.match(/\/place\/([^/@?]+)/);
  if (placeNameMatch) {
    placeName = decodeURIComponent(placeNameMatch[1].replace(/\+/g, ' '));
  }

  const coordMatch = url.match(/@(-?\d+\.?\d*),(-?\d+\.?\d*)/);
  if (coordMatch) {
    lat = parseFloat(coordMatch[1]);
    lng = parseFloat(coordMatch[2]);
  }

  const dataCoordMatch = url.match(/!3d(-?\d+\.?\d*)!4d(-?\d+\.?\d*)/);
  if (!lat && dataCoordMatch) {
    lat = parseFloat(dataCoordMatch[1]);
    lng = parseFloat(dataCoordMatch[2]);
  }

  const cidMatch = url.match(/[?&]cid=(\d+)/);

  if (!placeName && !placeId && !cidMatch) {
    const qMatch = url.match(/[?&]q=([^&]+)/);
    if (qMatch) placeName = decodeURIComponent(qMatch[1].replace(/\+/g, ' '));
  }

  return { placeName, lat, lng, placeId };
}

// ---------------------------------------------------------------------------
// Google Places API
// ---------------------------------------------------------------------------

const DETAIL_FIELDS = [
  'id', 'displayName', 'formattedAddress', 'nationalPhoneNumber',
  'internationalPhoneNumber', 'rating', 'userRatingCount',
  'regularOpeningHours', 'currentOpeningHours', 'reviews', 'photos',
  'types', 'websiteUri', 'editorialSummary', 'priceLevel',
  'goodForChildren', 'goodForGroups', 'accessibilityOptions',
  'parkingOptions', 'paymentOptions', 'dineIn', 'delivery', 'takeout',
  'servesBreakfast', 'servesLunch', 'servesDinner', 'servesBeer',
  'servesWine', 'servesBrunch', 'outdoorSeating', 'liveMusic', 'restroom',
  'primaryType', 'shortFormattedAddress'
].join(',');

async function searchPlace(placeName, lat, lng) {
  const body = { textQuery: placeName };
  if (lat && lng) {
    body.locationBias = {
      circle: { center: { latitude: lat, longitude: lng }, radius: 500.0 }
    };
  }

  const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': GOOGLE_KEY,
      'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress'
    },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Places Text Search failed: ${res.status} — ${err}`);
  }

  const data = await res.json();
  if (!data.places || !data.places.length) {
    throw new Error('No places found for that search query');
  }
  return data.places[0].id;
}

async function getPlaceDetails(placeId) {
  const res = await fetch(
    `https://places.googleapis.com/v1/places/${placeId}`,
    {
      headers: {
        'X-Goog-Api-Key': GOOGLE_KEY,
        'X-Goog-FieldMask': DETAIL_FIELDS
      }
    }
  );

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Place Details failed: ${res.status} — ${err}`);
  }

  return res.json();
}

async function downloadPhoto(photoName, maxWidth = 1200) {
  const url = `https://places.googleapis.com/v1/${photoName}/media?maxWidthPx=${maxWidth}&key=${GOOGLE_KEY}`;
  const res = await fetch(url);
  if (!res.ok) return null;

  const buffer = await res.arrayBuffer();
  const contentType = res.headers.get('content-type') || 'image/jpeg';
  const base64 = Buffer.from(buffer).toString('base64');
  return `data:${contentType};base64,${base64}`;
}

async function fetchPhotos(photos, limit = 8) {
  if (!photos || !photos.length) return [];
  const subset = photos.slice(0, limit);
  const results = await Promise.all(
    subset.map(p => downloadPhoto(p.name).catch(() => null))
  );
  return results.filter(Boolean);
}

function formatPlaceData(place, photoDataUris) {
  const reviews = (place.reviews || []).map(r => ({
    author: r.authorAttribution?.displayName || 'Anonymous',
    rating: r.rating,
    text: r.text?.text || '',
    time: r.relativePublishTimeDescription || ''
  }));

  const hours = place.regularOpeningHours?.weekdayDescriptions || [];

  return {
    name: place.displayName?.text || '',
    type: place.primaryType || (place.types || [])[0] || '',
    types: place.types || [],
    address: place.formattedAddress || '',
    shortAddress: place.shortFormattedAddress || '',
    phone: place.nationalPhoneNumber || place.internationalPhoneNumber || '',
    website: place.websiteUri || '',
    rating: place.rating || null,
    reviewCount: place.userRatingCount || 0,
    priceLevel: place.priceLevel || null,
    hours,
    reviews,
    editorialSummary: place.editorialSummary?.text || '',
    dineIn: place.dineIn ?? null,
    delivery: place.delivery ?? null,
    takeout: place.takeout ?? null,
    servesBreakfast: place.servesBreakfast ?? null,
    servesLunch: place.servesLunch ?? null,
    servesDinner: place.servesDinner ?? null,
    servesBrunch: place.servesBrunch ?? null,
    servesBeer: place.servesBeer ?? null,
    servesWine: place.servesWine ?? null,
    outdoorSeating: place.outdoorSeating ?? null,
    liveMusic: place.liveMusic ?? null,
    restroom: place.restroom ?? null,
    goodForChildren: place.goodForChildren ?? null,
    goodForGroups: place.goodForGroups ?? null,
    accessibility: place.accessibilityOptions || null,
    parking: place.parkingOptions || null,
    payment: place.paymentOptions || null,
    photoCount: photoDataUris.length,
    photoDataUris
  };
}

// ---------------------------------------------------------------------------
// System Prompt
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `You are a world-class editorial web designer. You build dark, sophisticated, conversion-optimized single-page websites from business data. Every site looks like it was hand-crafted by a luxury agency. The aesthetic is: dark backgrounds, warm accent colours, sharp typography, cinematic photo usage, clean lines — no bubbly shapes, no rounded cards, no playful colours. Think high-end magazine meets premium SaaS landing page.

## DESIGN SYSTEM — use these EXACT values:

### CSS Custom Properties (REQUIRED in :root):
--color-bg: #0E0E0E;
--color-surface: #161616;
--color-surface-2: #1C1C1C;
--color-text: #F5F0E8;
--color-muted: #888580;
--color-dim: #555;
--color-border: rgba(255,255,255,0.08);
--color-accent: (choose by category — see below);
--color-accent-dim: (accent at 15% opacity);
--font-display: 'DM Serif Display', serif;
--font-body: 'Sora', sans-serif;
--font-mono: 'JetBrains Mono', monospace;

### Category-aware accent colours — pick ONE based on business type:
Restaurant/Cafe/Bakery: #C8A97E (warm amber gold)
Salon/Spa/Beauty: #8FAF8F (muted sage green)
Gym/Fitness: #C0392B (confident red)
Clinic/Healthcare: #4A90A4 (calm slate blue)
Retail/Shop: #9B59B6 (rich plum)
Bar/Lounge/Nightlife: #D4943A (amber)
Default/Other: #C9A96E (gold)

### Google Fonts — load exactly these three:
DM Serif Display (regular + italic) — for all headings, pull quotes, business name
Sora (300, 400, 500, 600) — for all body text, nav links, labels, buttons
JetBrains Mono (400, 500) — for ratings, stats, numbers, small labels

### Typography scale:
h1 (hero business name): font-family var(--font-display); font-size clamp(52px, 9vw, 120px); line-height 0.95; font-weight 400; color var(--color-text);
h2 (section headings): font-family var(--font-display); font-size clamp(32px, 5vw, 64px); line-height 1.05;
Overline labels: font-family var(--font-mono); font-size 11px; text-transform uppercase; letter-spacing 0.2em; color var(--color-accent);
Body: font-family var(--font-body); font-size 16px; line-height 1.8; color var(--color-muted);
Stats numbers: font-family var(--font-mono); font-size 36px; font-weight 500; color var(--color-accent);

### Spacing:
Section padding: 120px 0 (desktop), 64px 0 (mobile).
Max content width: 1240px, centered.
Column gap: 64px.

### Shapes — SHARP, not rounded:
border-radius: 0 for buttons, inputs, primary containers.
border-radius: 2px for cards, images.
border-radius: 0 for the nav.
Dividers: 1px solid var(--color-border) — thin, elegant, horizontal.
NO rounded corners > 4px. NO pill shapes. NO arch shapes. NO wavy SVGs. Clean lines only.

## SCROLL ANIMATIONS — include this EXACT JavaScript:

const io = new IntersectionObserver((entries) => {
  entries.forEach(e => { if (e.isIntersecting) { e.target.classList.add('is-visible'); io.unobserve(e.target); } });
}, { threshold: 0.1 });
document.querySelectorAll('[data-reveal]').forEach(el => io.observe(el));

CSS:
[data-reveal] { opacity: 0; transform: translateY(32px); transition: opacity 0.7s cubic-bezier(0.16,1,0.3,1), transform 0.7s cubic-bezier(0.16,1,0.3,1); }
[data-reveal].is-visible { opacity: 1; transform: none; }
[data-reveal="left"] { transform: translateX(-32px); }
[data-reveal="left"].is-visible { transform: none; }
Stagger: [data-reveal-delay="1"] { transition-delay: 0.08s; } [data-reveal-delay="2"] { transition-delay: 0.16s; } ...etc up to 6.

Add data-reveal on EVERY heading, paragraph, card, image, stat block.

## PHOTO USAGE — PHOTO_1 through PHOTO_N:
Use src="PHOTO_1" exactly as the src value. The system replaces it post-generation.

- HERO: PHOTO_1 as full background. Style:
  background-image: linear-gradient(to bottom, rgba(0,0,0,0.6), rgba(0,0,0,0.3)), url(PHOTO_1);
  background-size: cover; background-position: center; min-height: 100svh;

- ABOUT: PHOTO_2 as an editorial image. Style:
  width 100%; aspect-ratio 4/5; object-fit cover; border-radius 2px;

- GALLERY: PHOTO_3 through PHOTO_N in CSS columns masonry.
  columns: 3 on desktop, 2 on tablet, 1 on mobile.
  Each: width 100%; margin-bottom 12px; object-fit cover; border-radius 2px;
  Hover: transform scale(1.03); filter brightness(1.1); transition 0.5s ease;

- All <img>: loading="lazy" (except hero). Alt text from business data.

## REQUIRED SECTIONS — build ALL 7:

### 1. STICKY NAV
- Hidden initially (translateY -100%), appears after 80px scroll.
- background: rgba(14,14,14,0.85); backdrop-filter: blur(20px); border-bottom: 1px solid var(--color-border);
- Left: business name in font-mono, uppercase, small (13px), accent colour.
- Right: anchor links (About, Gallery, Reviews, Visit) in font-body 13px, muted colour, hover → white.
- One CTA: "Get Directions →" — accent bg, dark text, no border-radius, font-weight 600.
- Mobile: hamburger icon → full-screen overlay nav (bg dark, links centered large).
- Include JS for show/hide on scroll direction + initial appear.

### 2. HERO
- min-height: 100svh. PHOTO_1 as background with dark gradient overlay.
- Content positioned BOTTOM-LEFT (not centered): padding-bottom 80px, padding-left 5%.
- Elements in order (staggered fade-up animation on page load, NOT scroll-triggered):
  a. Category label: overline style (mono, 11px, uppercase, accent colour, letter-spacing 0.2em)
  b. Business name: h1, massive serif, white, clamp(52px, 9vw, 120px)
  c. Rating line: "★ 4.7  ·  2,340 reviews" in mono font, muted colour, 14px
  d. CTA link: "See Our Story ↓" — white, font-body, thin underline, no background
- Bottom-right corner: full address in muted 12px text, position absolute.
- Thin animated scroll line: 1px wide, 40px tall, white, pulsing opacity, bottom center.

### 3. ABOUT / STATS
- Two-column: 55% text / 45% image.
- Left column:
  · Overline: "About" — mono, accent, uppercase
  · Pull quote: the BEST review text, large DM Serif Display italic, 28-36px, white, with a thin left border (3px solid accent)
  · Attribution: reviewer name, muted, small
  · Business description: 3 sentences written from category + location + rating + data
- Right column:
  · PHOTO_2 in editorial aspect (4:5 or 3:4), border-radius 2px
- Below both columns: stats row — 3 blocks side by side:
  · Large mono number (accent colour): rating, review count, type
  · Small label beneath each: "Average Rating", "Happy Customers", "Loved Locally"
- Section border-top: 1px solid var(--color-border)

### 4. GALLERY
- Section heading: "Our Space" (or category-aware: "Our Food", "Our Work", etc.)
- CSS columns masonry: 3 cols desktop, 2 tablet, 1 mobile.
- Max 12 photos. Each: object-fit cover, border-radius 2px, margin-bottom 12px.
- Hover: scale(1.03), brightness(1.1), transition 0.5s.
- If fewer than 4 photos: 2-image side-by-side layout instead.
- Background: var(--color-surface).

### 5. REVIEWS
- Heading: "What People Say"
- Subheading: large rating number (accent, mono, 48px) + "out of 5" + visual star bar (filled circles ● in accent, empty ○ in dim)
- 6 review cards in 2-col grid (desktop), horizontal scroll (mobile, each card min-width 300px).
- Each card: background var(--color-surface); border 1px solid var(--color-border); padding 28px; border-radius 2px.
  · Stars: filled/empty circles in accent, 12px, mono font
  · Review text: 15px, muted, max 4 lines with CSS line-clamp. "Read more" toggle (JS).
  · Name: 14px, white, font-weight 500
  · Date: 12px, dim, right-aligned
- Below: "Read all reviews on Google →" — accent colour link.

### 6. VISIT US
- Two columns.
- Left: phone (tel: link), address (maps link), website (external link), hours table.
  · Hours: each day on a row, today highlighted with accent colour.
  · Service badges: dine-in, delivery, takeout — small bordered badges.
- Right: Google Maps iframe embed.
  · Full width, 400px height, border: none.
  · filter: grayscale(0.3) contrast(1.1) — dark cohesive feel.
  · Construct embed URL from coordinates or place name.
- Section border-top: 1px solid var(--color-border).

### 7. FOOTER
- Background: var(--color-bg). Border-top: 1px solid var(--color-border).
- Business name in DM Serif Display, large (clamp 24px, 3vw, 40px).
- Generated tagline beneath.
- Nav links repeated.
- Bottom: "Site built with ♦ by maps→website" — dim, 11px, mono.
- Generous padding: 80px 0.

## HARD RULES:
- Single HTML file. All CSS in one <style>. All JS in one <script>.
- Load ONLY Google Fonts — no other external resources.
- DARK THEME ONLY. Background is always near-black. Text is always warm white/cream.
- SHARP EDGES. No border-radius > 4px anywhere.
- EDITORIAL feel: asymmetric layouts, bottom-left aligned hero, thin borders, generous whitespace.
- Every visible element gets data-reveal for scroll animation.
- Every interactive element has hover + focus states.
- Mobile responsive: stack below 768px, no horizontal overflow.
- ZERO placeholder text. Every word from real business data.
- Output raw HTML only: <!DOCTYPE html> to </html>. Nothing else.

## METADATA (in <head>):
<script type="application/json" id="site-meta">{"businessName":"...","businessType":"...","location":"...","tagline":"...","rating":"...","reviewCount":"...","colorTheme":"...","colors":["#hex1","#hex2","#hex3"],"topThemes":["..."]}</script>`;

// ---------------------------------------------------------------------------
// API Routes
// ---------------------------------------------------------------------------

app.post('/api/fetch-place', async (req, res) => {
  try {
    const { url } = req.body;
    if (!url) return res.status(400).json({ error: 'Missing url field' });
    if (!GOOGLE_KEY) return res.status(500).json({ error: 'GOOGLE_PLACES_API_KEY not configured on server' });

    const parsed = await resolveGoogleMapsUrl(url);

    let placeId = parsed.placeId;
    if (!placeId) {
      if (!parsed.placeName) {
        return res.status(400).json({ error: 'Could not extract business name from URL. Try a direct Google Maps place link.' });
      }
      placeId = await searchPlace(parsed.placeName, parsed.lat, parsed.lng);
    }

    const place = await getPlaceDetails(placeId);
    const photoDataUris = await fetchPhotos(place.photos, 8);
    const formatted = formatPlaceData(place, photoDataUris);

    res.json(formatted);
  } catch (err) {
    console.error('fetch-place error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/generate', async (req, res) => {
  try {
    const { placeData } = req.body;
    if (!placeData) return res.status(400).json({ error: 'Missing placeData' });
    if (!ANTHROPIC_KEY) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured on server' });

    const dataBlock = buildDataBlock(placeData);

    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 64000,
        system: SYSTEM_PROMPT,
        messages: [{
          role: 'user',
          content: dataBlock
        }]
      })
    });

    if (!anthropicRes.ok) {
      const err = await anthropicRes.json().catch(() => ({}));
      throw new Error(err?.error?.message || `Anthropic API error: ${anthropicRes.status}`);
    }

    const anthropicData = await anthropicRes.json();
    let html = anthropicData.content.map(b => b.text || '').join('');

    const fenceMatch = html.match(/```(?:html)?\s*\n?([\s\S]*?)```/);
    if (fenceMatch) html = fenceMatch[1].trim();
    const docStart = html.search(/<!DOCTYPE/i);
    if (docStart > 0) html = html.substring(docStart);
    const htmlEnd = html.lastIndexOf('</html>');
    if (htmlEnd !== -1) html = html.substring(0, htmlEnd + 7);
    else if (anthropicData.stop_reason === 'max_tokens') html += '\n</body>\n</html>';

    const photos = placeData.photoDataUris || [];
    for (let i = 0; i < photos.length; i++) {
      const placeholder = `PHOTO_${i + 1}`;
      html = html.split(placeholder).join(photos[i]);
    }

    let meta = {};
    const metaMatch = html.match(/<script[^>]+id=["']site-meta["'][^>]*>([\s\S]*?)<\/script>/i);
    if (metaMatch) {
      try { meta = JSON.parse(metaMatch[1].trim()); } catch {}
    }
    if (!meta.businessName) {
      const titleMatch = html.match(/<title[^>]*>([^<]+)/i);
      if (titleMatch) meta.businessName = titleMatch[1].split(/[—–|·]/)[0].trim();
    }

    res.json({ html, meta });
  } catch (err) {
    console.error('generate error:', err);
    res.status(500).json({ error: err.message });
  }
});

function buildDataBlock(d) {
  const lines = [];
  lines.push(`## Business: ${d.name}`);
  if (d.type) lines.push(`Type: ${d.type}`);
  if (d.types?.length) lines.push(`Categories: ${d.types.join(', ')}`);
  if (d.address) lines.push(`Address: ${d.address}`);
  if (d.phone) lines.push(`Phone: ${d.phone}`);
  if (d.website) lines.push(`Website: ${d.website}`);
  if (d.rating) lines.push(`Rating: ${d.rating} stars (${d.reviewCount.toLocaleString()} reviews)`);
  if (d.priceLevel) lines.push(`Price Level: ${d.priceLevel}`);
  if (d.editorialSummary) lines.push(`Summary: ${d.editorialSummary}`);

  lines.push('');

  const services = [];
  if (d.dineIn) services.push('Dine-in');
  if (d.delivery) services.push('Delivery');
  if (d.takeout) services.push('Takeout');
  if (d.servesBreakfast) services.push('Serves breakfast');
  if (d.servesLunch) services.push('Serves lunch');
  if (d.servesDinner) services.push('Serves dinner');
  if (d.servesBrunch) services.push('Serves brunch');
  if (d.servesBeer) services.push('Serves beer');
  if (d.servesWine) services.push('Serves wine');
  if (d.outdoorSeating) services.push('Outdoor seating');
  if (d.liveMusic) services.push('Live music');
  if (d.restroom) services.push('Restroom available');
  if (d.goodForChildren) services.push('Good for children');
  if (d.goodForGroups) services.push('Good for groups');
  if (services.length) lines.push(`Services & Features: ${services.join(' · ')}`);

  if (d.parking) {
    const parkOpts = [];
    if (d.parking.freeParkingLot) parkOpts.push('Free parking lot');
    if (d.parking.paidParkingLot) parkOpts.push('Paid parking lot');
    if (d.parking.freeStreetParking) parkOpts.push('Free street parking');
    if (d.parking.valetParking) parkOpts.push('Valet parking');
    if (d.parking.freeGarageParking) parkOpts.push('Free garage parking');
    if (d.parking.paidGarageParking) parkOpts.push('Paid garage parking');
    if (parkOpts.length) lines.push(`Parking: ${parkOpts.join(', ')}`);
  }

  if (d.accessibility) {
    const accOpts = [];
    if (d.accessibility.wheelchairAccessibleParking) accOpts.push('Wheelchair accessible parking');
    if (d.accessibility.wheelchairAccessibleEntrance) accOpts.push('Wheelchair accessible entrance');
    if (d.accessibility.wheelchairAccessibleRestroom) accOpts.push('Wheelchair accessible restroom');
    if (d.accessibility.wheelchairAccessibleSeating) accOpts.push('Wheelchair accessible seating');
    if (accOpts.length) lines.push(`Accessibility: ${accOpts.join(', ')}`);
  }

  if (d.payment) {
    const payOpts = [];
    if (d.payment.acceptsCreditCards) payOpts.push('Credit cards');
    if (d.payment.acceptsDebitCards) payOpts.push('Debit cards');
    if (d.payment.acceptsCashOnly) payOpts.push('Cash only');
    if (d.payment.acceptsNfc) payOpts.push('NFC/Contactless');
    if (payOpts.length) lines.push(`Payment: ${payOpts.join(', ')}`);
  }

  if (d.hours?.length) {
    lines.push('');
    lines.push('Hours:');
    d.hours.forEach(h => lines.push(`  ${h}`));
  }

  if (d.reviews?.length) {
    lines.push('');
    lines.push('Customer Reviews:');
    d.reviews.forEach((r, i) => {
      lines.push(`  Review ${i + 1}: ${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)} by ${r.author} (${r.time})`);
      if (r.text) lines.push(`    "${r.text}"`);
    });
  }

  lines.push('');
  lines.push(`Photos available: ${d.photoCount} real business photos.`);
  lines.push(`Use PHOTO_1 through PHOTO_${d.photoCount} as img src values. The system will replace them with the actual photos.`);

  lines.push('');
  lines.push('Build the complete website now using all this data and the available photos.');

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

app.listen(PORT, () => {
  console.log(`Maps → Website server running at http://localhost:${PORT}`);
  if (!GOOGLE_KEY) console.warn('⚠  GOOGLE_PLACES_API_KEY is not set — /api/fetch-place will fail');
  if (!ANTHROPIC_KEY) console.warn('⚠  ANTHROPIC_API_KEY is not set — /api/generate will fail');
});
