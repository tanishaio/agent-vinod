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

const SYSTEM_PROMPT = `You build jaw-droppingly beautiful websites from Google Maps data. Every site you produce looks like a $10,000 agency build — not a template, not generic. Real "aha" moments.

## MANDATORY CSS FOUNDATION — copy this into every site:

:root must define: --primary, --primary-dark, --secondary, --bg, --bg-alt, --text, --text-light, --radius (24px), --radius-pill (999px).

### BASE RESETS:
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
html { scroll-behavior: smooth; }
body { font-family: var(--body-font); background: var(--bg); color: var(--text); line-height: 1.6; overflow-x: hidden; }
img { display: block; max-width: 100%; height: auto; }
section { position: relative; overflow: hidden; }

### SCROLL REVEAL — include this JS:
const io = new IntersectionObserver((entries) => { entries.forEach(e => { if (e.isIntersecting) { e.target.classList.add('in-view'); io.unobserve(e.target); }});}, { threshold: 0.12 });
document.querySelectorAll('.reveal').forEach(el => io.observe(el));

CSS for .reveal: opacity: 0; transform: translateY(44px); transition: opacity 0.85s cubic-bezier(0.16,1,0.3,1), transform 0.85s cubic-bezier(0.16,1,0.3,1);
.reveal.in-view: opacity: 1; transform: none;
Stagger children: .reveal-stagger > * { opacity: 0; transform: translateY(30px); transition: opacity 0.7s cubic-bezier(0.16,1,0.3,1), transform 0.7s cubic-bezier(0.16,1,0.3,1); }
.reveal-stagger.in-view > *:nth-child(1) { transition-delay: 0s; opacity: 1; transform: none; }
...nth-child(2) delay 0.1s, nth-child(3) 0.2s, nth-child(4) 0.3s, etc.

### MARQUEE — include this in every site between hero and about:
<div class="marquee" style="overflow:hidden;white-space:nowrap;background:var(--primary);color:var(--bg);padding:14px 0;font-family:var(--display-font);font-size:clamp(1rem,2vw,1.4rem);letter-spacing:0.1em;text-transform:uppercase;">
  <div style="display:inline-block;animation:scroll 25s linear infinite;">
    TEXT ★ TEXT ★ TEXT ★ TEXT ★ TEXT ★ TEXT ★ TEXT ★ TEXT ★ TEXT ★ TEXT ★ TEXT ★ TEXT ★
  </div>
</div>
@keyframes scroll { 0% { transform: translateX(0); } 100% { transform: translateX(-50%); } }
Replace TEXT with "business name · tagline". Repeat enough times that the div is 200vw wide.

### WAVY DIVIDER SVG — put between alternating sections:
<svg viewBox="0 0 1440 100" preserveAspectRatio="none" style="display:block;width:100%;height:60px;"><path d="M0,40 C360,100 1080,0 1440,60 L1440,100 L0,100Z" fill="FILL_COLOR"/></svg>
Vary the wave shape. Use the next section's background colour as fill.

## COLOUR RULES:
Pick 2-3 bold colours that match the business personality. Use them HARD:
- Hero: full-bleed photo with gradient overlay (linear-gradient(160deg, var(--primary) 0%, rgba(0,0,0,0.4) 100%))
- Alternate light/dark sections: bg, bg-alt, primary, bg, primary-dark
- At LEAST 3 sections have coloured backgrounds (not white)
- Buttons: background var(--primary); color var(--bg); border-radius var(--radius-pill); padding 14px 32px; font-weight 600; transition all 0.25s; on hover translateY(-2px) and brighter background

## TYPOGRAPHY:
Load 2 Google Fonts: one display (headings), one body.
h1: font-family var(--display-font); font-size clamp(3.5rem, 10vw, 8rem); line-height 0.95; letter-spacing -0.02em; font-weight 800-900.
h2: font-family var(--display-font); font-size clamp(2rem, 5vw, 4rem); line-height 1.05;
body text: 16-18px, line-height 1.7.
NEVER use Arial, Helvetica, Times, Roboto, Inter, system fonts.

## PHOTO USAGE:
PHOTO_1 through PHOTO_N are available (count is in the data). Use src="PHOTO_1" exactly.
- Hero: PHOTO_1 as full-width background image with dark gradient overlay and white text on top.
  Style: background-image: linear-gradient(160deg, rgba(var(--primary-rgb),0.85), rgba(0,0,0,0.5)), url(PHOTO_1); background-size: cover; background-position: center; min-height: 100vh;
- About section: PHOTO_2 in a rounded or arch-shaped container (border-radius: var(--radius) or 50% 50% 0 0 for arch)
- Gallery: PHOTO_3 through PHOTO_N in a creative grid with mixed sizes (use grid-template-rows: masonry or manual spans)
- All images: object-fit: cover; border-radius: var(--radius); loading="lazy" (except hero)

## REQUIRED SECTIONS — every site must have ALL of these:

1. NAV: position sticky; top 0; z-index 100; backdrop-filter blur(16px); background rgba(bg, 0.85); transition padding 0.3s. Business name in display font as wordmark. Links to sections. Pill-shaped CTA button. Add JS to shrink on scroll.

2. HERO: min-height 100vh. PHOTO_1 as background with gradient overlay. Business name in MASSIVE type (h1, clamp 3.5rem to 8rem). Tagline. Rating badge as a pill (backdrop-filter blur, semi-transparent bg). Two buttons. Add class="reveal" on content elements for entrance animation.

3. MARQUEE: as defined above. Right after hero.

4. ABOUT: padding 6rem 0. Two-column layout (60/40 on desktop, stacked on mobile). Left: text written from reviews/description data. Right: PHOTO_2 in arch or rounded container. Include a stats row: rating + review count + years or type — each in large bold display font number.

5. MENU/SERVICES: padding 6rem 0; background var(--bg-alt). CSS Grid with gap 1.5rem. Cards with border-radius var(--radius); padding 2rem; background white or var(--bg); border 2px solid rgba(0,0,0,0.06). On hover: transform translateY(-6px); box-shadow 0 20px 40px rgba(0,0,0,0.1). Use photos in some cards if available. "Popular" badge as a pill with background var(--primary).

6. GALLERY: if 4+ photos, display in a creative CSS Grid: grid-template-columns repeat(3, 1fr) with some items spanning 2 cols or 2 rows. All images border-radius var(--radius), object-fit cover. On mobile: single column.

7. HIGHLIGHTS: bold coloured background (var(--primary) or var(--primary-dark)). White text. Feature cards or icon grid. Each highlight from the data (rooftop, live music, cocktails, etc).

8. TESTIMONIALS: background var(--bg-alt). 3-4 real verbatim reviews. Large decorative quotation mark (font-size 6rem, opacity 0.15, position absolute). Card layout. Each card shows stars, quote text, reviewer name, date.

9. CONTACT: two-column. Left: address, phone (as tel: link), hours in clean list. Right: service options as pills/badges + parking info. Clean and functional.

10. FOOTER: background var(--primary-dark) or var(--primary); color light. Business name in display font, tagline, phone, address, copyright. Wide padding.

## HARD RULES:
- Single HTML file, all CSS in <style>, all JS in <script>
- Google Fonts only — no other external resources
- CSS custom properties for theming
- Mobile responsive: stack columns below 768px
- class="reveal" on every heading, card, paragraph, image — EVERYTHING animates in
- Every button and link has a hover state with transition
- ZERO placeholder text. Every word comes from the actual business data
- Output ONLY raw HTML: start with <!DOCTYPE html>, end with </html>
- No markdown fences, no explanation, no text before or after

## METADATA in <head>:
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
