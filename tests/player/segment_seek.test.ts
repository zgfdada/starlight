import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRouter, type HTTPRequest } from '@songloft/plugin-sdk';
import { registerDeviceHandlers } from '../../src/handlers/device';
import { registerBridgeHandlers } from '../../src/handlers/bridge';
import { BridgeService, resolvePlayerSongLyric } from '../../src/bridge/service';
import { registerPlaylistHandlers, getDeviceStatusCache } from '../../src/handlers/playlist';
import type { PlaylistManagerMap } from '../../src/player/manager';
import type { ConfigManager } from '../../src/config/manager';
import type { MinaService } from '../../src/service/service';
import { PlaylistManager, type PlayerSong } from '../../src/player/manager';
import { prepareSegment } from '../../src/player/segment';

vi.mock('../../src/player/segment', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/player/segment')>(),
  prepareSegment: vi.fn(),
}));

const prepare = vi.mocked(prepareSegment);
const song: PlayerSong = {
  id: 21, type: 'local', title: '第一首', artist: '歌手', duration: 120, format: 'flac',
  url: '/api/v1/songs/21/play', is_live: false, album: '', file_path: '', cover_path: '',
  cover_url: '', lyric_url: '', file_size: 0, bit_rate: 0, sample_rate: 0, cache_hash: '',
};
const tracks = [song, { ...song, id: 22, title: '第二首', url: '/api/v1/songs/22/play' }];
const clip = () => ({ url: 'http://songloft.test/clip.mp3', release: vi.fn() });
const online = {
  title: '晚霞', artist: '星星', album: '月夜', duration: 180,
  url: 'https://audio.example.org/song.flac?sig=example', cover_url: 'https://img.example.org/cover.jpg',
};
const bridgePath = '/api/bridge/play-songlist';
const preparedRequest = { prepare_audio: true, songs: [online] };
const lyricRequest = (platform: string, songInfo: Record<string, unknown>) => ({
  prepare_audio: true, songs: [{ ...online, lyric_source: { platform, songInfo } }],
});
const pausedAtZero = { data: { info: JSON.stringify({
  status: 2, volume: 25, play_song_detail: { duration: 180000, position: 0 },
}) } };

function fixture(songLyricResolver?: (track: PlayerSong) => Promise<string>) {
  const speaker = {
    getPlayerStatus: vi.fn(async () => ({ data: { info: JSON.stringify({
      status: 1, volume: 25, play_song_detail: { duration: 123000, position: 5000 },
    }) } })),
    playURL: vi.fn(async (_account: string, _device: string, _url: string, _info: unknown,
      _isCurrent?: () => boolean) => true),
    pausePlayVerified: vi.fn(async () => 'paused'),
    resumePlay: vi.fn(async () => true),
    stopPlay: vi.fn(async () => true),
  };
  const config = {
    getConfig: async () => ({
      server_host: 'http://songloft.test', song_transition_offset: 2, prefetch_next_song: false,
    }),
    updateDevice: vi.fn(async () => undefined),
  };
  const manager = new PlaylistManager('acc', 'dev', speaker as unknown as MinaService,
    config as unknown as ConfigManager, { songLyricResolver });
  const router = createRouter();
  const map = { getOrCreate: async () => manager, get: () => manager } as unknown as PlaylistManagerMap;
  registerDeviceHandlers(router, speaker as unknown as MinaService, {} as never, map);
  registerPlaylistHandlers(router, map, speaker as unknown as MinaService);
  registerBridgeHandlers(router, new BridgeService({} as never, {getMusicUrl:async () => 'https://audio.example.org/new.mp3'} as never, speaker as unknown as MinaService, map));
  const call = async (path: string, args: Record<string, unknown> = {}) => {
    const read = path.endsWith('/status');
    const result = await router.handle({
      method: read ? 'GET' : 'POST', path, headers: {},
      query: read ? 'account_id=acc&device_id=dev' : '',
      body: read ? null : JSON.stringify({ account_id: 'acc', device_id: 'dev', ...args }),
    } as HTTPRequest);
    return JSON.parse(typeof result.body === 'string' ? result.body : new TextDecoder().decode(result.body));
  };
  return { manager, speaker, call };
}

describe('managed segment seeking', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    prepare.mockReset().mockImplementation(async () => clip());
    Object.assign(songloft.playlists, { getById: async () => ({}), getSongs: async () => tracks });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('does not retry a duration mismatch', async () => {
    const { call, speaker } = fixture();
    prepare.mockRejectedValueOnce(Object.assign(new Error('duration'), {segmentCode:'duration'}));
    const result = await call(bridgePath, {...preparedRequest,verify_start:true,
      retry_source:{platform:'kw',quality:'320k',songInfo:{name:online.title}}});
    expect(result.data.phase).toBe('duration');
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(speaker.playURL).not.toHaveBeenCalled();
  });

  it('refreshes the same source once after a failed download and never replays a dispatch', async () => {
    const { call, speaker } = fixture();
    prepare.mockRejectedValueOnce(new Error('download'));
    const req = {...preparedRequest, verify_start:true, retry_source:{
      platform:'kw', quality:'320k', songInfo:{name:online.title,singer:online.artist}
    }};
    const result = await call(bridgePath, req);
    expect(result.data).toMatchObject({prepared:true,phase:'dispatch'});
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
    const pending = call('/api/bridge/confirm-start',{epoch:result.data.epoch});
    await vi.advanceTimersByTimeAsync(5500);
    expect((await pending).data.confirmed).toBe(false);
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
  });

  it('refreshes only a failed preparation, observes device progress and rejects stale retries', async () => {
    const { call, speaker } = fixture();
    const req = { ...preparedRequest, verify_start: true };
    prepare.mockRejectedValueOnce(new Error('timeout'));
    const first = await call(bridgePath, req);
    expect(first.data).toMatchObject({phase: 'prepare', prepared: false});
    expect(speaker.playURL).not.toHaveBeenCalled();
    const second = await call(bridgePath, {...req, retry_epoch: first.data.epoch});
    expect(second.data).toMatchObject({phase: 'dispatch', prepared: true});
    const probe = await call('/api/bridge/probe-start', {epoch:second.data.epoch});
    expect(probe.data).toMatchObject({state: 'playing', position_ms: 5000});
    for (const epoch of [first.data.epoch,second.data.epoch]) {
      const blocked = await call(bridgePath, {...req, retry_epoch:epoch});
      expect(blocked.data.phase).toBe('superseded');
    }
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
  });

  it('prepares an opt-in remote track at zero and plays the MP3 exactly once with its original metadata', async () => {
    const { call, manager, speaker } = fixture();
    const first = clip();
    prepare.mockResolvedValueOnce(first);
    const result = await call(bridgePath, preparedRequest);
    expect(result).toMatchObject({ success: true, data: { prepared: true, urls: [] } });
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ ...online, id: 0, type: 'remote' }), 0);
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
    expect(speaker.playURL).toHaveBeenCalledWith('acc', 'dev', first.url,
      { title: online.title, artist: online.artist }, expect.any(Function));
    expect((await call('/player/status')).data).toMatchObject({
      position: 0, duration: 180, can_seek: true, seek_strategy: 'remote_segment', play_mode: 'order',
      current_song: { title: online.title, artist: online.artist, cover_url: online.cover_url },
      queue: [expect.objectContaining({ url: online.url })],
    });
    expect(manager.hasActiveSegment()).toBe(true);
    expect(manager.absolutePosition(17)).toBe(17);
    expect(await manager.seekToPosition(108)).toBe(true);
    expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ url: online.url }), 108);
    expect(first.release).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(74_000);
    expect(manager.getStatus().state).toBe('stopped');
    expect(speaker.playURL).toHaveBeenCalledTimes(2);
  });

  it.each(['/mina/resume', '/player/toggle'])('honours a zero-second physical pause until %s', async resume => {
    const { call, manager, speaker } = fixture();
    await call(bridgePath, preparedRequest);
    await vi.advanceTimersByTimeAsync(4100);
    speaker.getPlayerStatus.mockResolvedValue(pausedAtZero);
    if (resume === '/player/toggle') await call('/mina/status');
    for (let poll = 0; poll < 2; poll++) {
      expect((await call('/player/status')).data).toMatchObject({
        state: 'paused', can_seek: true, position: 0, duration: 180,
      });
    }
    expect(manager.isPlaying()).toBe(false);
    expect(manager.isVoiceSuspended()).toBe(false);
    expect((await call('/player/seek', { position: 57 })).success).toBe(true);
    await vi.advanceTimersByTimeAsync(200_000);
    expect((await call('/player/status')).data).toMatchObject({ state: 'paused', position: 57, can_seek: true });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
    expect(speaker.pausePlayVerified).not.toHaveBeenCalled();
    expect((await call(resume)).success).toBe(true);
    expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ url: online.url }), 57);
    expect(speaker.playURL).toHaveBeenCalledTimes(2);
    expect(manager.absolutePosition(3)).toBe(60);
    expect(speaker.resumePlay).not.toHaveBeenCalled();
  });

  it('checks a physical pause observed only through the shared mina cache before seeking', async () => {
    const { call, speaker, manager } = fixture();
    await manager.play(17);
    await vi.advanceTimersByTimeAsync(4500);
    speaker.getPlayerStatus.mockResolvedValue(pausedAtZero);
    expect((await call('/mina/status')).data.state).toBe('paused');
    expect((await call('/player/seek', { position: 0 })).success).toBe(true);
    expect(manager.hasPendingSeek()).toBe(true);
    expect(prepare).not.toHaveBeenCalled();
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
  });

  it('does not turn a voice interruption into a seekable physical pause', async () => {
    const { call, manager, speaker } = fixture();
    await call(bridgePath, preparedRequest);
    manager.suspendForVoiceInteraction();
    await vi.advanceTimersByTimeAsync(4100);
    speaker.getPlayerStatus.mockResolvedValue(pausedAtZero);
    expect((await call('/player/status')).data).toMatchObject({ state: 'paused', can_seek: false });
    expect((await call('/player/seek', { position: 18 })).success).toBe(false);
    expect(manager.hasPendingSeek()).toBe(false);
    expect(manager.isPlaying()).toBe(true);
    expect(manager.isVoiceSuspended()).toBe(true);
    expect(await manager.resumePlayback()).toBe(true);
    expect(manager.isVoiceSuspended()).toBe(false);
    expect(speaker.resumePlay).toHaveBeenCalledTimes(1);
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
  });

  it('regenerates an expired paused clip at the frozen absolute position without resuming the old URL', async () => {
    const { call, manager, speaker } = fixture();
    await manager.play(17);
    const original = { ...clip(), expiresAt: Date.now() + 12000 };
    prepare.mockResolvedValueOnce(original);
    await manager.seekToPosition(34);
    await vi.advanceTimersByTimeAsync(7000);
    await manager.pause();
    await vi.advanceTimersByTimeAsync(6000);
    expect((await call('/mina/resume')).success).toBe(true);
    expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ id: 21 }), 41);
    expect(speaker.resumePlay).not.toHaveBeenCalled();
    expect(original.release).toHaveBeenCalledTimes(1);
    expect(manager.getStatus()).toMatchObject({ position: 41, playlist_id: 17 });
  });

  it('drops an unaccepted resume when a newer paused selection arrives', async () => {
    const { call, speaker, manager } = fixture();
    await call(bridgePath, preparedRequest);
    await manager.pause();
    await manager.seekToPosition(33);
    let finish!: (value: ReturnType<typeof clip>) => void;
    prepare.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const resume = call('/mina/resume');
    await vi.advanceTimersByTimeAsync(1);
    expect((await call('/player/seek', { position: 28 })).success).toBe(true);
    const stale = clip();
    finish(stale);
    expect((await resume).success).toBe(false);
    expect(stale.release).toHaveBeenCalledTimes(1);
    expect(manager.getStatus()).toMatchObject({ state: 'paused', position: 28 });
    expect(speaker.resumePlay).not.toHaveBeenCalled();
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
  });

  it('restores timer tracking when a device pause is followed by physical playback', async () => {
    const { call, speaker, manager } = fixture();
    await manager.play(17);
    await manager.seekToPosition(72);
    await vi.advanceTimersByTimeAsync(4500);
    speaker.getPlayerStatus.mockResolvedValueOnce(pausedAtZero);
    expect((await call('/player/status')).data).toMatchObject({ state: 'paused', position: 72 });
    await vi.advanceTimersByTimeAsync(4500);
    expect((await call('/player/status')).data).toMatchObject({ state: 'playing', position: 77 });
    expect(manager.getStatus()).toMatchObject({ state: 'playing', position: 77 });
    expect(speaker.resumePlay).not.toHaveBeenCalled();
    expect(speaker.playURL).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(46_000);
    expect(manager.getStatus()).toMatchObject({ current_index: 1, playlist_id: 17 });
  });

  it('retains the selection if preparation returns an expired clip', async () => {
    const { call, speaker, manager } = fixture();
    await manager.play(17);
    await manager.pause();
    await manager.seekToPosition(62);
    const stale = { ...clip(), expiresAt: Date.now() };
    prepare.mockResolvedValueOnce(stale);
    expect((await call('/player/toggle')).success).toBe(false);
    expect(stale.release).toHaveBeenCalledTimes(1);
    expect(manager.getStatus()).toMatchObject({ state: 'paused', position: 62 });
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
    expect(speaker.resumePlay).not.toHaveBeenCalled();
  });

  it('does not replay the playlist after a pending toggle is superseded by stop', async () => {
    const { call, speaker, manager } = fixture();
    await manager.play(17);
    await manager.pause();
    let finish!: (ok: boolean) => void;
    speaker.resumePlay.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = call('/player/toggle');
    await vi.advanceTimersByTimeAsync(1);
    await manager.stop();
    finish(false);
    expect((await pending).success).toBe(false);
    expect(manager.getStatus()).toMatchObject({ state: 'stopped' });
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
  });

  it('loads the accepted track’s Kuwo LRC in the background without resolving audio again', async () => {
    const fetchLyric = vi.fn(async (_url: string) => new Response(JSON.stringify({
      data: { lrclist: [{ time: '1.50', lineLyric: '模拟歌词' }] },
    })));
    vi.stubGlobal('fetch', fetchLyric);
    const { call, speaker } = fixture(resolvePlayerSongLyric);
    const result = await call(bridgePath, lyricRequest('kw', {
      songmid: 12345, name: online.title, singer: online.artist, album: online.album,
    }));
    expect(result).toMatchObject({ success: true, data: { prepared: true, urls: [] } });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchLyric).toHaveBeenCalledTimes(1);
    expect(fetchLyric.mock.calls[0][0]).toContain('kuwo.cn/openapi/v1/www/lyric/getlyric?musicId=12345&');
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
    expect(speaker.playURL.mock.calls[0][2]).toBe(clip().url);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ url: online.url }), 0);
    const status = (await call('/player/status')).data;
    expect(status.current_song).toMatchObject({
      album: online.album, cover_url: online.cover_url, lyric_text: expect.stringContaining('[00:01.500]模拟歌词'),
    });
    expect(status.queue[0]).not.toHaveProperty('lyric_text');
    expect(JSON.stringify(status)).not.toMatch(/lyric_source|source_data|songmid|12345/);
  });

  it('never waits for lyrics or repeats their lookup on pause, seek and resume', async () => {
    let finish!: (text: string) => void;
    const resolve = vi.fn(() => new Promise<string>(done => { finish = done; }));
    const { call, speaker, manager } = fixture(resolve);
    expect((await call(bridgePath, lyricRequest('kw', { musicId: '12345' }))).success).toBe(true);
    expect(manager.getStatus().current_song).not.toHaveProperty('lyric_text');
    await manager.pause();
    await manager.seekToPosition(72);
    expect(await manager.resumePlayback()).toBe(true);
    expect(resolve).toHaveBeenCalledTimes(1);
    finish('[00:01.000]模拟歌词');
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.getStatus()).toMatchObject({
      position: 72, state: 'playing', current_song: { lyric_text: '[00:01.000]模拟歌词' },
    });
    expect(speaker.playURL).toHaveBeenCalledTimes(2);
  });

  it('ignores a stale lyric result after another rendition with the same title replaces it', async () => {
    let finish!: (text: string) => void;
    const resolve = vi.fn(async () => '[00:01.000]新版')
      .mockImplementationOnce(() => new Promise<string>(done => { finish = done; }));
    const { call, manager } = fixture(resolve);
    await call(bridgePath, lyricRequest('wy', { songmid: '111' }));
    const previous = manager.getCurrentSong();
    await call(bridgePath, lyricRequest('wy', { songmid: '222' }));
    finish('[00:01.000]旧版');
    await vi.advanceTimersByTimeAsync(0);
    expect(previous).not.toHaveProperty('lyric_text');
    expect(manager.getStatus().current_song?.lyric_text).toBe('[00:01.000]新版');
  });

  it.each([
    ['mg', { copyrightId: 'AB1234' }], ['kg', { hash: 'AA123', name: online.title, duration: 180 }],
    ['tx', { songmid: 'a125' }], ['wy', { songmid: '1234' }], ['kw', { musicId: '3721' }],
  ] as const)('forwards only safe scalar identifiers for %s lyrics', async (platform, ids) => {
    const resolve = vi.fn(async (_track: PlayerSong) => '');
    const { call } = fixture(resolve);
    const result = await call(bridgePath, lyricRequest(platform, {
      ...ids, source: platform, lrcUrl: 'https://ignored.example.org/song.lrc',
      mrcUrl: 'https://ignored.example.org/song.mrc', trcUrl: 'https://ignored.example.org/song.trc',
      token: 'ignored', types: [{ type: 'flac' }], albumId: { key: 'ignored' },
      ['__proto__']: { bad: true }, strMediaMid: 'ignored&override=1', artist: 'ignored',
    }));
    expect(result.success).toBe(true);
    expect(resolve).toHaveBeenCalledTimes(1);
    const track = resolve.mock.calls[0][0];
    expect(track).not.toHaveProperty('source_data');
    expect(track.lyric_source).toMatchObject({ platform, songInfo: ids });
    expect(JSON.stringify(track.lyric_source)).not.toMatch(/ignored|types|bad|Url|token/);
  });

  it('does not use missing, malformed or link-based identity hints, or start a lookup after failed casting', async () => {
    const resolve = vi.fn(async () => '');
    const { call, speaker } = fixture(resolve);
    for (const request of [
      preparedRequest, lyricRequest('other', { songmid: '1' }),
      lyricRequest('kw', { songmid: '123&custom=1' }), lyricRequest('kw', { songmid: ['123'] }),
      lyricRequest('mg', { lrcUrl: 'https://ignored.example.org/song.lrc' }),
      lyricRequest('kg', { name: 'https://ignored.example.org', hash: 'abc' }),
    ]) expect((await call(bridgePath, request)).success).toBe(true);
    speaker.playURL.mockResolvedValueOnce(false);
    expect((await call(bridgePath, lyricRequest('kw', { songmid: '123' }))).success).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('isolates even a synchronous lyric error, without logging any provider details', async () => {
    const log = vi.spyOn(songloft.log, 'info');
    const { call, speaker } = fixture(() => { throw new Error('private-provider-detail'); });
    expect((await call(bridgePath, lyricRequest('kw', { songmid: '123' }))).success).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-provider-detail');
  });

  it('leaves normal unprepared bridge requests unchanged', async () => {
    const { call, speaker } = fixture();
    const result = await call(bridgePath, { songs: [online] });
    expect(result.data.urls).toEqual([online.url]);
    expect(prepare).not.toHaveBeenCalled();
    expect(speaker.playURL.mock.calls[0][2]).toBe(online.url);
  });

  it('rejects invalid opt-in requests before resolving or dispatching anything', async () => {
    const { call, speaker } = fixture();
    for (const bad of [
      { ...preparedRequest, prepare_audio: 'true' },
      { ...preparedRequest, songs: [online, online] },
      ...[{ url: '/api/v1/songs/21/play' }, { duration: 0 }, { duration: 1201 }, { id: 5 },
        { is_live: true }, { url: 'https://audio.example.org/playlist.m3u8' }, { source_data: {} }].map(
        entry => ({ ...preparedRequest, songs: [{ ...online, ...entry }] })),
    ]) expect((await call(bridgePath, bad)).success).toBe(false);
    expect(speaker.playURL).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('does not replace the previous queue or retry a raw URL after prepare or dispatch failure', async () => {
    const { call, speaker, manager } = fixture();
    await manager.play(17, 0, 'loop');
    const old = manager.getStatus();
    prepare.mockRejectedValueOnce(new Error('no audio'));
    expect((await call(bridgePath, preparedRequest)).success).toBe(false);
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
    const rejected = clip();
    prepare.mockResolvedValueOnce(rejected);
    speaker.playURL.mockResolvedValueOnce(false);
    const result = await call(bridgePath, preparedRequest);
    expect(result).toMatchObject({ success: false, error: { retryable: false } });
    expect(rejected.release).toHaveBeenCalledTimes(1);
    expect(speaker.playURL).toHaveBeenCalledTimes(2);
    expect(speaker.playURL.mock.calls[1][2]).toBe(rejected.url);
    expect(manager.getStatus()).toEqual(old);
    await vi.advanceTimersByTimeAsync(122_000);
    expect(manager.getStatus()).toMatchObject({ playlist_id: 17, current_index: 1 });
  });

  it('releases a prepared replacement when a later command overtakes it', async () => {
    const { call, manager, speaker } = fixture();
    await manager.play(17);
    let finish!: (value: ReturnType<typeof clip>) => void;
    prepare.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = call(bridgePath, preparedRequest);
    await vi.advanceTimersByTimeAsync(5000);
    expect(manager.getPosition()).toBe(5);
    await manager.pause();
    const stale = clip();
    finish(stale);
    expect((await pending).success).toBe(false);
    expect(stale.release).toHaveBeenCalledTimes(1);
    expect(manager.getStatus()).toMatchObject({ state: 'paused', playlist_id: 17 });
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
  });

  it('keeps the playlist and the transition offset while replacing only the stream', async () => {
    const { manager, speaker } = fixture();
    const segment = clip();
    prepare.mockResolvedValueOnce(segment);
    expect(await manager.play(17, 0, 'loop')).toBe(true);
    const before = manager.getStatus();
    expect(before).toMatchObject({ can_seek: true, seek_strategy: 'local_segment' });
    expect(await manager.seekToPosition(90)).toBe(true);
    expect(speaker.playURL).toHaveBeenCalledTimes(2);
    expect(speaker.playURL).toHaveBeenLastCalledWith('acc', 'dev', segment.url,
      { title: song.title, artist: song.artist }, expect.any(Function));
    expect(manager.getStatus()).toMatchObject({
      playlist_id: 17, play_mode: 'loop', current_index: 0, queue: before.queue, duration: 120, position: 90,
    });
    expect(manager.absolutePosition(3)).toBe(93);
    expect(manager.absolutePosition(45)).toBe(120);
    await vi.advanceTimersByTimeAsync(31_999);
    expect(speaker.playURL).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(manager.getStatus()).toMatchObject({ playlist_id: 17, current_index: 1, position: 0 });
    expect(speaker.playURL).toHaveBeenCalledTimes(3);
    expect(segment.release).toHaveBeenCalledTimes(1);
    expect(manager.absolutePosition(2)).toBe(2);
  });

  it('retains the last paused selection silently, including zero, until resume', async () => {
    const { manager, speaker } = fixture();
    await manager.play(17);
    await manager.pause();
    expect(await manager.seekToPosition(70)).toBe(true);
    expect(manager.absolutePosition(11)).toBe(70);
    expect(await manager.seekToPosition(0)).toBe(true);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(manager.getStatus()).toMatchObject({ state: 'paused', position: 0, current_index: 0 });
    expect(manager.hasPendingSeek()).toBe(true);
    expect(prepare).not.toHaveBeenCalled();
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
    expect(await manager.resumePlaybackWithFallback()).toBe(true);
    expect(manager.hasPendingSeek()).toBe(false);
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ id: 21 }), 0);
    expect(speaker.resumePlay).not.toHaveBeenCalled();
    expect(speaker.playURL).toHaveBeenCalledTimes(2);
  });

  it('never retries a rejected seek by replaying the full track', async () => {
    const { manager, speaker } = fixture();
    const segment = clip();
    await manager.play(17);
    await manager.pause();
    await manager.seekToPosition(32);
    prepare.mockResolvedValueOnce(segment);
    speaker.playURL.mockResolvedValueOnce(false);
    expect(await manager.resumePlaybackWithFallback()).toBe(false);
    expect(await manager.replayCurrent()).toBe(false);
    expect(manager.getStatus()).toMatchObject({ state: 'paused', position: 32 });
    expect(segment.release).toHaveBeenCalledTimes(1);
    expect(speaker.playURL).toHaveBeenCalledTimes(2);
    expect(speaker.resumePlay).not.toHaveBeenCalled();
    await manager.next();
    expect(manager.hasPendingSeek()).toBe(false);
  });

  it('preserves active playback until preparation succeeds and discards stale work', async () => {
    const { manager, speaker } = fixture();
    await manager.play(17);
    let finish!: (value: ReturnType<typeof clip>) => void;
    prepare.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const old = manager.seekToPosition(30);
    await vi.advanceTimersByTimeAsync(5000);
    expect(manager.getPosition()).toBe(5);
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
    const current = clip();
    prepare.mockResolvedValueOnce(current);
    expect(await manager.seekToPosition(60)).toBe(true);
    const discarded = clip();
    finish(discarded);
    expect(await old).toBe(false);
    expect(discarded.release).toHaveBeenCalledTimes(1);
    expect(current.release).not.toHaveBeenCalled();
    expect(manager.absolutePosition(1)).toBe(61);
    expect(speaker.playURL).toHaveBeenCalledTimes(2);
    await manager.stop();
    manager.cleanup();
    expect(current.release).toHaveBeenCalledTimes(1);
    expect(manager.getStatus().can_seek).toBe(false);
  });

  it.each(['stop', 'next', 'pause'] as const)('does not send a clip after %s', async action => {
    const { manager, speaker } = fixture();
    await manager.play(17);
    let finish!: (value: ReturnType<typeof clip>) => void;
    prepare.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const seek = manager.seekToPosition(30);
    await manager[action]();
    const obsolete = clip();
    finish(obsolete);
    expect(await seek).toBe(false);
    expect(obsolete.release).toHaveBeenCalledTimes(1);
    expect(speaker.playURL).toHaveBeenCalledTimes(action === 'next' ? 2 : 1);
  });

  it('keeps the old timer on preparation error and refuses invalid positions', async () => {
    const { manager, speaker } = fixture();
    await manager.play(17);
    for (const bad of [NaN, Infinity, -1, 119.5, 120]) expect(await manager.seekToPosition(bad)).toBe(false);
    expect(prepare).not.toHaveBeenCalled();
    prepare.mockRejectedValueOnce(new Error('not available'));
    expect(await manager.seekToPosition(10)).toBe(false);
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(122_000);
    expect(manager.getStatus().current_index).toBe(1);
    expect(speaker.playURL).toHaveBeenCalledTimes(2);
  });

  it('lets the original queue advance while a slow seek is being prepared', async () => {
    const { manager, speaker } = fixture();
    await manager.play(17);
    let finish!: (value: ReturnType<typeof clip>) => void;
    prepare.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const seek = manager.seekToPosition(30);
    await vi.advanceTimersByTimeAsync(122_000);
    const late = clip();
    finish(late);
    expect(await seek).toBe(false);
    expect(late.release).toHaveBeenCalledTimes(1);
    expect(manager.getStatus()).toMatchObject({ current_index: 1, position: 0 });
    expect(speaker.playURL).toHaveBeenCalledTimes(2);
  });

  it('invalidates the service guard and refuses a late acknowledgement after stop', async () => {
    const { manager, speaker } = fixture();
    await manager.play(17);
    const segment = clip();
    prepare.mockResolvedValueOnce(segment);
    const guards: Array<boolean | undefined> = [];
    speaker.playURL.mockImplementationOnce(async (_account, _device, _url, _info, isCurrent) => {
      guards.push(isCurrent?.());
      await manager.stop();
      guards.push(isCurrent?.());
      return true;
    });
    expect(await manager.seekToPosition(44)).toBe(false);
    expect(guards).toEqual([true, false]);
    expect(manager.getStatus()).toMatchObject({ state: 'stopped', can_seek: false });
    expect(segment.release).toHaveBeenCalledTimes(1);
    expect(speaker.playURL).toHaveBeenCalledTimes(2);
  });

  it('keeps absolute position across pause, device calibration and a second jump', async () => {
    const { manager } = fixture();
    const first = clip();
    prepare.mockResolvedValueOnce(first);
    await manager.play(17);
    await manager.seekToPosition(31);
    manager.resetAutoNextTimer(manager.absolutePosition(4));
    await manager.pause();
    expect(manager.getPosition()).toBe(35);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await manager.resumePlaybackWithFallback()).toBe(true);
    expect(manager.getPosition()).toBe(35);
    await manager.seekToPosition(12);
    expect(first.release).toHaveBeenCalledTimes(1);
    expect(manager.getPosition()).toBe(12);
    expect(manager.absolutePosition(2)).toBe(14);
  });

  it.each(['/mina/resume', '/player/toggle'])('resumes paused remote selection via %s', async resume => {
    const { call, speaker } = fixture();
    expect(await call('/mina/play-url', { url: 'https://audio.example.org/song.mp3' })).toMatchObject({ success: true });
    expect(getDeviceStatusCache('acc', 'dev')?.duration).toBe(0);
    await vi.advanceTimersByTimeAsync(4100);
    expect((await call('/player/status')).data).toMatchObject({
      can_seek: true, seek_strategy: 'remote_segment', duration: 123, position: 5,
    });
    expect((await call('/mina/pause')).success).toBe(true);
    expect((await call('/player/seek', { position: 53 })).success).toBe(true);
    expect((await call('/player/status')).data).toMatchObject({ state: 'paused', position: 53 });
    expect(prepare).not.toHaveBeenCalled();
    expect((await call(resume)).success).toBe(true);
    expect(speaker.playURL).toHaveBeenCalledTimes(2);
    expect(speaker.resumePlay).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4100);
    expect((await call('/mina/status')).data.position).toBe(58);
    expect((await call('/player/status')).data).toMatchObject({ position: 58, duration: 123 });
  });

  it.each(['/mina/status', '/player/status'])('discards stale %s results from before a direct URL replaced the playlist', async route => {
    const { call, speaker, manager } = fixture();
    await manager.play(17);
    await vi.advanceTimersByTimeAsync(4100);
    let finish!: () => void;
    speaker.getPlayerStatus.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ data: { info: JSON.stringify({
        status: 2, volume: 30, play_song_detail: { duration: 120000, position: 99000 },
      }) } });
    }));
    const stale = call(route);
    await vi.advanceTimersByTimeAsync(1);
    await call('/mina/play-url', { url: 'https://audio.example.org/other.mp3' });
    finish();
    expect((await stale).data).toMatchObject({ state: 'playing', position: 0 });
    expect(manager.getStatus()).toMatchObject({ duration: 0, can_seek: false });
    expect(manager.isVoiceSuspended()).toBe(false);
    expect(getDeviceStatusCache('acc', 'dev')).toMatchObject({ state: 'playing', duration: 0 });
  });

  it('keeps a seek paused after a device escalated pause to stop, through both live and cached polls', async () => {
    const { call, manager, speaker } = fixture();
    await manager.play(17);
    speaker.pausePlayVerified.mockResolvedValueOnce('stopped');
    expect((await call('/mina/pause')).success).toBe(true);
    expect((await call('/player/seek', { position: 75 })).success).toBe(true);
    await vi.advanceTimersByTimeAsync(4500);
    speaker.getPlayerStatus.mockResolvedValueOnce({ data: { info: JSON.stringify({ status: 0, volume: 25 }) } });
    for (let poll = 0; poll < 2; poll++) {
      expect((await call('/player/status')).data).toMatchObject({
        state: 'paused', is_playing: false, position: 75, playlist_id: 17,
      });
    }
    expect(speaker.playURL).toHaveBeenCalledTimes(1);
    expect((await call('/mina/resume')).success).toBe(true);
    expect(speaker.playURL).toHaveBeenCalledTimes(2);
    expect(manager.getStatus()).toMatchObject({ state: 'playing', position: 75, playlist_id: 17 });
  });

  it('accepts remote track duration once, with no autonomous advance on direct streams', async () => {
    const { manager, speaker } = fixture();
    const direct = { ...song, type: 'remote', id: 0, duration: 0, url: 'https://audio.example.org/song.mp3' };
    await manager.playStandalone([direct], 0, 'once', { autoAdvance: false });
    for (const bad of [0, NaN, 7, 1201]) manager.observeDuration(bad);
    expect(manager.getStatus().can_seek).toBe(false);
    manager.observeDuration(99);
    expect(manager.getStatus().can_seek).toBe(true);
    expect(await manager.seekToPosition(34)).toBe(true);
    manager.observeDuration(65);
    expect(manager.getStatus().duration).toBe(99);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(manager.getStatus().state).toBe('playing');
    expect(speaker.playURL).toHaveBeenCalledTimes(2);
    await manager.playStandalone([{ ...direct, duration: 0, is_live: true }]);
    manager.observeDuration(88);
    expect(manager.getStatus().can_seek).toBe(false);
    expect(manager.getStatus().duration).toBe(0);
  });
});
