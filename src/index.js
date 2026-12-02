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

  function track(row) {
    const hash = row?.FileHash ?? row?.Hash;
    if (!validHash(hash)) return null;
    const title = String(row.SongName ?? row.FileName ?? '').trim().slice(0, 1024);
    if (!title) return null;
    const artists = String(row.SingerName ?? '').split(/\s*[、/&,;；]\s*/).filter(Boolean).slice(0, 32);
    const durationMs = Math.round(Number(row.Duration) * 1000);
    const album = String(row.AlbumName ?? '').trim().slice(0, 1024);
    return {
      id: hash.toUpperCase(), title,
      artists: (artists.length ? artists : ['未知歌手']).map(name => ({ name: name.slice(0, 512) })),
      ...(album ? { album: { name: album } } : {}),
      ...(durationMs > 0 && durationMs <= 86400000 ? { durationMs } : {}),
    };
  }

  // Kugou's PC LRC endpoint returns base64-encoded UTF-8.
  function decodeLyric(value) {
    if (typeof value !== 'string' || !value) return '';
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const encoded = value.replace(/\s/g, '').replace(/=+$/, '');
    if (!/^[A-Za-z0-9+/]*$/.test(encoded) || encoded.length % 4 === 1) return '';
    let pending = 0;
    let bits = 0;
    const bytes = [];
    for (const char of encoded) {
      pending = (pending << 6) | alphabet.indexOf(char);
      bits += 6;
      if (bits < 8) continue;
      bits -= 8;
      bytes.push('%' + ((pending >>> bits) & 255).toString(16).padStart(2, '0'));
    }
    try { return decodeURIComponent(bytes.join('')); } catch (_) { return ''; }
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

  globalThis.meloxPlugin = {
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
      const items = [...new Map(results.map(track).filter(Boolean).map(item => [item.id, item])).values()].slice(0, pageSize);
      const total = Number(data.total);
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
      const downloaded = await request(host, 'https://lyrics.kugou.com/download', {
        ver: 1, client: 'pc', id: candidate.id, accesskey: candidate.accesskey, fmt: 'lrc', charset: 'utf8',
      });
      return { lines: parseLrc(decodeLyric(downloaded.content ?? downloaded.data?.content)) };
    },
  };
})();
