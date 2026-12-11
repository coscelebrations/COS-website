#!/usr/bin/env node
// Builds /reviews/index.html from the "Website Feed" tab of the reviews Google Sheet.
//
// Runs on every Netlify build (netlify.toml [build] command). The weekly
// "Weekly reviews" build hook triggers a build after new reviews land in the
// sheet, so the page refreshes itself. No npm dependencies - plain Node 18+.
//
//   node scripts/build-reviews.mjs            download, fall back if needed, build
//   node scripts/build-reviews.mjs --offline  skip the download, use the saved copy
//
// If the download fails (network, Google error page, too few rows, wrong columns)
// the build uses scripts/reviews/website-feed.csv, the last good copy committed to
// the repo, so a Sheets hiccup can never break a deploy. A successful download
// overwrites that copy - run this locally and commit it now and then to keep the
// fallback fresh (Netlify's copy is thrown away after each build).
//
// The page is fully static: every review is in the HTML for Google to read. The
// JavaScript on the page only filters and paginates what is already there.
// No review / AggregateRating schema on purpose: Google does not allow star
// markup for a business's own reviews of itself.
//
// Added 2026-12-11.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FEED_URL = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vSYMIrwI3dZEUG5wOgKyQQxFGa1Smp_wphQusS-Wmt9xNkhI3Cw3K9zKnRsq4g5nj45Qw0E8fltS-cU/pub?gid=902894031&single=true&output=csv';
const FALLBACK = join(ROOT, 'scripts/reviews/website-feed.csv');
const TEMPLATE = join(ROOT, 'scripts/reviews/template.html');
const OUT = join(ROOT, 'reviews/index.html');

const COLUMNS = ['Platform', 'Reviewer', 'Review date', 'Stars', 'Title', 'Review', 'People mentioned', 'Venue mentioned', 'Same review also on'];
const MIN_ROWS = 100;          // fewer than this = something went wrong upstream; use the fallback
const SAME_COUPLE_DAYS = 10;   // same first name, different text, posted this close = same couple

// Team filter pills, in order. Anyone not listed here (Marc, Ian, guest musicians)
// gets no pill and no tag, but their reviews still show.
const PEOPLE = [
  { name: 'Corey', slug: 'corey', label: 'Corey' },
  { name: 'CJ', slug: 'cj', label: 'CJ' },
  { name: 'Noah', slug: 'noah', label: 'Noah' },
  { name: 'Greg', slug: 'greg', label: 'Greg' },
  { name: 'Kyle', slug: 'kyle', label: 'Kyle (Client Services)' },
];
const PLATFORMS = [
  { name: 'Google', slug: 'google' },
  { name: 'The Knot', slug: 'the-knot' },
  { name: 'WeddingWire', slug: 'weddingwire' },
  { name: 'Zola', slug: 'zola' },
];
const PAGE_SIZE = 24;

// ---------------------------------------------------------------- CSV
function parseCSV(text) {
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false;
      } else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const header = rows.shift().map(h => h.trim().replace(/^﻿/, ''));
  return { header, records: rows.filter(r => r.some(v => v.trim())).map(r => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()]))) };
}

function validate(text) {
  if (!text || /^\s*<(!doctype|html)/i.test(text)) throw new Error('got HTML, not CSV');
  const parsed = parseCSV(text);
  const missing = COLUMNS.filter(c => !parsed.header.includes(c));
  if (missing.length) throw new Error('missing columns: ' + missing.join(', '));
  if (parsed.records.length < MIN_ROWS) throw new Error(`only ${parsed.records.length} rows (need ${MIN_ROWS}+)`);
  return parsed;
}

async function loadFeed() {
  if (!process.argv.includes('--offline')) {
    try {
      const res = await fetch(FEED_URL, { redirect: 'follow', signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = await res.text();
      const parsed = validate(text);
      writeFileSync(FALLBACK, text);
      console.log(`[reviews] downloaded ${parsed.records.length} rows from the sheet`);
      return { parsed, source: 'sheet' };
    } catch (err) {
      console.warn(`[reviews] WARNING: download failed (${err.message}) - using the saved copy`);
    }
  }
  const parsed = validate(readFileSync(FALLBACK, 'utf8'));
  console.log(`[reviews] using saved copy: ${parsed.records.length} rows`);
  return { parsed, source: 'fallback' };
}

// ---------------------------------------------------------------- helpers
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const norm = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
const slug = s => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const splitList = s => s.split(',').map(x => x.trim()).filter(Boolean);

// Escape for HTML, and turn every non-ASCII character into a numeric entity
// (CLAUDE.md Rule #15 - raw curly quotes / emoji / dashes have shown up garbled).
function esc(s) {
  let out = '';
  for (const ch of String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')) {
    const cp = ch.codePointAt(0);
    out += cp > 126 ? `&#${cp};` : ch;
  }
  return out;
}

// "2026-12-10" / "2026-11" / "2025" / "" -> { precision, key, label, day }
function parseDate(raw) {
  const m = raw.match(/^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?/);
  if (!m) return { precision: 0, key: '0000-00-00', label: '', day: null };
  const [, y, mo, d] = m;
  if (d) return { precision: 3, key: `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`, label: `${MONTHS[+mo - 1]} ${y}`, day: Date.UTC(+y, +mo - 1, +d) / 864e5 };
  // Partial dates sort mid-period so they don't all jump ahead of the full dates around them.
  if (mo) return { precision: 2, key: `${y}-${mo.padStart(2, '0')}-15`, label: `${MONTHS[+mo - 1]} ${y}`, day: null, ym: `${y}-${mo.padStart(2, '0')}` };
  return { precision: 1, key: `${y}-07-01`, label: y, day: null };
}

// "Shelly Calabrese" -> "Shelly C.", "Kaete K" -> "Kaete K.", "Fred and A." -> "Fred & A."
function displayName(raw) {
  const s = raw.replace(/\s+/g, ' ').trim();
  if (/\s(and|&)\s/i.test(s)) return s.replace(/\s+and\s+/i, ' & ');
  const parts = s.split(' ');
  // "carianne" / "CARIANNE" -> "Carianne" (leave mixed case like "McKenzie" alone)
  const p0 = parts[0];
  const first = p0 === p0.toLowerCase() || p0 === p0.toUpperCase() ? p0[0].toUpperCase() + p0.slice(1).toLowerCase() : p0;
  if (parts.length === 1) return first;
  const last = parts[parts.length - 1].replace(/[^A-Za-zÀ-ɏ]/g, '');
  return last ? `${first} ${last[0].toUpperCase()}.` : first;
}
const firstName = raw => norm(raw.trim().split(/\s+/)[0] || '');
// More informative name wins: has a surname, then longer.
const nameScore = n => (n.trim().split(/\s+/).length > 1 ? 100 : 0) + n.length;

function joinList(items) {
  if (items.length <= 1) return items.join('');
  return items.slice(0, -1).join(', ') + ' and ' + items[items.length - 1];
}

// ---------------------------------------------------------------- build the list
function buildReviews(records) {
  // 1. Same review text on several sites -> one card.
  const groups = new Map();
  for (const r of records) {
    const k = norm(r.Review);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }

  const items = [];
  for (const rows of groups.values()) {
    // Primary row: most precise date, then has a title, then fuller name.
    const ranked = [...rows].sort((a, b) =>
      parseDate(b['Review date']).precision - parseDate(a['Review date']).precision ||
      (b.Title ? 1 : 0) - (a.Title ? 1 : 0) ||
      nameScore(b.Reviewer) - nameScore(a.Reviewer));
    const p = ranked[0];
    const bestName = [...rows].sort((a, b) => nameScore(b.Reviewer) - nameScore(a.Reviewer))[0].Reviewer;
    const title = p.Title || ranked.find(r => r.Title)?.Title || '';
    const platforms = new Set();
    for (const r of rows) { platforms.add(r.Platform); splitList(r['Same review also on']).forEach(x => platforms.add(x)); }
    const also = PLATFORMS.map(x => x.name).filter(n => n !== p.Platform && platforms.has(n));
    const people = new Set(rows.flatMap(r => splitList(r['People mentioned'])));
    const venues = new Set(rows.flatMap(r => splitList(r['Venue mentioned'])));
    items.push({
      platform: p.Platform, reviewer: bestName, name: displayName(bestName), first: firstName(bestName),
      date: parseDate(p['Review date']), stars: Math.max(1, Math.min(5, parseInt(p.Stars, 10) || 5)),
      title, text: p.Review, also, platforms: [p.Platform, ...also],
      people: PEOPLE.filter(x => people.has(x.name)), venues: [...venues],
    });
  }

  // 2. Same couple, different text on different sites -> keep the longest.
  const sameCouple = (a, b) => {
    if (!a.first || a.first !== b.first) return false;
    if (a.date.day != null && b.date.day != null) return Math.abs(a.date.day - b.date.day) <= SAME_COUPLE_DAYS;
    const ymA = a.date.ym || (a.date.precision === 3 ? a.date.key.slice(0, 7) : null);
    const ymB = b.date.ym || (b.date.precision === 3 ? b.date.key.slice(0, 7) : null);
    return a.date.precision !== b.date.precision && ymA && ymA === ymB; // e.g. Google "2026-11" vs Knot "2026-11-03"
  };
  const kept = [], dropped = [];
  for (const it of [...items].sort((a, b) => b.text.length - a.text.length)) {
    const twin = kept.find(k => sameCouple(k, it));
    if (twin) {
      dropped.push({ it, twin });
      // Same couple, so carry over who/where they mentioned (keeps filters complete).
      twin.people = PEOPLE.filter(p => twin.people.includes(p) || it.people.includes(p));
      twin.venues = [...new Set([...twin.venues, ...it.venues])];
      // Kept "Danielle" but the twin was "Danielle W" -> show "Danielle W."
      if (nameScore(it.reviewer) >= 100 && nameScore(twin.reviewer) < 100) { twin.reviewer = it.reviewer; twin.name = displayName(it.reviewer); }
    } else kept.push(it);
  }

  // 3. Newest first.
  kept.sort((a, b) => b.date.key.localeCompare(a.date.key) || b.text.length - a.text.length);
  return { reviews: kept, dropped, duplicateRows: records.length - items.length };
}

// ---------------------------------------------------------------- render
const STAR = '&#9733;';
function stars(n) {
  return `<span class="rv-stars" role="img" aria-label="${n} out of 5 stars">${STAR.repeat(n)}${n < 5 ? `<span class="rv-star-off">${STAR.repeat(5 - n)}</span>` : ''}</span>`;
}

function card(r) {
  const paras = r.text.split(/\n\s*\n|\n/).map(s => s.trim()).filter(Boolean).map(s => `<p>${esc(s)}</p>`).join('');
  const venueSlugs = r.venues.map(slug);
  const tags = [
    ...r.people.map(p => `<span class="rv-tag">${esc(p.name)}</span>`),
    ...r.venues.map(v => `<span class="rv-tag rv-tag-venue">${esc(v)}</span>`),
  ].join('');
  const long = r.text.length > 380;
  return `      <article class="rv-card" data-people="${r.people.map(p => p.slug).join(' ')}" data-venues="${venueSlugs.join(' ')}" data-platforms="${r.platforms.map(n => slug(n)).join(' ')}">
        <div class="rv-top">${stars(r.stars)}<span class="rv-platform">${esc(r.platform)}</span></div>
        ${r.title ? `<h3 class="rv-title">${esc(r.title)}</h3>` : ''}
        <div class="rv-text">${paras}</div>
        ${long ? '<button type="button" class="rv-more" aria-expanded="false">Read full review</button>' : ''}
        ${r.also.length ? `<p class="rv-also">Also posted on ${esc(joinList(r.also))}</p>` : ''}
        ${tags ? `<div class="rv-tags">${tags}</div>` : ''}
        <p class="rv-by">${esc(r.name)}${r.date.label ? ` &middot; ${esc(r.date.label)}` : ''}</p>
      </article>`;
}

function render(reviews, meta) {
  const venues = [...new Set(reviews.flatMap(r => r.venues))].sort((a, b) => a.localeCompare(b));
  const pill = (group, value, label, pressed) =>
    `<button type="button" class="rv-pill" data-group="${group}" data-value="${value}" aria-pressed="${pressed}">${esc(label)}</button>`;
  const fill = {
    PEOPLE_PILLS: [pill('person', '', 'All', true), ...PEOPLE.map(p => pill('person', p.slug, p.label, false))].join('\n          '),
    PLATFORM_PILLS: [pill('platform', '', 'All', true), ...PLATFORMS.map(p => pill('platform', p.slug, p.name, false))].join('\n          '),
    VENUE_OPTIONS: ['<option value="">All venues</option>', ...venues.map(v => `<option value="${slug(v)}">${esc(v)}</option>`)].join('\n            '),
    CARDS: reviews.map(card).join('\n'),
    COUNT: String(reviews.length),
    PAGE_SIZE: String(PAGE_SIZE),
    BUILD_NOTE: `Built ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC from ${meta.source === 'sheet' ? 'the live sheet' : 'the saved copy'}: ${meta.rows} rows, ${reviews.length} shown.`,
  };
  let html = readFileSync(TEMPLATE, 'utf8');
  for (const [k, v] of Object.entries(fill)) html = html.split(`{{${k}}}`).join(v);
  const left = html.match(/\{\{[A-Z_]+\}\}/);
  if (left) throw new Error('template placeholder not filled: ' + left[0]);
  return html;
}

// ---------------------------------------------------------------- main
const { parsed, source } = await loadFeed();
const { reviews, dropped, duplicateRows } = buildReviews(parsed.records);
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, render(reviews, { source, rows: parsed.records.length }));
console.log(`[reviews] ${parsed.records.length} rows -> ${duplicateRows} cross-posted copies merged -> ${dropped.length} same-couple twins dropped -> ${reviews.length} cards`);
if (process.argv.includes('--verbose')) {
  for (const { it, twin } of dropped) console.log(`  dropped ${it.platform} "${it.reviewer}" ${it.date.key} (${it.text.length} ch), kept ${twin.platform} "${twin.reviewer}" ${twin.date.key} (${twin.text.length} ch)`);
}
console.log(`[reviews] wrote reviews/index.html`);
