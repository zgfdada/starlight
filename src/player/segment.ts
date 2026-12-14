import type { HTTPRequest, HTTPResponse } from '@songloft/plugin-sdk';
import type { PlayerSong } from './manager';
import { getHostBaseUrl } from '../utils/http';

const requested = new Set<string>();
export function segmentRequested(url: string): boolean {
  return requested.has(url.split('/').pop()?.replace(/\.mp3$/, '') ?? '');
}
const handles = new Map<string, () => void>();
let busy = false;
const external = (s: string) => /^https?:\/\/[A-Za-z0-9.-]+(?::(?:80|443))?\/[^\s#]{1,8192}$/.test(s)
  && !/\.(?:m3u8?|mpd|m3u|pls)(?:[?]|$)/i.test(s)
  && !/\.(?:test|invalid|local|localhost)(?:\/|:)/i.test(s.split('/')[2] + '/');

export function canSegment(song: PlayerSong | null): boolean {
  if (!song || song.is_live || !Number.isFinite(song.duration)
      || song.duration < 8 || song.duration > 1200) return false;
  if (song.type === 'local') return Number.isSafeInteger(song.id) && song.id > 0;
  return song.type === 'remote' && external(song.url);
}

// Only opaque, short-lived, per-track handles are exposed to the speaker. File
// names and upstream URLs must never come from the HTTP path or the seek body.
export function serveSegment(req: HTTPRequest): HTTPResponse | null {
  if (!req.path.startsWith('/seek-audio/')) return null;
  const match = /^\/seek-audio\/([a-f0-9]{48})\.mp3$/.exec(req.path);
  if (!match || !handles.has(match[1]) || !['HEAD', 'GET'].includes(req.method)) {
    return { statusCode: 404, body: '' };
  }
  if (req.method === 'GET') requested.add(match[1]);
  return {
    statusCode: 200,
    headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'private, no-store' },
    serveFile: { filePath: 'seek-cache/' + match[1] + '.mp3' },
  };
}

async function helper(input: object): Promise<string> {
  const result = await songloft.command.exec('seek-audio', [], {
    timeout: 48000, stdin: JSON.stringify(input),
  });
  if (result.exitCode !== 0) {
    let code = 'helper';
    try {
      const value = JSON.parse(result.stdout).error;
      if (typeof value === 'string' && /^(download|timeout|invalid|probe|duration|encode|cache|local)$/.test(value)) code = value;
    } catch { /* never log raw provider errors */ }
    songloft.log.warn('[segment] failure=' + code);
    throw Object.assign(new Error('Audio segment unavailable'), { segmentCode: code });
  }
  return result.stdout;
}

export async function prepareSegment(song: PlayerSong, seconds: number): Promise<{
  url: string; release: () => void; expiresAt?: number;
}> {
  const host = getHostBaseUrl().replace(/\/+$/, '');
  if (busy || !canSegment(song) || !Number.isFinite(seconds) || seconds < 0
      || seconds > song.duration - 1 || !/^https?:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(host)
      || /^https?:\/\/(?:localhost|127\.|0\.0\.0\.0)/i.test(host)) {
    throw new Error('Track or host unavailable');
  }
  busy = true;
  try {
    let source = song.url;
    if (song.type === 'local') {
      const row = await songloft.songs.getById(song.id) as any;
      if (!row || row.id !== song.id || row.type !== 'local' || row.is_live ||
          row.title !== song.title || (row.artist || '') !== (song.artist || '')) {
        throw new Error('Local track changed');
      }
      source = row.file_path || row.filePath || '';
      if (!/^(?:\/app\/)?music\//.test(source)) throw new Error('Local track unavailable');
    }
    const { key } = JSON.parse(await helper({source, offset: seconds, duration: song.duration}));
    if (typeof key !== 'string' || !/^[a-f0-9]{48}$/.test(key)) throw new Error('Invalid segment');
    const release = () => {
      if (!handles.delete(key)) return;
      requested.delete(key);
      clearTimeout(expire);
      void helper({release: key}).catch(() => songloft.log.warn('Audio segment cleanup deferred'));
    };
    const lifetime = (song.duration - seconds + 600) * 1000;
    const expiresAt = Date.now() + lifetime;
    const expire = setTimeout(release, lifetime);
    handles.set(key, release);
    return { url: host + '/api/v1/jsplugin/starlight/seek-audio/' + key + '.mp3', release, expiresAt };
  } finally {
    busy = false;
  }
}

export function clearSegments() {
  for (const release of [...handles.values()]) release();
}
