/* SPDX-License-Identifier: GPL-3.0-only */
(() => {
  const rows = value => Array.isArray(value) ? value : [];
  const validHash = value => typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value);

  async function request(host, endpoint, params) {
    const query = Object.entries(params).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&');
    const response = await host.http.request({ url: `${endpoint}?${query}`, headers: { Accept: 'application/json' } });
    if (response.status === 429) throw { code: 'RATE_LIMITED' };
    if (response.status < 200 || response.status >= 300) throw { code: 'NETWORK_REQUEST_FAILED' };
    const payload = JSON.parse(response.body);
    if (![1, 200].includes(Number(payload.status ?? 1)) || Number(payload.error_code ?? 0) !== 0) {
      throw { code: 'NETWORK_REQUEST_FAILED' };
    }
    return payload;
  }

  const qualityHints = [
    ['hiResolution', 1411200, ['ResFileSize', 'res_filesize', 'SuperFileSize', 'viper_atmos_filesize']],
    ['lossless', 1000000, ['SQFileSize', 'sq_filesize', 'FlacFileSize']],
    ['high', 320000, ['HQFileSize', 'hq_filesize']],
    ['standard', 128000, ['FileSize', 'filesize']],
  ];
  function searchQuality(row) {
    for (const [bestQuality, bestBitrate, fields] of qualityHints) {
      if (fields.some(field => Number.isSafeInteger(Number(row[field])) && Number(row[field]) > 0)) {
        return { bestQuality, bestBitrate };
      }
    }
    return {};
  }

  function track(row) {
    const hash = row?.FileHash ?? row?.Hash;
    if (!validHash(hash)) return null;
    const title = String(row.SongName ?? row.FileName ?? '').trim().slice(0, 1024);
    if (!title) return null;
    const artists = String(row.SingerName ?? '').split(/\s*[、/&,;；]\s*/).filter(Boolean).slice(0, 32);
    const durationMs = Math.round(Number(row.Duration) * 1000);
    const album = String(row.AlbumName ?? '').trim().slice(0, 1024);
    const albumId = [row.AlbumID, row.album_id, row.albumid, row.album_info?.album_id]
      .map(value => String(value ?? '').trim()).find(value => /^[1-9][0-9]{0,18}$/.test(value));
    const albumTrackId = [row.album_audio_id, row.MixSongID, row.mixsongid, row.AlbumAudioID,
      row.Audioid, row.audio_id, row.audio_info?.audio_id]
      .map(value => typeof value === 'string' || Number.isSafeInteger(value) ? String(value).trim() : '')
      .find(value => /^[1-9][0-9]{0,18}$/.test(value));
    return {
      id: hash.toUpperCase(), title,
      artists: (artists.length ? artists : ['未知歌手']).map(name => ({ name: name.slice(0, 512) })),
      ...(album ? { album: { name: album, ...(albumId ? { id: albumId } : {}) } } : {}),
      ...(albumTrackId ? { albumTrackId } : {}),
      ...searchQuality(row),
      ...(durationMs > 0 && durationMs <= 86400000 ? { durationMs } : {}),
    };
  }

  // Kugou's PC LRC endpoint returns base64-encoded UTF-8.
  function decodeBase64(value) {
    if (typeof value !== 'string' || !value || value.length > 160000) return [];
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const encoded = value.replace(/\s/g, '').replace(/=+$/, '');
    if (!/^[A-Za-z0-9+/]*$/.test(encoded) || encoded.length % 4 === 1) return [];
    let pending = 0;
    let bits = 0;
    const bytes = [];
    for (const char of encoded) {
      pending = (pending << 6) | alphabet.indexOf(char);
      bits += 6;
      if (bits < 8) continue;
      bits -= 8;
      bytes.push((pending >>> bits) & 255);
    }
    return bytes;
  }

  function decodeUtf8(bytes) {
    try {
      return decodeURIComponent(Array.from(bytes, byte => '%' + byte.toString(16).padStart(2, '0')).join(''));
    } catch (_) { return ''; }
  }

  function parseKrc(value) {
    const bytes = decodeBase64(value);
    if (bytes.length < 10 || bytes.slice(0, 4).join(',') !== '107,114,99,49') return [];
    const key = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];
    const compressed = Uint8Array.from(bytes.slice(4), (byte, index) => byte ^ key[index % key.length]);
    const limit = 128 * 1024;
    let raw;
    try {
      const decoded = globalThis.fflate.unzlibSync(compressed, { out: new Uint8Array(limit) });
      if (decoded.length >= limit) return [];
      raw = decodeUtf8(decoded);
    } catch (_) { return []; }

    const lines = [];
    let wordCount = 0;
    for (const row of raw.split(/\r?\n/)) {
      const line = /^\[(\d+),(\d+)\](.*)$/.exec(row.trim());
      if (!line) continue;
      const timeMs = Number(line[1]);
      let durationMs = Number(line[2]);
      if (timeMs > 86400000 || durationMs > 86400000 - timeMs) continue;
      const content = line[3];
      const markers = [...content.matchAll(/<(\d+),(\d+),\d+>/g)];
      const syllables = [];
      let previousStart = timeMs;
      for (const [index, marker] of markers.entries()) {
        const text = content.slice(marker.index + marker[0].length, markers[index + 1]?.index);
        const startTimeMs = timeMs + Number(marker[1]);
        const endTimeMs = startTimeMs + Math.max(1, Number(marker[2]));
        if (!text || startTimeMs < previousStart || endTimeMs > 86400000) continue;
        previousStart = startTimeMs;
        durationMs = Math.max(durationMs, endTimeMs - timeMs);
        syllables.push({ text, startTimeMs, endTimeMs });
      }
      const text = content.replace(/<\d+,\d+,\d+>/g, '').trim().slice(0, 4096);
      if (!text) continue;
      const includeTiming = syllables.length > 0 && syllables.length <= 512 && wordCount + syllables.length <= 8000;
      if (includeTiming) wordCount += syllables.length;
      lines.push({ timeMs, durationMs, text, ...(includeTiming ? { syllables } : {}) });
    }
    lines.sort((left, right) => left.timeMs - right.timeMs);
    const result = lines.slice(0, 2000);
    // Reserve IPC space for UTF-8 and metadata. Keep all lines if timing is too large.
    if (encodeURIComponent(JSON.stringify(result)).replace(/%[0-9A-F]{2}/g, 'x').length > 120 * 1024) {
      return result.map(({ syllables, ...line }) => line);
    }
    return result;
  }

  function parseLrc(raw) {
    const offset = Number(/^\[offset:([+-]?\d+)\]/im.exec(raw)?.[1] ?? 0);
    const lines = [];
    for (const row of raw.split(/\r?\n/)) {
      const prefix = /^(?:\[\d{1,4}:\d{2}(?:\.\d{1,3})?\])+/.exec(row)?.[0];
      if (!prefix) continue;
      const text = row.slice(prefix.length).trim().slice(0, 4096);
      if (!text) continue;
      for (const stamp of prefix.matchAll(/\[(\d+):(\d{2})(?:\.(\d{1,3}))?\]/g)) {
        const timeMs = Math.max(0, (+stamp[1] * 60 + +stamp[2]) * 1000 + Number((stamp[3] ?? '').padEnd(3, '0')) + offset);
        if (timeMs <= 86400000) lines.push({ timeMs, text });
      }
    }
    return lines.sort((a, b) => a.timeMs - b.timeMs).slice(0, 2000);
  }

  const shifts = [[7,12,17,22], [5,9,14,20], [4,11,16,23], [6,10,15,21]];
  const constants = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32));
  function md5Ascii(input) {
    const length = input.length;
    const words = new Uint32Array(Math.ceil((length + 9) / 64) * 16);
    for (let i = 0; i < length; i++) words[i >>> 2] |= input.charCodeAt(i) << ((i % 4) * 8);
    words[length >>> 2] |= 128 << ((length % 4) * 8);
    words[words.length - 2] = length * 8;
    let state = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
    for (let offset = 0; offset < words.length; offset += 16) {
      let [a, b, c, d] = state;
      for (let i = 0; i < 64; i++) {
        const round = i >>> 4;
        let value, index;
        switch (round) {
          case 0: value = (b & c) | (~b & d); index = i; break;
          case 1: value = (d & b) | (~d & c); index = (5 * i + 1) % 16; break;
          case 2: value = b ^ c ^ d; index = (3 * i + 5) % 16; break;
          default: value = c ^ (b | ~d); index = (7 * i) % 16;
        }
        const sum = (a + value + constants[i] + words[offset + index]) | 0;
        const shift = shifts[round][i % 4];
        [a, b, c, d] = [d, (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0, b, c];
      }
      state = state.map((value, i) => (value + [a, b, c, d][i]) | 0);
    }
    return state.map(value => [0, 8, 16, 24].map(shift => ((value >>> shift) & 255).toString(16).padStart(2, '0')).join('')).join('');
  }
  const playbackHosts = /^(?:https?):\/\/(fsandroid\.tx\.kugou\.com|fsmobile\.kugou\.com)(\/[^\s\\\x00-\x1f]+)$/i;

  async function guestPlayback(item, quality, host) {
    const hash = typeof item.id === 'string' ? item.id.toLowerCase() : '';
    if (!/^[0-9a-f]{32}$/.test(hash)) return { type: 'unavailable' };
    const tiers = quality === 'standard' ? ['128'] : quality === 'high' ? ['hq', '128'] : ['sq', 'hq', '128'];
    const key = md5Ascii(hash + 'kgcloudv2');
    for (const br of tiers) {
      const response = await host.http.request({
        url: `https://trackercdn.kugou.com/i/v2/?key=${key}&hash=${hash}&br=${br}&appid=1005&pid=2&cmd=25&behavior=play`,
        headers: { Accept: 'application/json, text/plain, */*' },
      });
      if (response.status === 429) throw { code: 'RATE_LIMITED' };
      if (response.status !== 200) throw { code: 'NETWORK_REQUEST_FAILED' };
      const result = JSON.parse(response.body);
      if (Number(result.status) !== 1) continue;
      const bitrate = Number(result.bitRate);
      const size = Number(result.fileSize);
      const reportedDuration = Number(result.timeLength) * 1000;
      if (item.durationMs > 0 && (
        (reportedDuration > 0 && reportedDuration < item.durationMs * 0.8) ||
        (size > 0 && size * 8000 / (bitrate > 0 ? bitrate : 128000) < item.durationMs * 0.8)
      )) continue;
      const candidates = Array.isArray(result.url) ? result.url : [result.url];
      const destination = candidates.map(value => typeof value === 'string' && playbackHosts.exec(value)).find(Boolean);
      if (!destination) continue;
      const format = String(result.extName ?? '').toLowerCase();
      if (!['mp3', 'flac', 'm4a', 'aac', 'ogg', 'wav'].includes(format)) continue;
      return { type: 'playable', url: `https://${destination[1].toLowerCase()}${destination[2]}`, format,
        actualQuality: format === 'flac' ? 'lossless' : bitrate >= 256000 ? 'high' : 'standard',
        ...(Number.isSafeInteger(bitrate) && bitrate > 0 ? { bitrate } : {}) };
    }
    return { type: 'unavailable' };
  }

  globalThis.meloxPlugin = {
    resolvePlayback: guestPlayback,
    async search(query, page, pageSize, host) {
      const empty = { items: [], page, pageSize, hasMore: false };
      const keyword = query.trim();
      if (!keyword) return empty;
      // Keep upstream and host page boundaries aligned when the host asks for more.
      const payload = await request(host, 'https://songsearch.kugou.com/song_search_v2', {
        keyword, page, pagesize: pageSize, userid: 0, clientver: '', platform: 'WebFilter',
        filter: 2, iscorrection: 1, privilege_filter: 0, area_code: 1,
      });
      const data = payload.data ?? payload;
      const results = rows(data.lists ?? data.list ?? data.info);
      const unique = new Map();
      for (const row of results) {
        for (const variant of [row, ...rows(row?.Grp ?? row?.grp)]) {
          const item = track(variant);
          if (item && !unique.has(item.id)) unique.set(item.id, item);
        }
      }
      if (unique.size > pageSize) throw { code: 'UNSUPPORTED_OPERATION' };
      const items = [...unique.values()];
      const total = Number(data.total ?? data.total_count ?? data.totalnum);
      const known = Number.isSafeInteger(total) && total >= 0;
      return { ...empty, items, ...(known ? { total } : {}),
        hasMore: results.length > 0 && (known ? page * pageSize < total : results.length >= pageSize) };
    },
    async lyrics(item, host) {
      if (!validHash(item.id)) return { lines: [] };
      const found = await request(host, 'https://lyrics.kugou.com/search', {
        ver: 1, client: 'pc', man: 'no', hash: item.id,
      });
      const candidate = rows(found.candidates ?? found.data?.candidates).find(entry =>
        /^\d+$/.test(String(entry?.id)) && typeof entry.accesskey === 'string' && entry.accesskey.length > 0);
      if (!candidate) return { lines: [] };
      const params = { ver: 1, client: 'pc', id: candidate.id, accesskey: candidate.accesskey, charset: 'utf8' };
      try {
        const precise = await request(host, 'https://lyrics.kugou.com/download', { ...params, fmt: 'krc' });
        const lines = parseKrc(precise.content ?? precise.data?.content);
        if (lines.length) return { lines };
      } catch (error) {
        if (error?.code === 'RATE_LIMITED') throw error;
      }
      const downloaded = await request(host, 'https://lyrics.kugou.com/download', { ...params, fmt: 'lrc' });
      return { lines: parseLrc(decodeUtf8(decodeBase64(downloaded.content ?? downloaded.data?.content))) };
    },
  };
})();
