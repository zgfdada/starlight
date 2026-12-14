package main

import (
	"context"
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"
)

// Optional in an isolated Linux container with the two app binaries.
// Never reads a real song and does not play audio.
func TestLinuxOfflineTranscode(t *testing.T) {
	for _, name := range []string{probeBin, encodeBin} {
		if _, err := os.Stat(name); err != nil {
			t.Skip("requires ffprobe and ffmpeg")
		}
	}
	const sampleRate = 16000
	const payload = 12 * sampleRate * 2
	wave := make([]byte, payload+44)
	copy(wave, "RIFF")
	binary.LittleEndian.PutUint32(wave[4:], payload+36)
	copy(wave[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(wave[16:], 16)
	binary.LittleEndian.PutUint16(wave[20:], 1)
	binary.LittleEndian.PutUint16(wave[22:], 1)
	binary.LittleEndian.PutUint32(wave[24:], sampleRate)
	binary.LittleEndian.PutUint32(wave[28:], sampleRate*2)
	binary.LittleEndian.PutUint16(wave[32:], 2)
	binary.LittleEndian.PutUint16(wave[34:], 16)
	copy(wave[36:], "data")
	binary.LittleEndian.PutUint32(wave[40:], payload)
	dir := t.TempDir()
	in, err := os.Create(filepath.Join(dir, "input.wav"))
	if err != nil {
		t.Fatal(err)
	}
	defer in.Close()
	if _, err := in.Write(wave); err != nil {
		t.Fatal(err)
	}
	out, err := os.Create(filepath.Join(dir, "result.mp3"))
	if err != nil {
		t.Fatal(err)
	}
	defer out.Close()
	ctx, cancel := context.WithTimeout(context.Background(), budget)
	defer cancel()
	if err := encode(ctx, in, out, request{Duration: 293, Offset: 5}); err != errDuration {
		t.Fatalf("expected sample rejection, got %v", err)
	}
	if err := encode(ctx, in, out, request{Duration: 12, Offset: 5}); err != nil {
		t.Fatal(err)
	}
	seconds, err := probe(ctx, out, "mp3")
	if err != nil || seconds < 6.9 || seconds > 7.2 {
		t.Fatalf("unexpected duration %.3f, probe: %v", seconds, err)
	}
}
