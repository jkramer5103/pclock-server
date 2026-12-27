package desktop

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

/* --------------------------------------------------------------- screen */

// Screenshot captures all outputs as JPEG. scale < 1 downsizes (used for live view).
func Screenshot(ctx context.Context, scale float64, quality int) ([]byte, error) {
	if !Has("grim") {
		return nil, errors.New("grim is not installed")
	}
	args := []string{"-t", "jpeg", "-q", strconv.Itoa(quality)}
	if scale > 0 && scale < 1 {
		args = append(args, "-s", strconv.FormatFloat(scale, 'f', 2, 64))
	}
	args = append(args, "-")
	return run(ctx, "grim", args...)
}

// StreamScreen calls emit with a JPEG frame at roughly fps until ctx ends.
func StreamScreen(ctx context.Context, fps int, emit func([]byte) error) error {
	interval := time.Second / time.Duration(clamp(fps, 1, 15))
	failures := 0
	for {
		start := time.Now()
		frame, err := Screenshot(ctx, 0.5, 60)
		if ctx.Err() != nil {
			return nil
		}
		if err != nil {
			// The screen can be briefly uncapturable (e.g. while hyprlock
			// takes over); keep trying, but give up if it never recovers.
			failures++
			if failures >= 20 {
				return err
			}
		} else {
			failures = 0
			if err := emit(frame); err != nil {
				return err
			}
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(interval - time.Since(start)):
		}
	}
}

/* --------------------------------------------------------------- camera */

// CameraDevice returns the configured device or the first /dev/video* that
// is a capture device (USB webcams also expose metadata nodes).
func CameraDevice(configured string) string {
	if configured != "" {
		return configured
	}
	nodes, _ := filepath.Glob("/sys/class/video4linux/video*")
	sort.Slice(nodes, func(i, j int) bool { return videoIndex(nodes[i]) < videoIndex(nodes[j]) })
	for _, n := range nodes {
		// index 0 is the primary (capture) node of a device.
		if idx, err := readTrim(filepath.Join(n, "index")); err == nil && idx != "0" {
			continue
		}
		return "/dev/" + filepath.Base(n)
	}
	return ""
}

func videoIndex(p string) int {
	n, _ := strconv.Atoi(strings.TrimPrefix(filepath.Base(p), "video"))
	return n
}

func HasCamera(configured string) bool {
	return Has("ffmpeg") && CameraDevice(configured) != ""
}

// CameraSnapshot grabs one well-exposed frame as JPEG.
func CameraSnapshot(ctx context.Context, device, size string) ([]byte, error) {
	dev := CameraDevice(device)
	if dev == "" {
		return nil, errors.New("no camera found")
	}
	args := []string{"-hide_banner", "-loglevel", "error", "-f", "v4l2"}
	if size != "" {
		args = append(args, "-video_size", size)
	}
	args = append(args,
		"-i", dev,
		// Skip the first frames while auto-exposure settles.
		"-vf", `select=gte(n\,15)`, "-frames:v", "1",
		"-c:v", "mjpeg", "-q:v", "3", "-f", "image2", "-",
	)
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	return run(ctx, "ffmpeg", args...)
}

// StreamCamera runs one ffmpeg process emitting MJPEG and calls emit per frame.
func StreamCamera(ctx context.Context, device, size string, fps int, emit func([]byte) error) error {
	dev := CameraDevice(device)
	if dev == "" {
		return errors.New("no camera found")
	}
	if size == "" {
		size = "640x480"
	}
	cmd := Command("ffmpeg",
		"-hide_banner", "-loglevel", "error",
		"-f", "v4l2", "-video_size", size, "-i", dev,
		"-vf", fmt.Sprintf("fps=%d", clamp(fps, 1, 30)),
		"-c:v", "mjpeg", "-q:v", "6", "-f", "mjpeg", "-",
	)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		return err
	}
	// Stop ffmpeg (and release the camera) as soon as the stream ends.
	go func() {
		<-ctx.Done()
		_ = cmd.Process.Kill()
	}()
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()

	err = splitJPEG(bufio.NewReaderSize(stdout, 256*1024), emit)
	if ctx.Err() != nil {
		return nil
	}
	if err == nil || errors.Is(err, io.EOF) {
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			return fmt.Errorf("ffmpeg: %s", msg)
		}
		return errors.New("camera stream ended")
	}
	return err
}

// splitJPEG reads concatenated JPEGs (SOI FFD8 … EOI FFD9) and emits each.
// Inside entropy-coded data 0xFF is always byte-stuffed, so FFD9 only occurs
// as a real end marker.
func splitJPEG(r *bufio.Reader, emit func([]byte) error) error {
	var frame []byte
	inFrame := false
	var prev byte
	for {
		b, err := r.ReadByte()
		if err != nil {
			return err
		}
		if !inFrame {
			if prev == 0xFF && b == 0xD8 {
				inFrame = true
				frame = append(frame[:0], 0xFF, 0xD8)
			}
			prev = b
			continue
		}
		frame = append(frame, b)
		if prev == 0xFF && b == 0xD9 {
			out := make([]byte, len(frame))
			copy(out, frame)
			if err := emit(out); err != nil {
				return err
			}
			inFrame = false
			b = 0
		}
		if len(frame) > 16*1024*1024 {
			return errors.New("camera frame too large")
		}
		prev = b
	}
}

/* --------------------------------------------------------------- helpers */

func run(ctx context.Context, name string, args ...string) ([]byte, error) {
	cmd := Command(name, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case <-ctx.Done():
		_ = cmd.Process.Kill()
		<-done
		return nil, ctx.Err()
	case err := <-done:
		if err != nil {
			msg := strings.TrimSpace(stderr.String())
			if msg == "" {
				msg = err.Error()
			}
			return nil, fmt.Errorf("%s: %s", name, msg)
		}
	}
	if stdout.Len() == 0 {
		return nil, fmt.Errorf("%s produced no output", name)
	}
	return stdout.Bytes(), nil
}

func readTrim(p string) (string, error) {
	data, err := os.ReadFile(p)
	return strings.TrimSpace(string(data)), err
}

func clamp(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}
