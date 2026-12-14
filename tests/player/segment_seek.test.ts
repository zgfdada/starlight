import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRouter, type HTTPRequest } from '@songloft/plugin-sdk';
import { registerDeviceHandlers } from '../../src/handlers/device';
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

function fixture() {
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
    config as unknown as ConfigManager);
  const router = createRouter();
  const map = { getOrCreate: async () => manager, get: () => manager } as unknown as PlaylistManagerMap;
  registerDeviceHandlers(router, speaker as unknown as MinaService, {} as never, map);
  registerPlaylistHandlers(router, map, speaker as unknown as MinaService);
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
    vi.clearAllTimers();
    vi.useRealTimers();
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
