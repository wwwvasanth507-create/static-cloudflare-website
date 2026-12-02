import test from 'node:test';
import assert from 'node:assert/strict';

import { isAllowedMediaProxyUrl } from '../src/cache.ts';
import { classifyOpenLicense } from '../src/license.ts';
import { buildArchiveMediaItem } from '../src/sources/archive.ts';
import { analyzeOfficialEmbed, parseOfficialEmbedUrl } from '../src/sources/embeds.ts';
import { mapWikimediaPageToItem } from '../src/sources/wikimedia.ts';

test('classifyOpenLicense identifies CC-BY, CC0, Public Domain, and restricted licenses', () => {
  const ccBy = classifyOpenLicense({
    licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    title: 'Solar Drift',
    creator: 'Alex',
    sourceLabel: 'Internet Archive',
  });
  assert.equal(ccBy.classification, 'cc-by');
  assert.equal(ccBy.downloadAllowed, true);
  assert.equal(ccBy.commercialUse, true);

  const pd = classifyOpenLicense({
    licenseName: 'Public Domain Mark 1.0',
    title: 'Apollo 11',
    creator: 'NASA',
    sourceLabel: 'Internet Archive',
  });
  assert.equal(pd.classification, 'public-domain');
  assert.equal(pd.downloadAllowed, true);

  const restricted = classifyOpenLicense({
    licenseName: 'All Rights Reserved',
    title: 'Private Track',
    creator: 'Label',
    sourceLabel: 'Archive',
  });
  assert.equal(restricted.downloadAllowed, false);
});

test('buildArchiveMediaItem extracts ranked MP3/OGG formats and rejects restricted collections', () => {
  const item = buildArchiveMediaItem(
    'sample-ambient-01',
    {
      title: 'Orbital Resonance',
      creator: 'Netlabel Artist',
      mediatype: 'audio',
      licenseurl: 'https://creativecommons.org/licenses/by/4.0/',
      year: '2024',
      collection: ['netlabels', 'opensource_audio'],
    },
    [
      { name: 'cover.jpg', format: 'JPEG' },
      { name: 'track.ogg', format: 'Ogg Vorbis', size: '3100000', length: '03:20' },
      { name: 'track.mp3', format: 'VBR MP3', size: '4800000', bitrate: '192', length: '03:20' },
    ]
  );

  assert.ok(item);
  assert.equal(item.kind, 'audio');
  assert.equal(item.formats[0].format, 'MP3');
  assert.equal(item.durationSeconds, 200);
  assert.equal(item.license.downloadAllowed, true);
  assert.match(item.downloadUrl ?? '', /track\.mp3$/);

  const lendingItem = buildArchiveMediaItem(
    'restricted-book-audio',
    {
      title: 'Restricted Item',
      mediatype: 'audio',
      collection: ['inlibrary'],
    },
    [{ name: 'track.mp3', format: 'VBR MP3' }]
  );
  assert.equal(lendingItem, null);
});

test('mapWikimediaPageToItem maps open-license Wikimedia Commons audio/video', () => {
  const mapped = mapWikimediaPageToItem({
    pageid: 12345,
    title: 'File:Moonlight_Sonata_Open.ogg',
    fullurl: 'https://commons.wikimedia.org/wiki/File:Moonlight_Sonata_Open.ogg',
    imageinfo: [
      {
        url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Moonlight_Sonata_Open.ogg',
        size: 2048000,
        mime: 'audio/ogg',
        mediatype: 'AUDIO',
        duration: 312.4,
        extmetadata: {
          LicenseShortName: { value: 'CC0' },
          LicenseUrl: { value: 'https://creativecommons.org/publicdomain/zero/1.0/' },
          Artist: { value: '<a href="https://example.com">Public Pianist</a>' },
        },
      },
    ],
  });

  assert.ok(mapped);
  assert.equal(mapped.source, 'wikimedia-commons');
  assert.equal(mapped.creator, 'Public Pianist');
  assert.equal(mapped.license.classification, 'cc0');
  assert.equal(mapped.license.downloadAllowed, true);
});

test('parseOfficialEmbedUrl & analyzeOfficialEmbed enforce embed-only mode for YouTube and Spotify', async () => {
  const yt = parseOfficialEmbedUrl('https://youtu.be/aqz-KE-bpKQ');
  assert.ok(yt);
  assert.equal(yt.provider, 'youtube');
  assert.equal(yt.embedUrl, 'https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ');

  const sp = parseOfficialEmbedUrl('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
  assert.ok(sp);
  assert.equal(sp.provider, 'spotify');
  assert.equal(sp.embedUrl, 'https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT');

  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        title: 'Big Buck Bunny 60fps 4K',
        author_name: 'Blender Foundation',
        thumbnail_url: 'https://i.ytimg.com/vi/aqz-KE-bpKQ/hqdefault.jpg',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );

  const embedItem = await analyzeOfficialEmbed('https://www.youtube.com/watch?v=aqz-KE-bpKQ', mockFetch);
  assert.ok(embedItem);
  assert.equal(embedItem.embedOnly, true);
  assert.equal(embedItem.streamUrl, null);
  assert.equal(embedItem.downloadUrl, null);
  assert.equal(embedItem.license.downloadAllowed, false);
});

test('isAllowedMediaProxyUrl prevents SSRF against non-allowlisted or local hosts', () => {
  assert.ok(isAllowedMediaProxyUrl('https://archive.org/download/test/song.mp3'));
  assert.ok(isAllowedMediaProxyUrl('https://upload.wikimedia.org/wikipedia/commons/a/b/c.ogg'));
  assert.equal(isAllowedMediaProxyUrl('http://archive.org/download/test/song.mp3'), null);
  assert.equal(isAllowedMediaProxyUrl('https://127.0.0.1/secret'), null);
  assert.equal(isAllowedMediaProxyUrl('https://169.254.169.254/latest/meta-data/'), null);
  assert.equal(isAllowedMediaProxyUrl('https://youtube.com/watch?v=aqz-KE-bpKQ'), null);
});
