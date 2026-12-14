import { randomHex } from '../utils/crypto';
import { parseQuery } from '@songloft/plugin-sdk';
import type { HTTPRequest, Router } from '@songloft/plugin-sdk';
import { parseJsonBody } from '../system/body';
import { StarlightError } from '../system/errors';
import { paginationInt, requireId, stringField } from '../system/fields';
import { runApi, runRawJson } from '../system/response';
import type { PlatformRegistry } from '../music/platforms/registry';
import type { MusicPlatformProvider } from '../music/platforms/types';
import { resolveMusicLyric } from '../music/platforms/lyrics';
import type { RuntimeManager } from '../music/runtime_manager';
import type { SourceManager } from '../music/source_manager';
import type { LxSongInfo, MusicPlatform, SearchResultSong } from '../music/types';
import { registerSourceCrudRoutes } from './sources_crud';

interface SearchBody {
  playable_only?: boolean;
  progressive?: boolean;
  keyword?: unknown;
  source_id?: unknown;
  quality?: unknown;
  page?: unknown;
  page_size?: unknown;
}

interface UrlBody {
  source_data?: {
    platform?: unknown;
    quality?: unknown;
    songInfo?: unknown;
    starlight?: unknown;
  };
}

interface LyricBody {
  source_data?: {
    platform?: unknown;
    songInfo?: unknown;
  };
}

interface MusicHandlerOptions {
  downloadRuntimes?: RuntimeManager;
}

function page(value: unknown): number {
  return paginationInt(value, 'page', 1);
}

function pageSize(value: unknown): number {
  return paginationInt(value, 'page_size', 30, 100);
}

function query(req: HTTPRequest): Record<string, string> {
  return parseQuery(req.query || '');
}

function providerFor(platforms: PlatformRegistry, id: unknown): MusicPlatformProvider {
  const sourceId = stringField(id);
  if (!sourceId) {
    throw new StarlightError('BAD_REQUEST', 'source_id is required');
  }

  const provider = platforms.get(sourceId);
  if (!provider) {
    throw new StarlightError('MUSIC_PLATFORM_UNSUPPORTED', '不支持的音乐平台', false);
  }

  return provider;
}

function requireKeyword(value: unknown): string {
  const keyword = stringField(value);
  if (!keyword) {
    throw new StarlightError('BAD_REQUEST', 'keyword is required');
  }
  return keyword;
}

function applyRequestedQuality<T>(result: T, quality: string): T {
  if (!quality || !result || typeof result !== 'object') {
    return result;
  }

  const record = result as Record<string, unknown>;
  const collections = [record.list, record.songs, Array.isArray(result) ? result : null];
  for (const collection of collections) {
    if (!Array.isArray(collection)) continue;
    for (const item of collection) {
      if (!item || typeof item !== 'object') continue;
      const song = item as Record<string, unknown>;
      const sourceData = song.source_data;
      if (!sourceData || typeof sourceData !== 'object') continue;
      song.source_data = {
        ...(sourceData as Record<string, unknown>),
        quality,
      };
    }
  }

  return result;
}

function musicUrlResolveFailureMessage(
  operation: 'playback' | 'download',
  attemptedCount: number,
  lastFailure: string | null,
): string {
  const label = operation === 'download' ? '下载' : '播放';
  if (attemptedCount > 0 || lastFailure) {
    return `${label}地址解析失败，已尝试 ${attemptedCount} 个${label}音源；最后失败原因：${lastFailure || '未找到可用音源'}`;
  }
  return `${label}地址解析失败`;
}

function isDownloadMusicUrlSource(sourceData: { starlight?: unknown }): boolean {
  const marker = sourceData.starlight;
  return Boolean(
    marker
    && typeof marker === 'object'
    && (marker as { purpose?: unknown }).purpose === 'download',
  );
}

export function registerMusicHandlers(
  router: Router,
  sources: SourceManager,
  runtimes: RuntimeManager,
  platforms: PlatformRegistry,
  options: MusicHandlerOptions = {},
): void {
  registerSourceCrudRoutes(router, {
    prefix: '/api/music/sources',
    sources,
    runtimes,
    runtimeLabel: 'music',
  });

  router.get('/api/music/platforms', async () => runApi(() => platforms.all()));

  // Hold only unresolved source metadata. Never retain signed audio links.
  const pages = new Map<string,Promise<{list:SearchResultSong[]}>>();
  router.post('/api/music/check-more', async req => runApi(async () => {
    const id = stringField(parseJsonBody<{ticket:string}>(req).ticket);
    const page = pages.get(id);
    if (!page) throw new StarlightError('BAD_REQUEST','结果已过期');
    pages.delete(id);
    return page;
  }));

  const pending = new Map<string, SearchResultSong[]>();
  router.post('/api/music/check-status', async req => runApi(async () => {
    const id = stringField(parseJsonBody<{ticket:string}>(req).ticket);
    const batch = pending.get(id);
    if (!batch) throw new StarlightError('BAD_REQUEST','核验已过期，请重新搜索');
    pending.delete(id);
    return checkedPage(batch,false);
  }));

  async function checkedPage(batch: SearchResultSong[], allowFollowup: boolean) {
    const {passed,statuses} = await verifyBatch(batch);
    const list = passed.map(({index,url}) => ({...batch[index], verified_url:url}));
    const uncertain = batch.filter((_,i) => statuses[i] === 'unconfirmed');
    let ticket: string | undefined;
    if (allowFollowup && !list.length && uncertain.length && pending.size < 16) {
      const key = randomHex(16);
      pending.set(key, uncertain.slice(0,3));
      setTimeout(() => pending.delete(key), 60000);
      ticket = key;
    }
    return {list,total:list.length,checked:batch.length,statuses,ticket};
  }

  router.post('/api/music/search', async (req) =>
    runApi(async () => {
      const body = parseJsonBody<SearchBody>(req);
      const provider = providerFor(platforms, body.source_id);
      const quality = stringField(body.quality);
      const searchResult = await provider.search(requireKeyword(body.keyword), page(body.page), pageSize(body.page_size));
      const ranked = applyRequestedQuality(searchResult, quality);
      if (body.playable_only !== true) return ranked;
      const batch = ranked.list.slice(0,6);
      if (!batch.length) return {list:[],total:0,checked:0};
      if (!body.progressive || batch.length < 2 || pages.size >= 16) return checkedPage(batch,true);
      let publish!: (value: {index:number; url:string}) => void;
      const first = new Promise<{index:number; url:string}>(resolve => {publish = resolve;});
      const all = verifyBatch(batch,publish);
      const result = await Promise.race([first,all]);
      if ('index' in result) {
        const more = randomHex(16);
        pages.set(more,all.then(({passed}) => ({
          list: passed.filter(hit => hit.index !== result.index)
            .map(({index,url}) => ({...batch[index], verified_url:url})),
        })));
        setTimeout(() => pages.delete(more),60000);
        return {list:[{...batch[result.index],verified_url:result.url}],total:1,more};
      }
      const uncertain = batch.filter((_,i) => result.statuses[i] === 'unconfirmed');
      let ticket: string | undefined;
      if (uncertain.length && pending.size < 16) {
        const key = randomHex(16);
        pending.set(key, uncertain.slice(0,3));
        setTimeout(() => pending.delete(key),60000);
        ticket = key;
      }
      return {list:[],total:0,checked:batch.length,statuses:result.statuses,ticket};
    }));

  router.post('/api/music/verify', async (req) => runApi(async () => {
    const { candidates } = parseJsonBody<{ candidates: Array<UrlBody & { duration: number }> }>(req);
    return verifyBatch(candidates);
  }));

  async function verifyBatch(candidates: Array<UrlBody & { duration: number }>, publish?: (hit:{index:number;url:string}) => void) {
    if (!Array.isArray(candidates) || !candidates.length || candidates.length > 6) {
      throw new StarlightError('BAD_REQUEST', '请选择 1 至 6 个版本');
    }
    const until = Date.now() + 18500;
    const statuses = candidates.map(() => 'unconfirmed');
    let cursor = 0;
    const passed: Array<{ index: number; url: string }> = [];
    async function check(index: number) {
      const row = candidates[index];
      const platform = stringField(row?.source_data?.platform);
      const info = row?.source_data?.songInfo as LxSongInfo;
      if (!info?.name || !platforms.get(platform) || !Number.isFinite(row.duration)
          || row.duration < 8 || row.duration > 1200) {
        statuses[index] = 'unsupported';
        return;
      }
      for (const quality of ['320k', '128k']) {
        if (Date.now() >= until) return;
        try {
          const url = await runtimes.getMusicUrl(platform, quality, info, {
            operation: 'playback', title: info.name, artist: info.singer,
          });
          const left = until - Date.now();
          if (!url || left < 500 || !/^https?:\/\//i.test(url)) continue;
          const result = await songloft.command.exec('seek-audio', [], {
            timeout: Math.min(left, 14000),
            stdin: JSON.stringify({source: url, duration: row.duration, offset: 0, verify: true}),
          });
          const tags = JSON.parse(result.stdout);
          if (result.exitCode !== 0) {
            if (['invalid','duration','probe'].includes(tags.error)) {
              statuses[index] = tags.error;
              return;
            }
            continue;
          }
          if (!tags.verified) continue;
          statuses[index] = 'mismatch';
          const norm = (v: string) => String(v || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '');
          if (tags.title && norm(tags.title) !== norm(info.name)) return;
          if (tags.artist && info.singer && norm(tags.artist) !== norm(info.singer)
              && norm(tags.artist.replace(/[（(][^()（）]+[）)]$/, '')) !== norm(info.singer)) return;
          statuses[index] = 'verified';
          passed.push({ index, url });
          publish?.({index,url});
          return;
        } catch { /* An unavailable recording must not hide another one. */ }
      }
    }
    async function worker() {
      while (cursor < candidates.length && Date.now() < until) await check(cursor++);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(Array.from({ length: Math.min(3, candidates.length) }, worker)),
        new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(0, until - Date.now())); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    passed.sort((a,b) => a.index - b.index);
    songloft.log.info('[music] verified=' + passed.length + '/' + candidates.length + ' states=' + statuses.join(','));
    return { passed: passed.slice(), statuses: statuses.slice() };
  }

  router.post('/api/music/url', async (req) =>
    runRawJson(async () => {
      const body = parseJsonBody<UrlBody>(req);
      const sourceData = body.source_data;
      if (!sourceData || typeof sourceData !== 'object' || !sourceData.songInfo) {
        throw new StarlightError('BAD_REQUEST', 'source_data is required');
      }

      const platform = stringField(sourceData.platform);
      const quality = stringField(sourceData.quality) || '320k';
      if (!platform) {
        throw new StarlightError('BAD_REQUEST', 'source_data.platform is required');
      }
      if (!platforms.get(platform)) {
        throw new StarlightError('MUSIC_PLATFORM_UNSUPPORTED', '不支持的音乐平台', false);
      }

      const resolver = isDownloadMusicUrlSource(sourceData) && options.downloadRuntimes
        ? options.downloadRuntimes
        : runtimes;
      const operation = resolver === options.downloadRuntimes ? 'download' : 'playback';
      const songInfo = sourceData.songInfo as LxSongInfo;
      const url = await resolver.getMusicUrl(platform, quality, songInfo, {
        operation,
        title: songInfo.name,
        artist: songInfo.singer,
      });
      if (!url) {
        const attempt = typeof resolver.getLastMusicUrlAttempt === 'function'
          ? resolver.getLastMusicUrlAttempt()
          : { attemptedSources: 0, lastFailure: null };
        throw new StarlightError(
          'PLAY_URL_RESOLVE_FAILED',
          musicUrlResolveFailureMessage(operation, attempt.attemptedSources, attempt.lastFailure),
          true,
          {
            attempts: attempt.attemptedSources,
            lastFailure: attempt.lastFailure || '未找到可用音源',
          },
        );
      }

      return { url };
    }));

  router.get('/api/music/songlist/list', async (req) =>
    runApi(() => {
      const params = query(req);
      const provider = providerFor(platforms, params.source_id);
      return provider.recommendedSongLists(page(params.page), pageSize(params.page_size));
    }));

  router.post('/api/music/songlist/search', async (req) =>
    runApi(() => {
      const body = parseJsonBody<SearchBody>(req);
      const provider = providerFor(platforms, body.source_id);
      return provider.songListSearch(requireKeyword(body.keyword), page(body.page), pageSize(body.page_size));
    }));

  router.get('/api/music/songlist/detail', async (req) =>
    runApi(async () => {
      const params = query(req);
      const provider = providerFor(platforms, params.source_id);
      const quality = stringField(params.quality);
      const result = await provider.songListDetail(requireId(params.id), page(params.page), pageSize(params.page_size));
      return applyRequestedQuality(result, quality);
    }));

  router.get('/api/music/leaderboard/boards', async (req) =>
    runApi(() => {
      const params = query(req);
      const provider = providerFor(platforms, params.source_id);
      return provider.leaderboardBoards();
    }));

  router.get('/api/music/leaderboard/list', async (req) =>
    runApi(async () => {
      const params = query(req);
      const provider = providerFor(platforms, params.source_id);
      const quality = stringField(params.quality);
      const result = await provider.leaderboardList(requireId(params.id), page(params.page), pageSize(params.page_size));
      return applyRequestedQuality(result, quality);
    }));

  router.post('/api/music/lyric', async (req) =>
    runApi(async () => {
      const body = parseJsonBody<LyricBody>(req);
      const sourceData = body.source_data;
      if (!sourceData || typeof sourceData !== 'object') {
        throw new StarlightError('BAD_REQUEST', 'source_data is required');
      }
      const platform = stringField(sourceData.platform);
      if (!platform) {
        throw new StarlightError('BAD_REQUEST', 'source_data.platform is required');
      }
      if (!platforms.get(platform)) {
        throw new StarlightError('MUSIC_PLATFORM_UNSUPPORTED', '不支持的音乐平台', false);
      }
      const songInfo = sourceData.songInfo;
      if (!songInfo || typeof songInfo !== 'object') {
        throw new StarlightError('BAD_REQUEST', 'source_data.songInfo is required');
      }
      return resolveMusicLyric(platform as MusicPlatform, songInfo as LxSongInfo);
    }));
}
