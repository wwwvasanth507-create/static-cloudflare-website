import test from 'node:test';
import assert from 'node:assert/strict';

import { handleApiRequest } from '../src/index.ts';
import type { Env } from '../src/types.ts';

const baseEnv: Env = {
  APP_NAME: 'OpenWave Test',
};

test('GET /api/health returns runtime and legal policy metadata', async () => {
  const req = new Request('https://openwave.example/api/health');
  const res = await handleApiRequest(req, baseEnv);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; runtime: string; sources: { jamendo: boolean } };
  assert.equal(body.ok, true);
  assert.equal(body.runtime, 'cloudflare-workers');
  assert.equal(body.sources.jamendo, false);
});

test('GET /api/search aggregates mocked Internet Archive & Wikimedia Commons results', async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('archive.org/advancedsearch.php')) {
      return new Response(
        JSON.stringify({ response: { docs: [{ identifier: 'test-synth-01' }] } }),
        { status: 200 }
      );
    }
    if (url.includes('archive.org/metadata/test-synth-01')) {
      return new Response(
        JSON.stringify({
          metadata: {
            title: 'Edge Synth',
            creator: 'Open Artist',
            mediatype: 'audio',
            licenseurl: 'https://creativecommons.org/licenses/by/4.0/',
          },
          files: [{ name: 'edge.mp3', format: 'VBR MP3', size: '123456', length: '02:10' }],
        }),
        { status: 200 }
      );
    }
    if (url.includes('commons.wikimedia.org/w/api.php')) {
      return new Response(
        JSON.stringify({
          query: {
            pages: {
              '77': {
                pageid: 77,
                title: 'File:Synth_Demo.ogg',
                fullurl: 'https://commons.wikimedia.org/wiki/File:Synth_Demo.ogg',
                imageinfo: [
                  {
                    url: 'https://upload.wikimedia.org/wikipedia/commons/1/11/Synth_Demo.ogg',
                    size: 90000,
                    mime: 'audio/ogg',
                    mediatype: 'AUDIO',
                    extmetadata: {
                      LicenseShortName: { value: 'CC0' },
                      Artist: { value: 'Wiki Musician' },
                    },
                  },
                ],
              },
            },
          },
        }),
        { status: 200 }
      );
    }
    return new Response('Not Found', { status: 404 });
  };

  const req = new Request('https://openwave.example/api/search?q=synth&kind=audio');
  const res = await handleApiRequest(req, baseEnv, mockFetch);
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    items: Array<{ id: string; license: { downloadAllowed: boolean } }>;
    sources: Array<{ source: string; ok: boolean; count: number }>;
  };
  assert.equal(body.items.length, 2);
  assert.equal(body.items[0].id, 'ia:test-synth-01');
  assert.equal(body.items[1].id, 'wm:77');
  assert.ok(body.items.every((i) => i.license.downloadAllowed));
});

test('POST /api/analyze analyzes official YouTube URL as embed-only without extraction', async () => {
  const mockFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ title: 'Open Movie', author_name: 'Blender' }), { status: 200 });

  const req = new Request('https://openwave.example/api/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ' }),
  });

  const res = await handleApiRequest(req, baseEnv, mockFetch);
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    item: { embedOnly: boolean; downloadUrl: string | null };
    analysis: { hasDirectMp3: boolean; detectedSource: string };
  };
  assert.equal(body.analysis.detectedSource, 'youtube-embed');
  assert.equal(body.item.embedOnly, true);
  assert.equal(body.item.downloadUrl, null);
  assert.equal(body.analysis.hasDirectMp3, false);
});

test('GET /api/download blocks non-allowlisted hosts and proxies verified open-license files', async () => {
  const blockedReq = new Request(
    'https://openwave.example/api/download?url=' + encodeURIComponent('https://evil.example/file.mp3')
  );
  const blockedRes = await handleApiRequest(blockedReq, baseEnv);
  assert.equal(blockedRes.status, 403);

  const mockFetch: typeof fetch = async () =>
    new Response('FAKE_MP3_BYTES', {
      status: 200,
      headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '14' },
    });

  const allowedReq = new Request(
    'https://openwave.example/api/download?url=' +
      encodeURIComponent('https://archive.org/download/sample/song.mp3') +
      '&filename=My%20Track'
  );
  const allowedRes = await handleApiRequest(allowedReq, baseEnv, mockFetch);
  assert.equal(allowedRes.status, 200);
  assert.equal(allowedRes.headers.get('Content-Disposition'), 'attachment; filename="My Track.mp3"');
  assert.equal(await allowedRes.text(), 'FAKE_MP3_BYTES');
});
