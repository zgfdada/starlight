/** 设备播放状态缓存（避免多调用方重复查询设备） */
export interface DeviceStatusCache {
  volume: number;
  state: string;
  position: number;  // 秒
  duration: number;  // 秒
  timestamp: number;
  volumeLockedUntil: number;  // 用户显式设置音量后锁定期截止时间戳
}
export const deviceStatusCache: Map<string, DeviceStatusCache> = new Map();
export const deviceStatusInflight: Map<string, Promise<any>> = new Map();
export const DEVICE_STATUS_TTL = 4000; // 4秒缓存，略短于前端5秒轮询间隔

/** 主动更新设备状态缓存（供外部调用，如 playURL 成功后刷新） */
export function updateDeviceStatusCache(accountId: string, deviceId: string, data: Partial<DeviceStatusCache> & { lockVolume?: boolean }): void {
  const key = accountId + ':' + deviceId;
  const existing = deviceStatusCache.get(key);
  if (data.state !== undefined) deviceStatusInflight.delete(key);
  deviceStatusCache.set(key, {
    volume: data.volume ?? existing?.volume ?? -1,
    state: data.state ?? existing?.state ?? 'idle',
    position: data.position ?? existing?.position ?? 0,
    duration: data.duration ?? existing?.duration ?? 0,
    timestamp: Date.now(),
    volumeLockedUntil: data.lockVolume ? Date.now() + 10000 : (existing?.volumeLockedUntil ?? 0),
  });
}

/** 读取设备状态缓存（供 /mina/status 探针使用） */
export function getDeviceStatusCache(accountId: string, deviceId: string): DeviceStatusCache | undefined {
  return deviceStatusCache.get(accountId + ':' + deviceId);
}
