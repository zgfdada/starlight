import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canSegment, clearSegments, prepareSegment, serveSegment } from '../../src/player/segment';
import { setHostBaseUrl } from '../../src/utils/http';
import type { PlayerSong } from '../../src/player/manager';
import type { HTTPRequest } from '@songloft/plugin-sdk';

const key = 'f'.repeat(48);
const original = { type: 'local', id: 7, artist: 'Example', title: 'Preview',
  duration: 266, file_path: 'music/file.flac' } as PlayerSong;
const online = { ...original, type: 'remote', id: 0, url: 'https://cdn.example.org/file.mp3?sig=private' };
const serve = (file: string, method='GET') =>
  serveSegment({ path:'/seek-audio/'+file+'.mp3',method } as HTTPRequest);
const exec = vi.fn();
const getById = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('songloft', {command:{exec}, songs:{getById}, log:{ warn:vi.fn() }});
  setHostBaseUrl('https://player.example.org');
  exec.mockResolvedValue({exitCode:0,stdout:JSON.stringify({key})});
  getById.mockResolvedValue(original);
});
afterEach(() => {
  clearSegments();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});
describe('isolated seek transport', () => {
  it('only serves an issued handle and revokes it on release',async()=>{
    expect(serve(key)?.statusCode).toBe(404);
    const clip=await prepareSegment(original,100);
    expect(exec).toHaveBeenCalledWith('seek-audio',[],{timeout:48000,
      stdin:JSON.stringify({source:'music/file.flac',offset:100,duration:266})});
    expect(serve(key)?.serveFile?.filePath).toBe('seek-cache/'+key+'.mp3');
    expect(serve(key,'HEAD')?.statusCode).toBe(200);
    expect(serve(key,'POST')?.statusCode).toBe(404);
    expect(serve('../'+key)?.statusCode).toBe(404);
    clip.release(); clip.release();
    expect(serve(key)?.statusCode).toBe(404);
    expect(exec).toHaveBeenCalledTimes(2);
  });
  it('does not expose provider URLs and expires even without stop',async()=>{
    const clip=await prepareSegment(online,101);
    expect(clip.expiresAt).toBe(Date.now()+765000);
    expect(getById).not.toHaveBeenCalled();
    expect(clip.url).toBe('https://player.example.org/api/v1/jsplugin/starlight/seek-audio/'+key+'.mp3');
    vi.advanceTimersByTime(766000);
    expect(serve(key)?.statusCode).toBe(404);
  });
  it('rejects a changed library item before invoking any helper',async()=>{
    getById.mockResolvedValueOnce({...original,title:'Changed'});
    await expect(prepareSegment(original,1)).rejects.toThrow();
    expect(exec).not.toHaveBeenCalled();
  });
  it('rejects live, missing, manifest, and incomplete inputs',async()=>{
    expect(canSegment({...online,is_live:true})).toBe(false);
    expect(canSegment({...online,duration:0})).toBe(false);
    expect(canSegment({...online,url:'https://cdn.example.org/stream.m3u8'})).toBe(false);
    await expect(prepareSegment(online,266)).rejects.toThrow();
    exec.mockResolvedValueOnce({exitCode:1,stdout:''});
    await expect(prepareSegment(online,9)).rejects.toThrow();
    expect(serve(key)?.statusCode).toBe(404);
  });
});
