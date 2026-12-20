import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const context = vm.createContext({});
vm.runInContext(readFileSync(new URL('../src/index.js', import.meta.url), 'utf8'), context);
const plugin = context.meloxPlugin;
const row = {FileHash:'a'.repeat(32), SongName:'保留重复成员', SingerName:'测试歌手', AlbumID:'9007199254740993', album_audio_id:'9007199254740995'};
const id = '9007199254741001';

test('private playlist detail preserves repeated tracks and does not use public catalog fallback', async () => {
  const host = {nativeCatalog:{kugouPlaylist(...args) {
    assert.deepEqual(args, []);
    return {summary:{id,title:'私库'}, windows:[{offset:0,rows:Array(50).fill(row)}, {offset:50,rows:Array(10).fill(row)}],total:60};
  }},http:{request() { throw Error('unexpected public catalog request'); }}};
  const detail = await plugin.playlistDetail(id, 2, 27, host);
  assert.equal(detail.summary.id, id);
  assert.equal(detail.tracks.items.length, 27);
  assert.equal(detail.tracks.items[0].id, row.FileHash.toUpperCase());
  assert.equal(detail.tracks.items.at(-1).albumTrackId, row.album_audio_id);
  assert.equal(detail.tracks.hasMore, true);
  assert.equal(detail.tracks.total, 60);
  await assert.rejects(plugin.playlistDetail(id, 2, 27, {...host,nativeCatalog:{kugouPlaylist() {
    return {summary:{id,title:'错位'},windows:[{offset:50,rows:[row]}]};
  }}}), {code:'CONFLICT'});
});

test('private library does not advertise a local list ID as a global reference', async () => {
  const rows = [{global_collection_id:id,listid:'2',listname:'有全局 ID'}, {listid:'3',listname:'仅有本地 ID'}];
  const host = {account:{id:'active',accountId:'21'},http:{request(req){
    assert.equal(req.credential,'active');
    return {status:200,body:JSON.stringify({status:1,data:{userid:'21',list:rows,total:2}})};
  }}};
  const result = await plugin.userPlaylists(1, 50, host);
  assert.equal(result.items[0].id, id);
  assert.equal(result.items[0].privateCollectionId, id);
  assert.equal(result.items[1].id, '3');
  assert.equal(result.items[1].privateCollectionId, undefined);
});
