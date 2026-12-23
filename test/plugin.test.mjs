import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const sandbox = vm.createContext({});
vm.runInContext(readFileSync(new URL('../src/index.js', import.meta.url), 'utf8'), sandbox);
const plugin = sandbox.meloxPlugin;
const hash = 'ac0123456789abcdef0123456789abcd';
const reply = payload => ({ status: 200, body: JSON.stringify(payload) });

test('search preserves file identity and upstream pagination', async () => {
  const result = await plugin.search('歌手', 2, 2, { storage: {get: async () => 'a'.repeat(32)}, http: { request({ url, headers, credential }) {
    const parsed = new URL(url);
    assert.equal(parsed.hostname, 'gateway.kugou.com');
    assert.equal(parsed.pathname, '/v2/search/song');
    assert.equal(headers['x-router'], 'complexsearch.kugou.com');
    assert.equal(credential, undefined);
    assert.equal(parsed.searchParams.get('page'), '2');
    assert.equal(parsed.searchParams.get('pagesize'), '2');
    const track = { FileHash: hash, SongName: '歌曲', SingerName: '歌手', Duration: 198,
      AlbumName: 'Album', AlbumID: '987', HQFileSize: '12', SQFileSize: '22', MixSongID: '9007199254740993' };
    return reply({ status: 1, data: { total: 5, lists: [track, track] } });
  } } });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, hash.toUpperCase());
  assert.equal(result.items[0].durationMs, 198000);
  assert.equal(result.items[0].album.id, '987');
  assert.equal(result.items[0].albumTrackId, '9007199254740993');
  assert.equal(result.items[0].bestQuality, 'lossless');
  assert.equal(result.items[0].bestBitrate, 1000000);
  assert.equal(result.hasMore, true);
});

test('lyrics accepts service status 200 and parses UTF-8 LRC', async () => {
  const result = await plugin.lyrics({ id: hash }, { http: { request({ url }) {
    const parsed = new URL(url);
    if (parsed.pathname === '/search') {
      assert.equal(parsed.searchParams.get('hash'), hash);
      return reply({ status: 200, candidates: [{ id: '7', accesskey: 'fixture' }] });
    }
    assert.equal(parsed.pathname, '/download');
    assert.equal(parsed.searchParams.get('fmt'), 'lrc');
    return reply({ status: 200, content: Buffer.from('[offset:50]\n[00:01.20][00:02.00]中文').toString('base64') });
  } } });
  assert.deepEqual(JSON.parse(JSON.stringify(result.lines)), [
    { timeMs: 1250, text: '中文' }, { timeMs: 2050, text: '中文' },
  ]);
});


test('search preserves grouped versions and rejects a window that cannot fit', async () => {
  const first = 'a'.repeat(32);
  const alternate = 'b'.repeat(32);
  const grouped = { FileHash: first, SongName: 'Main', MixSongID: '1', grp: [
    { FileHash: first, SongName: 'Duplicate', MixSongID: '99' },
    { FileHash: alternate, SongName: 'Alternate', MixSongID: '2' },
  ] };
  const host = {
    storage: { get: async () => 'a'.repeat(32) },
    http: { request: async () => ({ status: 200, body: JSON.stringify({ status: 1, data: { lists: [grouped], total: 1 } }) }) },
  };
  const page = await plugin.search('Song', 1, 2, host);
  assert.deepEqual(Array.from(page.items, track => track.id), [first.toUpperCase(), alternate.toUpperCase()]);
  assert.deepEqual(Array.from(page.items, track => track.albumTrackId), ['1', '2']);
  await assert.rejects(plugin.search('Song', 1, 1, host), { code: 'UNSUPPORTED_OPERATION' });
});
