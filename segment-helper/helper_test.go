package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func song(source string, duration, offset float64) string {
	data, _ := json.Marshal(map[string]any{"source": source, "duration": duration, "offset": offset})
	return string(data)
}
func TestStrictInput(t *testing.T) {
	for _, s := range []string{song("/app/music/中文名/一.mp3", 8, 0), song("music/sub/a.flac", 1200, 1199), song("https://cdn.example.org/a.mp3?sig=abcdef", 293.6, 91), song("http://8.8.8.8/t", 9, 8), `{"release":"` + strings.Repeat("a", 48) + `"}`} {
		if _, err := parse(strings.NewReader(s)); err != nil {
			t.Errorf("valid input rejected %q", s)
		}
	}
	for _, raw := range []string{
		`{}`, `[]`, `{"source":"music/a","duration":8}`, `{"source":"music/a","duration":8,"offset":null}`, `{"source":"music/a","duration":8,"offset":0,"offset":7}`,
		`{"source":"music/a","duration":8,"offset":0,"command":true}`, `{"release":"../x"}`, `{"release":"` + strings.Repeat("F", 48) + `"}`, `{"release":"` + strings.Repeat("f", 48) + `","offset":0}`,
		song("music/a", 293, 293), song("music/a", 293, -0.01), song("music/a", 7.9, 0), song("music/a", 1201, 0), song("music/a", 10, 0) + "{}", strings.Repeat("a", 16385),
	} {
		if _, err := parse(strings.NewReader(raw)); err == nil {
			t.Error("bad input accepted")
		}
	}
	for _, source := range []string{"music/", "music/../x", "music/./x", "music//x", "/app/music2/x", "/app/music/../../etc/passwd", "/music/a", "music/C:/windows", "music/..\\escape", "music/\nabc", "file:///etc/passwd", "//1.1.1.1/x", "https://u:p@cdn.example.org/file", "http://localhost/", "http://localhost.local/", "http://[::1]:8000", "http://127.0.0.1/x", "http://192.168.3.8/x", "http://[::ffff:10.1.1.1]/x", "http://example.org:0/x", "https://test.example/x#fragment"} {
		if _, err := parse(strings.NewReader(song(source, 100, 10))); err == nil {
			t.Errorf("invalid source accepted %q", source)
		}
	}
}

func TestPublicOnly(t *testing.T) {
	for _, addr := range []string{"0.0.0.0", "10.0.0.1", "100.64.10.3", "127.1.2.3", "169.254.169.254", "168.63.129.16", "172.31.0.9", "192.0.0.4", "192.168.31.5", "192.0.2.11", "198.18.11.4", "198.51.100.8", "203.0.113.1", "224.1.1.1", "240.7.7.7", "255.255.255.255", "::1", "fc00::1", "fe80::7", "ff00::4", "2001:db8::8", "2002:7f00:1::", "64:ff9b::a00:1", "::ffff:127.0.0.1"} {
		if public(netip.MustParseAddr(addr)) {
			t.Errorf("unsafe address accepted: %s", addr)
		}
	}
	for _, addr := range []string{"8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"} {
		if !public(netip.MustParseAddr(addr)) {
			t.Errorf("public rejected %s", addr)
		}
	}
}
func TestPinnedDialAndRebinding(t *testing.T) {
	var lookups, connections int
	resolver := func(context.Context, string, string) ([]netip.Addr, error) {
		lookups++
		answer := []netip.Addr{netip.MustParseAddr("1.1.1.1")}
		if lookups > 1 {
			answer = append(answer, netip.MustParseAddr("10.0.0.1"))
		}
		return answer, nil
	}
	dial := func(_ context.Context, network, addr string) (net.Conn, error) {
		connections++
		if network != "tcp" || addr != "1.1.1.1:443" {
			t.Fatal("unvalidated or unpinned address")
		}
		return nil, nil
	}
	fn := guardedDial(resolver, dial)
	if _, err := fn(context.Background(), "tcp", "host.example:443"); err != nil {
		t.Fatal(err)
	}
	if _, err := fn(context.Background(), "tcp", "host.example:443"); err == nil {
		t.Fatal("mixed DNS accepted")
	}
	if connections != 1 || lookups != 2 {
		t.Fatal("unexpected DNS or connection count")
	}
}
func TestRouterFakeAddresses(t *testing.T) {
	ip := netip.MustParseAddr("198.18.0.19")
	if !fakeCDN("car-er.kuwo.cn", "443", ip, true) {
		t.Fatal("https CDN inaccessible")
	}
	for _, bad := range []string{"198.18.0.19", "kuwo.cn.other.net", "badkuwo.cn", "localhost", "other.com"} {
		if fakeCDN(bad, "443", ip, true) {
			t.Fatal("untrusted host")
		}
	}
	if fakeCDN("car-er.kuwo.cn", "443", ip, false) || fakeCDN("car-er.kuwo.cn", "80", ip, true) || fakeCDN("car-er.kuwo.cn", "443", netip.MustParseAddr("10.2.3.4"), true) {
		t.Fatal("unsafe endpoint")
	}
	r, _ := http.NewRequest("GET", "http://car-er.kuwo.cn:80/music?source=1", nil)
	if checkRedirect(r, nil) != nil || r.URL.String() != "https://car-er.kuwo.cn/music?source=1" {
		t.Fatal("CDN upgrade")
	}
}
func TestRedirect(t *testing.T) {
	req := func(raw string) *http.Request {
		u, _ := url.Parse(raw)
		return &http.Request{URL: u, Header: http.Header{"Referer": {"source"}, "Authorization": {"auth"}, "Cookie": {"cookie"}}}
	}
	via := []*http.Request{req("https://cdn.example/x")}
	for _, target := range []string{"http://cdn.example/x", "https://127.0.0.1/x", "https://a:b@cdn.example/x", "file:///example"} {
		if checkRedirect(req(target), via) == nil {
			t.Fatal("invalid redirect")
		}
	}
	r := req("https://other.example/x")
	if checkRedirect(r, via) != nil || len(r.Header) != 0 {
		t.Fatal("redirect headers retained")
	}
	if checkRedirect(r, []*http.Request{r, r, r, r}) == nil {
		t.Fatal("redirect cap")
	}
}
func TestFixedAudioResponse(t *testing.T) {
	body := strings.Repeat("x", 1024)
	makeResponse := func() *http.Response {
		return &http.Response{StatusCode: 200, ContentLength: 1024, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": {"audio/mpeg"}}}
	}
	if copyResponse(io.Discard, makeResponse()) != nil {
		t.Fatal("valid response rejected")
	}
	for _, change := range []func(*http.Response){
		func(r *http.Response) { r.StatusCode = 206 }, func(r *http.Response) { r.ContentLength = 1023 }, func(r *http.Response) { r.ContentLength = 1025 }, func(r *http.Response) { r.ContentLength = maxDownload + 1 }, func(r *http.Response) { r.ContentLength = -1 },
		func(r *http.Response) { r.Header.Set("Content-Type", "text/html") }, func(r *http.Response) { r.Header.Set("Content-Type", "audio/x-mpegurl") }, func(r *http.Response) { r.Header.Set("icy-name", "live") }, func(r *http.Response) { r.TransferEncoding = []string{"chunked"} }, func(r *http.Response) { r.Header.Set("Content-Encoding", "gzip") },
	} {
		r := makeResponse()
		change(r)
		if copyResponse(io.Discard, r) == nil {
			t.Fatal("unsafe or truncated response accepted")
		}
	}
}
func TestProbeAndPreview(t *testing.T) {
	valid := `{"streams":[{"codec_type":"audio","codec_name":"mp3","duration":"293.1"}],"format":{"duration":"280"}}`
	d, err := parseProbe([]byte(valid))
	req := request{Duration: 293, Offset: 91}
	if err != nil || d != 293.1 || !compatible(req, d) || compatible(req, 30) || compatible(req, 300) || compatible(req, 90) {
		t.Fatal("duration check")
	}
	for _, data := range []string{`{"streams":[]}`, strings.Replace(valid, "audio", "video", 1), strings.Replace(valid, "mp3", "unknown", 1), strings.Replace(valid, "293.1", "NaN", 1), strings.Replace(valid, "293.1", "Inf", 1)} {
		if _, err := parseProbe([]byte(data)); err == nil {
			t.Fatal("invalid probe accepted")
		}
	}
	file, err := os.CreateTemp(t.TempDir(), "audio")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	for magic, want := range map[string]string{"ID3": "mp3", "\xff\xfb": "mp3", "fLaC": "flac", "OggS": "ogg", "RIFFxxxxWAVE": "wav", "xxxxftyp": "mov", "\xff\xf1": "aac", "#EXTM3U": "", "<html>": "", "ffconcat version 1.0": ""} {
		if _, err := file.WriteAt([]byte(magic+strings.Repeat(" ", 16)), 0); err != nil {
			t.Fatal(err)
		}
		if got, _ := demux(file); got != want {
			t.Errorf("wrong demux %q got %q", magic, got)
		}
	}
}
func TestMusicConfined(t *testing.T) {
	dir := t.TempDir()
	nested := filepath.Join(dir, "music")
	if err := os.Mkdir(nested, 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"music/song.mp3", "outside"} {
		if err := os.WriteFile(filepath.Join(dir, name), bytes.Repeat([]byte{1}, 512), 0600); err != nil {
			t.Fatal(err)
		}
	}
	f, err := openMusic(nested, "song.mp3")
	if err != nil {
		t.Fatal(err)
	}
	f.Close()
	if f, err := openMusic(nested, "../outside"); err == nil {
		f.Close()
		t.Fatal("outside file opened")
	}
}

func TestMusicOutsideSymlink(t *testing.T) {
	dir := t.TempDir()
	nested := filepath.Join(dir, "music")
	if err := os.Mkdir(nested, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "outside"), bytes.Repeat([]byte{1}, 512), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(dir, "outside"), filepath.Join(nested, "escape")); err != nil {
		t.Skip("symlink permission unavailable")
	}
	if f, err := openMusic(nested, "escape"); err == nil {
		f.Close()
		t.Fatal("symlink escaped")
	}
}
func TestCacheLifecycleAndCleanup(t *testing.T) {
	base := t.TempDir()
	s := system{music: base, data: base}
	s.downloader = func(ctx context.Context, _ string, w io.Writer) error { _, err := w.Write([]byte("audio")); return err }
	s.encoder = func(ctx context.Context, in, out *os.File, r request) error {
		if r.Offset != 91 || r.Duration != 293 {
			t.Fatal("request altered")
		}
		_, err := out.Write([]byte("output"))
		return err
	}
	send := func(raw string) (string, string) { return execute(context.Background(), strings.NewReader(raw), s) }
	req := song("https://cdn.example/test", 293, 91)
	k, errcode := send(req)
	if !keyOK(k) || errcode != "" {
		t.Fatal("unexpected success format", errcode)
	}
	dir := filepath.Join(base, cacheName)
	files := func() []os.DirEntry {
		list, err := os.ReadDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		return list
	}
	if got := files(); len(got) != 1 || got[0].Name() != k+".mp3" {
		t.Fatal("unwanted artifacts")
	}
	for i := 0; i < 2; i++ {
		if _, code := send(fmt.Sprintf(`{"release":%q}`, k)); code != "" || len(files()) != 0 {
			t.Fatal("release failed")
		}
	}
	s.encoder = func(context.Context, *os.File, *os.File, request) error { return errDuration }
	if _, code := send(req); code != "duration" || len(files()) != 0 {
		t.Fatal("failed encode leak")
	}
	s.downloader = func(context.Context, string, io.Writer) error { return denied }
	if _, code := send(req); code != "download" || len(files()) != 0 {
		t.Fatal("download error leak")
	}
	for _, suffix := range []string{".mp3", ".part", ".source", ".unrelated"} {
		if err := os.WriteFile(filepath.Join(dir, k+suffix), []byte("x"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	root, err := openCache(base)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	collect(root, time.Now().Add(cacheTTL+time.Minute))
	if got := files(); len(got) != 1 || got[0].Name() != k+".unrelated" {
		t.Fatal("ttl cleanup")
	}
}
func TestStalledInput(t *testing.T) {
	rd, wr := io.Pipe()
	defer rd.Close()
	defer wr.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Millisecond)
	defer cancel()
	if _, code := execute(ctx, rd, system{}); code != "timeout" {
		t.Fatal("input timeout not enforced")
	}
}
