package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"os/exec"
	"strconv"
	"time"
)

const sourceFD = "/proc/self/fd/0"
const probeBin = "/bin/ffprobe"
const encodeBin = "/bin/ffmpeg"

var errProbe = errors.New("probe")
var errDuration = errors.New("duration")

// Select a single binary demuxer before handing data to either binary.
// No playlist, concat, external data references, autodetection or network.
func demux(f *os.File) (string, error) {
	var head [12]byte
	if _, err := f.ReadAt(head[:], 0); err != nil {
		return "", errProbe
	}
	switch {
	case string(head[:4]) == "fLaC":
		return "flac", nil
	case string(head[:4]) == "OggS":
		return "ogg", nil
	case string(head[:4]) == "RIFF" && string(head[8:]) == "WAVE":
		return "wav", nil
	case string(head[4:8]) == "ftyp":
		return "mov", nil
	case head[0] == 0xff && head[1]&0xf6 == 0xf0:
		return "aac", nil
	case string(head[:3]) == "ID3" || (head[0] == 0xff && head[1]&0xe6 == 0xe2):
		return "mp3", nil
	}
	return "", errProbe
}

func inputFlags(format string) []string {
	flags := []string{"-v", "error", "-max_alloc", "67108864", "-protocol_whitelist", "file", "-format_whitelist", format, "-probesize", "2097152", "-analyzeduration", "3000000", "-f", format}
	if format == "mov" {
		flags = append(flags, "-enable_drefs", "0", "-use_absolute_path", "0")
	}
	return flags
}

func command(ctx context.Context, bin string, input *os.File, out io.Writer, args []string) error {
	if _, err := input.Seek(0, io.SeekStart); err != nil {
		return denied
	}
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = []string{"LC_ALL=C"}
	cmd.Stdin = input
	cmd.Stdout = out
	cmd.WaitDelay = 100 * time.Millisecond
	return cmd.Run()
}

type limitedOutput struct{ data bytes.Buffer }

func (b *limitedOutput) Write(p []byte) (int, error) {
	if b.data.Len()+len(p) > 16384 {
		return 0, denied
	}
	return b.data.Write(p)
}

func probe(ctx context.Context, f *os.File, format string) (float64, error) {
	var buf limitedOutput
	args := append(inputFlags(format), "-select_streams", "a:0", "-show_entries", "stream=codec_type,codec_name,duration:format=duration", "-of", "json", "-i", sourceFD)
	if command(ctx, probeBin, f, &buf, args) != nil {
		return 0, errProbe
	}
	return parseProbe(buf.data.Bytes())
}

func parseProbe(raw []byte) (float64, error) {
	var doc struct {
		Streams []struct {
			Type     string `json:"codec_type"`
			Name     string `json:"codec_name"`
			Duration string `json:"duration"`
		} `json:"streams"`
		Format struct {
			Duration string `json:"duration"`
		} `json:"format"`
	}
	if json.Unmarshal(raw, &doc) != nil || len(doc.Streams) != 1 || doc.Streams[0].Type != "audio" {
		return 0, errProbe
	}
	stream := doc.Streams[0]
	switch stream.Name {
	case "mp3", "flac", "vorbis", "opus", "alac", "aac", "pcm_u8", "pcm_s16le", "pcm_s24le", "pcm_s32le", "pcm_f32le", "pcm_f64le":
	default:
		return 0, errProbe
	}
	value := stream.Duration
	if value == "" || value == "N/A" {
		value = doc.Format.Duration
	}
	duration, err := strconv.ParseFloat(value, 64)
	if err != nil || !(duration > 0 && duration < 1210) {
		return 0, errProbe
	}
	return duration, nil
}
func number(n float64) string { return strconv.FormatFloat(n, 'f', 3, 64) }

func compatible(r request, actual float64) bool {
	return actual >= 8 && actual <= 1200 && math.Abs(actual-r.Duration) <= 2 && actual > r.Offset
}
func encode(ctx context.Context, in, out *os.File, r request) error {
	format, err := demux(in)
	if err != nil {
		return err
	}
	actual, err := probe(ctx, in, format)
	if err != nil {
		return err
	}
	if !compatible(r, actual) {
		return errDuration
	}
	remaining := actual - r.Offset
	args := append(inputFlags(format), "-nostdin", "-ss", number(r.Offset), "-i", sourceFD,
		"-map", "0:a:0", "-map_metadata", "-1", "-map_chapters", "-1", "-vn", "-sn", "-dn",
		"-t", number(remaining), "-ac", "2", "-ar", "44100", "-threads", "1",
		"-c:a", "libmp3lame", "-compression_level", "7", "-b:a", "192k", "-f", "mp3", "-fs", "30000000", "pipe:1")
	// Output is a pipe descriptor attached to a private regular file, never
	// opened by path, with no inherited tags or playlist references.
	if err := command(ctx, encodeBin, in, out, args); err != nil {
		return denied
	}
	st, err := out.Stat()
	if err != nil || st.Size() < 4096 || st.Size() > 30000000 {
		return denied
	}
	// CBR frames carry 24000 bytes per second. Reject truncated data even
	// when the input metadata claims it contains an entire song.
	if math.Abs(float64(st.Size())/24000-remaining) > math.Min(1.0, remaining*0.1+0.12) {
		return errDuration
	}
	return nil
}
