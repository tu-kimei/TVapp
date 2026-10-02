#!/usr/bin/env node
/*
 * Generates playlists/archive-org.m3u from the Internet Archive.
 *
 * Only named, curated public-domain collections are used. The obvious
 * candidate — `feature_films`, 28k items — is NOT usable: it is open to user
 * uploads and is full of rips of commercial films ("Shukriya 2004 HEVC X265",
 * "Dulhan Hum Le Jayenge 2000 DVDrip"), so pointing the app at it would ship
 * pirated material. The collections below are archive-curated.
 *
 * Output is MP4, not HLS: the TV reports canPlayType('video/mp4;
 * codecs="avc1.4d401f,mp4a.40.2"') === 'probably', and main.js prefers the
 * native player on Tizen, so a plain progressive MP4 plays with no extra code.
 *
 * Usage:  node tools/build-archive-playlist.cjs [itemsPerCollection]
 */
'use strict';

const fs = require('fs');
const path = require('path');

const COLLECTIONS = [
    { id: 'prelinger', group: 'Archive · Prelinger' },
    { id: 'universal_newsreels', group: 'Archive · Newsreels' },
    { id: 'classic_cartoons', group: 'Archive · Cartoons' }
];

const PER_COLLECTION = Number(process.argv[2]) || 120;
const CONCURRENCY = 10;
const OUT = path.join(__dirname, '..', 'playlists', 'archive-org.m3u');

async function getJson(url) {
    const res = await fetch(url, { headers: { 'User-Agent': 'TVapp-playlist-builder' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
}

async function listCollection(id, rows) {
    const url = 'https://archive.org/advancedsearch.php'
        + '?q=' + encodeURIComponent(`collection:(${id}) AND mediatype:(movies)`)
        + '&fl%5B%5D=identifier&fl%5B%5D=title&fl%5B%5D=year'
        + '&sort%5B%5D=' + encodeURIComponent('downloads desc')
        + '&rows=' + rows + '&output=json';
    const d = await getJson(url);
    return d.response.docs.filter(x => x.identifier && x.title);
}

// Prefer Archive's own normalised derivative (".ia.mp4" / "h.264 IA"): it is
// re-encoded to a consistent profile, where originals can be anything the
// uploader had. Falls back to any MP4, then gives up — no point emitting an
// entry the TV cannot decode.
function pickMp4(files) {
    const mp4s = files.filter(f => /\.mp4$/i.test(f.name || ''));
    if (!mp4s.length) return null;
    const derivative = mp4s.find(f => /h\.264 ia/i.test(f.format || '') || /\.ia\.mp4$/i.test(f.name));
    return derivative || mp4s.sort((a, b) => Number(a.size || 0) - Number(b.size || 0))[0];
}

async function resolveItem(doc, group) {
    try {
        const meta = await getJson('https://archive.org/metadata/' + encodeURIComponent(doc.identifier));
        const file = pickMp4(meta.files || []);
        if (!file) return null;
        const year = doc.year ? ` (${doc.year})` : '';
        return {
            name: String(doc.title).replace(/[\r\n,]+/g, ' ').trim().slice(0, 90) + year,
            group,
            logo: 'https://archive.org/services/img/' + encodeURIComponent(doc.identifier),
            url: 'https://archive.org/download/' + encodeURIComponent(doc.identifier)
                 + '/' + encodeURIComponent(file.name)
        };
    } catch (e) {
        return null;
    }
}

async function mapLimit(items, limit, fn) {
    const out = [];
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (i < items.length) {
            const idx = i++;
            out[idx] = await fn(items[idx]);
        }
    }));
    return out;
}

(async () => {
    const entries = [];
    for (const col of COLLECTIONS) {
        process.stdout.write(`  ${col.id}: liệt kê... `);
        const docs = await listCollection(col.id, PER_COLLECTION);
        process.stdout.write(`${docs.length} mục, lấy metadata... `);
        const resolved = (await mapLimit(docs, CONCURRENCY, d => resolveItem(d, col.group))).filter(Boolean);
        console.log(`${resolved.length} có MP4`);
        entries.push(...resolved);
    }

    if (!entries.length) {
        console.error('Không lấy được mục nào — không ghi file để tránh phá playlist đang dùng.');
        process.exit(1);
    }

    const lines = ['#EXTM3U'];
    for (const e of entries) {
        lines.push(`#EXTINF:-1 tvg-logo="${e.logo}" group-title="${e.group}", ${e.name}`);
        lines.push(e.url);
    }
    fs.writeFileSync(OUT, lines.join('\n') + '\n');
    console.log(`\n  => ${entries.length} mục -> ${path.relative(path.join(__dirname, '..'), OUT)}`
        + ` (${(fs.statSync(OUT).size / 1024).toFixed(0)} KB)`);
})().catch(e => { console.error('Lỗi:', e.message); process.exit(1); });
