# 在原歌单里拖动音箱播放进度

本补丁扩展 Starlight 的音箱播放管理器。上游归档版本、浏览器本地播放器和 HA 卡片各自独立。HA 需要读取播放器返回的 `can_seek` 并调用 `media_player.media_seek`。卡片搜索的本地优先策略由 HA 集成提供。

## 构建

使用 Node.js 22 或更高版本、npm 和 Go 1.25 或更高版本。默认构建 Linux amd64。需要交叉编译 Linux arm64 时把环境变量 `SEEK_GOARCH` 设为 `arm64`，该架构未实机验证。

```sh
npm ci
npm run typecheck
npm test
cd segment-helper
go test ./...
go vet ./...
cd ..
npm run build:seek
```

使用 `dist/starlight.jsplugin.zip`。确认包内有 `bin/seek-audio`。原有的 `npm run build` 只打包已有文件，在干净目录中不会编译 Go 程序。上游发行包不含此补丁。正式安装前请备份原插件包、配置和音源，等音箱空闲后再更新。请自行配置有权使用的音源。

## 环境和工作方式

- 目标为 Songloft Linux 容器，测试环境使用 v2.13.15。依赖容器内的 `/bin/ffmpeg`、`/bin/ffprobe`、`libmp3lame`、`/app/music` 和 `/app/data/jsplugins_data/starlight`。插件需要 command 和 fs 权限，数据卷需允许执行。音箱必须能访问配置的 Songloft 地址。
- 新点播后，`/api/v1/jsplugin/starlight/api/miot/player/status` 报告 `can_seek` 和 `seek_strategy`。拖动时按原方式调用 `/player/seek`，传账号、设备及目标秒数。流程不会用新单曲替换原队列。暂停时只预选时间，恢复后才生成并播放片段。重载时从配置恢复的旧队列需要新点播后才能跳转。
- 本地文件按曲库 ID 回查，在线歌曲使用当前曲目可用的 HTTP 或 HTTPS 音频地址。在线需要临时取回完整音频，原文件不写入曲库。直播、缺少时长、已过期、试听、无法完整读取或时长不一致的音频不适用。可处理 8 到 1200 秒的歌曲，本地文件最大 512 MiB，在线最大 128 MiB，处理预算约 10 秒。输出为 192 kbps MP3，可能有短暂衔接延迟。
- 片段保存在插件目录内，沿用 Songloft 端口。随机链接在剩余时长加 10 分钟后失效，也会在切换或停止后撤销。持有链接的人在有效期内可读取对应片段，请勿公开分享或在日志里暴露。原始音频地址不包含在片段链接里。
- 默认拦截私网、回环和保留地址。使用 Fake-IP 代理时，仅允许指定酷我 CDN 和可选的单一服务域名通过 HTTPS 443 访问代理地址。按需在本地构建时设置 `SEEK_PROXY_PROVIDER` 为确切域名，保持 TLS 验证。该值会写入本机构建的二进制文件，请勿公开包含个人配置的产物。

## 验证与回退

用测试音频核对分段长度、Range 请求、暂停再继续、下一首和换歌时旧请求失效。模拟投放只验证请求流程，需实际音箱才能确定听感。回退时恢复原插件安装包并重新加载，保留原数据目录和曲库。
