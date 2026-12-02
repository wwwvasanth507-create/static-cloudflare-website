# OpenWave Media Studio (Cloudflare Workers)

A full-stack, serverless **Open-Source & Creative Commons Audio, Video, and MP3 Discovery & Studio Platform** running completely on **Cloudflare Workers + Workers Static Assets**.

## Legal & Licensing Architecture

- **Verified Open-License Audio, MP3 & Video**: Aggregates and inspects public-domain and Creative Commons media from **Internet Archive** and **Wikimedia Commons** (plus **Jamendo** when an optional `JAMENDO_CLIENT_ID` secret is configured).
- **Automatic License & Format Analyzer**: Inspects bitrates, formats (`MP3`, `OGG`, `FLAC`, `MP4`, `WebM`), durations, and license metadata (`CC0`, `CC BY`, `CC BY-SA`, `Public Domain`), generating one-click attribution text and legal download links.
- **Official Embed-Only Mode for Proprietary Links**: YouTube and Spotify URLs are resolved strictly via official oEmbed metadata and rendered in `youtube-nocookie.com/embed` / `open.spotify.com/embed` IFrame players. No proprietary streams are scraped, decrypted, or converted to MP3.
- **SSRF-Protected Download Helper**: `/api/download` strictly enforces HTTPS and an explicit allowlist of open-archive hosts (`archive.org`, `upload.wikimedia.org`, `jamendo.com`).

## Features

- **Cloudflare Edge Caching**: `/api/discover`, `/api/search`, and `GET /api/analyze` leverage Cloudflare Cache API (`caches.default`).
- **Audio Studio**: Native ad-free HTML5 audio playback, Media Session API lock-screen controls, playback speed (`0.75x–2x`), 5-band Web Audio Equalizer (`Flat`, `Bass Boost`, `Studio Clarity`, `Warm Vinyl`), and real-time frequency visualizer.
- **Video & Embed Theater**: Native HTML5 video player with Picture-in-Picture (PiP), format/quality switcher, playback speed, and official embed theater.
- **Playlists, Favorites & History**: Saved locally in `localStorage` with JSON export/import backup.

## Project Structure

- `wrangler.jsonc` — Cloudflare Workers + Static Assets configuration
- `src/index.ts` — Edge API router (`/api/health`, `/api/discover`, `/api/search`, `/api/analyze`, `/api/download`)
- `src/analyzer.ts` — Unified URL & license analyzer
- `src/sources/` — Internet Archive, Wikimedia Commons, Jamendo, and official YouTube/Spotify embed adapters
- `src/license.ts` — Creative Commons & Public Domain classification helper
- `src/cache.ts` — Edge caching, security headers, and SSRF URL allowlist
- `public/` — Static SPA frontend (`index.html`, `styles.css`, `app.js`)
- `test/` — Automated unit and API router tests (`node --test`)

## Local Development & Verification

```bash
npm install
npm run typecheck
npm test
npm run dev
```

On Windows PowerShell if `npm.ps1` execution policy is restricted, use `npm.cmd` (e.g., `npm.cmd test`, `npm.cmd run dev`).

### Optional: Enable Jamendo Indie Music Catalog

Create a free Jamendo developer app client ID and set it as a Worker secret:

```bash
npx wrangler secret put JAMENDO_CLIENT_ID
```

## Deploy to Cloudflare Workers

```bash
npx wrangler login
npm run deploy
```
