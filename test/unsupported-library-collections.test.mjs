import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url)));
const context = vm.createContext({});
vm.runInContext(readFileSync(new URL('../src/index.js', import.meta.url), 'utf8'), context);
const { meloxPlugin } = context;

test('unavailable library collections are declared, not reported as successful empty reads', async () => {
  assert.equal(manifest.apiVersion, 1);
  assert.ok(manifest.capabilities.includes('userLibrary'));
  assert.deepEqual(manifest.unsupportedLibraryCollections, ['savedAlbums', 'followedArtists']);
  const host = new Proxy({}, { get() { throw new Error('unsupported operations must not access the host'); } });
  for (const method of manifest.unsupportedLibraryCollections) {
    assert.equal(typeof Object.getOwnPropertyDescriptor(meloxPlugin, method)?.value, 'function');
    await assert.rejects(meloxPlugin[method](1, 20, host), { code: 'UNSUPPORTED_OPERATION' });
  }
  // The coarse V1 capability still owns the independent profile and playlist operations.
  for (const method of ['accountSummary', 'userPlaylists']) {
    assert.equal(typeof Object.getOwnPropertyDescriptor(meloxPlugin, method)?.value, 'function');
  }
});
