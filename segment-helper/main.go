package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	musicRoot   = "/app/music"
	dataRoot    = "/app/data/jsplugins_data/starlight"
	cacheName   = "seek-cache"
	maxDownload = 128 << 20
	maxLocal    = 512 << 20
	cacheTTL    = time.Hour
	budget      = 45 * time.Second
)

var denied = errors.New("invalid or unsupported")

type request struct {
	Source   string
	Duration float64
	Offset   float64
	Release  string
	Verify   bool
}
type system struct {
	music, data string
	encoder     func(context.Context, *os.File, *os.File, request) error
	downloader  func(context.Context, string, io.Writer) error
}

func keyOK(key string) bool {
	if len(key) != 48 || strings.ToLower(key) != key {
		return false
	}
	_, err := hex.DecodeString(key)
	return err == nil
}

func parse(in io.Reader) (request, error) {
	var r request
	raw, err := io.ReadAll(io.LimitReader(in, 16385))
	if err != nil || len(raw) > 16384 {
		return r, denied
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	if t, err := d.Token(); err != nil || t != json.Delim('{') {
		return r, denied
	}
	seen := map[string]bool{}
	for d.More() {
		key, err := d.Token()
		name, ok := key.(string)
		if err != nil || !ok || seen[name] {
			return r, denied
		}
		seen[name] = true
		value, err := d.Token()
		if err != nil {
			return r, denied
		}
		switch name {
		case "source":
			r.Source, ok = value.(string)
		case "duration":
			r.Duration, ok = value.(float64)
		case "offset":
			r.Offset, ok = value.(float64)
		case "verify":
			r.Verify, ok = value.(bool)
			if !r.Verify {
				return r, denied
			}
		case "release":
			r.Release, ok = value.(string)
		default:
			return r, denied
		}
		if !ok {
			return r, denied
		}
	}
	if t, err := d.Token(); err != nil || t != json.Delim('}') {
		return r, denied
	}
	if _, err := d.Token(); err != io.EOF {
		return r, denied
	}
	if seen["release"] {
		if len(seen) != 1 || !keyOK(r.Release) {
			return r, denied
		}
		return r, nil
	}
	if r.Verify {
		if !seen["offset"] || r.Offset != 0 || !strings.HasPrefix(r.Source, "http") {
			return r, denied
		}
		delete(seen, "verify")
	}
	if len(seen) != 3 || r.Source == "" || strings.TrimSpace(r.Source) != r.Source || len(r.Source) > 8192 || strings.IndexFunc(r.Source, func(ch rune) bool { return ch < 32 || ch == 127 }) >= 0 || !validTimes(r.Duration, r.Offset) {
		return r, denied
	}
	if _, err := musicName(r.Source); err != nil {
		u, err := url.Parse(r.Source)
		if err != nil || !validURL(u) {
			return r, denied
		}
	}
	return r, nil
}

func validTimes(duration, offset float64) bool {
	return duration >= 8 && duration <= 1200 && offset >= 0 && offset <= duration-1 && !math.IsNaN(offset)
}

func musicName(source string) (string, error) {
	var name string
	switch {
	case strings.HasPrefix(source, musicRoot+"/"):
		name = strings.TrimPrefix(source, musicRoot+"/")
	case strings.HasPrefix(source, "music/"):
		name = strings.TrimPrefix(source, "music/")
	default:
		return "", denied
	}
	if name == "." || !fs.ValidPath(name) || strings.ContainsAny(name, ":\\\x00") || !filepath.IsLocal(name) {
		return "", denied
	}
	return filepath.FromSlash(name), nil
}

func openDir(name string) (*os.Root, error) {
	st, err := os.Lstat(name)
	if err != nil || !st.IsDir() || st.Mode()&os.ModeSymlink != 0 {
		return nil, denied
	}
	return os.OpenRoot(name)
}

func openMusic(base, name string) (*os.File, error) {
	root, err := openDir(base)
	if err != nil {
		return nil, denied
	}
	defer root.Close()
	st, err := root.Stat(name)
	if err != nil || !st.Mode().IsRegular() || st.Size() < 128 || st.Size() > maxLocal {
		return nil, denied
	}
	f, err := root.OpenFile(name, os.O_RDONLY|safeOpen, 0)
	if err != nil {
		return nil, denied
	}
	st2, err := f.Stat()
	if err != nil || !os.SameFile(st, st2) || !st2.Mode().IsRegular() || st2.Size() < 128 || st2.Size() > maxLocal {
		f.Close()
		return nil, denied
	}
	return f, nil
}

func openCache(base string) (*os.Root, error) {
	root, err := openDir(base)
	if err != nil {
		return nil, denied
	}
	defer root.Close()
	if err := root.Mkdir(cacheName, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
		return nil, denied
	}
	st, err := root.Lstat(cacheName)
	if err != nil || !st.IsDir() || st.Mode()&os.ModeSymlink != 0 {
		return nil, denied
	}
	return root.OpenRoot(cacheName)
}
func remove(root *os.Root, name string) error {
	st, err := root.Lstat(name)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil || !st.Mode().IsRegular() {
		return denied
	}
	if err := root.Remove(name); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return denied
	}
	return nil
}
func collect(root *os.Root, now time.Time) {
	dir, err := root.Open(".")
	if err != nil {
		return
	}
	defer dir.Close()
	for i := 0; i < 32; i++ {
		entries, err := dir.ReadDir(128)
		for _, e := range entries {
			name := e.Name()
			ext := filepath.Ext(name)
			if (ext != ".mp3" && ext != ".part" && ext != ".source") || !keyOK(strings.TrimSuffix(name, ext)) {
				continue
			}
			st, err := root.Lstat(name)
			if err == nil && st.Mode().IsRegular() && now.Sub(st.ModTime()) >= cacheTTL {
				_ = remove(root, name)
			}
		}
		if err != nil {
			break
		}
	}
}

func execute(ctx context.Context, in io.Reader, sys system) (string, string) {
	ch := make(chan request, 1)
	go func() {
		if req, err := parse(in); err == nil {
			ch <- req
		}
		close(ch)
	}()
	var r request
	select {
	case req, ok := <-ch:
		if !ok {
			return "", "request"
		}
		r = req
	case <-ctx.Done():
		return "", "timeout"
	}
	cache, err := openCache(sys.data)
	if err != nil {
		return "", "cache"
	}
	defer cache.Close()
	collect(cache, time.Now())
	if r.Release != "" {
		if remove(cache, r.Release+".mp3") != nil {
			return "", "release"
		}
		return "", ""
	}
	var id [24]byte
	if _, err := rand.Read(id[:]); err != nil {
		return "", "entropy"
	}
	key := hex.EncodeToString(id[:])
	var f *os.File
	if name, err := musicName(r.Source); err == nil {
		f, err = openMusic(sys.music, name)
		if err != nil {
			return "", "local"
		}
		defer f.Close()
	} else {
		src := key + ".source"
		f, err = cache.OpenFile(src, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
		if err != nil {
			return "", "cache"
		}
		defer cache.Remove(src)
		defer f.Close()
		if err := sys.downloader(ctx, r.Source, f); err != nil {
			if errors.Is(err, rejectedAudio) {
				return "", "invalid"
			}
			return "", "download"
		}
	}
	if r.Verify {
		format, e := demux(f)
		if e != nil {
			return "", "probe"
		}
		var buf limitedOutput
		args := append(inputFlags(format), "-select_streams", "a:0", "-show_entries", "stream=codec_type,codec_name,duration:format=duration:format_tags=title,artist", "-of", "json", "-i", sourceFD)
		if command(ctx, probeBin, f, &buf, args) != nil {
			return "", "probe"
		}
		actual, e := parseProbe(buf.data.Bytes())
		if e != nil || !compatible(r, actual) {
			return "", "duration"
		}
		var doc struct {
			Format struct {
				Tags struct{ Title, Artist string }
			}
		}
		if json.Unmarshal(buf.data.Bytes(), &doc) != nil {
			return "", "probe"
		}
		payload, _ := json.Marshal(map[string]any{"verified": true, "title": doc.Format.Tags.Title, "artist": doc.Format.Tags.Artist})
		return string(payload), ""
	}
	tmp := key + ".part"
	out, err := cache.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		return "", "cache"
	}
	defer cache.Remove(tmp)
	defer out.Close()
	if err = sys.encoder(ctx, f, out, r); err != nil {
		if errors.Is(err, errProbe) {
			return "", "probe"
		}
		if errors.Is(err, errDuration) {
			return "", "duration"
		}
		return "", "encode"
	}
	if ctx.Err() != nil {
		return "", "timeout"
	}
	if out.Close() != nil || cache.Rename(tmp, key+".mp3") != nil {
		return "", "cache"
	}
	return key, ""
}
func run() int {
	log.SetOutput(io.Discard)
	ctx, cancel := context.WithTimeout(context.Background(), budget)
	defer cancel()
	key, code := execute(ctx, os.Stdin, system{musicRoot, dataRoot, encode, fetch})
	if code != "" {
		if ctx.Err() != nil {
			code = "timeout"
		}
		fmt.Printf("{\"error\":%q}\n", code)
		return 1
	}
	if strings.HasPrefix(key, "{") {
		fmt.Println(key)
		return 0
	}
	if key == "" {
		fmt.Println("{\"released\":true}")
	} else {
		fmt.Printf("{\"key\":%q}\n", key)
	}
	return 0
}
func main() { os.Exit(run()) }
