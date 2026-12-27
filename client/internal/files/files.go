// Package files implements remote file browsing, download and upload.
package files

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const ChunkSize = 256 * 1024

// Expand resolves ~ and makes the path absolute and clean.
func Expand(p string) (string, error) {
	if p == "" || p == "~" || strings.HasPrefix(p, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		p = filepath.Join(home, strings.TrimPrefix(strings.TrimPrefix(p, "~"), "/"))
	}
	if !filepath.IsAbs(p) {
		return "", fmt.Errorf("path must be absolute: %s", p)
	}
	return filepath.Clean(p), nil
}

type Entry struct {
	Name   string `json:"name"`
	Dir    bool   `json:"dir"`
	Link   bool   `json:"link,omitempty"`
	Size   int64  `json:"size"`
	Mtime  int64  `json:"mtime"`
	Hidden bool   `json:"hidden,omitempty"`
}

type Listing struct {
	Path    string  `json:"path"`
	Parent  string  `json:"parent,omitempty"`
	Home    string  `json:"home"`
	Entries []Entry `json:"entries"`
}

func List(p string) (*Listing, error) {
	abs, err := Expand(p)
	if err != nil {
		return nil, err
	}
	dirents, err := os.ReadDir(abs)
	if err != nil {
		return nil, err
	}
	home, _ := os.UserHomeDir()
	out := &Listing{Path: abs, Home: home, Entries: make([]Entry, 0, len(dirents))}
	if abs != "/" {
		out.Parent = filepath.Dir(abs)
	}
	for _, d := range dirents {
		e := Entry{Name: d.Name(), Hidden: strings.HasPrefix(d.Name(), ".")}
		info, err := d.Info()
		if err != nil {
			continue
		}
		if info.Mode()&os.ModeSymlink != 0 {
			e.Link = true
			// Follow the link so a linked directory can be browsed into.
			if target, err := os.Stat(filepath.Join(abs, d.Name())); err == nil {
				info = target
			}
		}
		e.Dir = info.IsDir()
		if !e.Dir {
			e.Size = info.Size()
		}
		e.Mtime = info.ModTime().UnixMilli()
		out.Entries = append(out.Entries, e)
	}
	sort.Slice(out.Entries, func(i, j int) bool {
		a, b := out.Entries[i], out.Entries[j]
		if a.Dir != b.Dir {
			return a.Dir
		}
		return strings.ToLower(a.Name) < strings.ToLower(b.Name)
	})
	return out, nil
}

// Read streams a regular file to emit in ChunkSize pieces. The final call has last=true.
func Read(p string, emit func(seq int, data []byte, last bool) error) error {
	abs, err := Expand(p)
	if err != nil {
		return err
	}
	f, err := os.Open(abs)
	if err != nil {
		return err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return err
	}
	if !st.Mode().IsRegular() {
		return errors.New("not a regular file")
	}
	buf := make([]byte, ChunkSize)
	seq := 0
	for {
		n, err := io.ReadFull(f, buf)
		if err == io.EOF || err == io.ErrUnexpectedEOF {
			return emit(seq, buf[:n], true)
		}
		if err != nil {
			return err
		}
		if err := emit(seq, buf[:n], false); err != nil {
			return err
		}
		seq++
	}
}

/* --------------------------------------------------------------- uploads */

const uploadIdleTimeout = 60 * time.Second

type upload struct {
	target  string
	tmp     *os.File
	size    int64
	written int64
	seq     int
	timer   *time.Timer
}

// Uploads tracks in-progress uploads, keyed by request id.
type Uploads struct {
	mu sync.Mutex
	m  map[string]*upload
}

func NewUploads() *Uploads { return &Uploads{m: map[string]*upload{}} }

// Begin opens a temp file next to the target; it is renamed into place on Finish.
func (u *Uploads) Begin(id, p string, size int64) error {
	target, err := Expand(p)
	if err != nil {
		return err
	}
	if st, err := os.Stat(target); err == nil && st.IsDir() {
		return errors.New("target is a directory")
	}
	dir := filepath.Dir(target)
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		return fmt.Errorf("directory does not exist: %s", dir)
	}
	tmp, err := os.CreateTemp(dir, ".pclock-upload-*")
	if err != nil {
		return err
	}
	up := &upload{target: target, tmp: tmp, size: size}
	up.timer = time.AfterFunc(uploadIdleTimeout, func() { u.Abort(id) })
	u.mu.Lock()
	u.m[id] = up
	u.mu.Unlock()
	return nil
}

// Chunk appends data. It returns done=true (and the final path) after the last chunk.
func (u *Uploads) Chunk(id string, seq int, data []byte, last bool) (done bool, path string, err error) {
	u.mu.Lock()
	up := u.m[id]
	u.mu.Unlock()
	if up == nil {
		return false, "", errors.New("unknown upload")
	}
	up.timer.Reset(uploadIdleTimeout)
	fail := func(err error) (bool, string, error) {
		u.Abort(id)
		return false, "", err
	}
	if seq != up.seq {
		return fail(fmt.Errorf("chunk out of order: got %d, want %d", seq, up.seq))
	}
	up.seq++
	if up.written+int64(len(data)) > up.size {
		return fail(errors.New("upload exceeds declared size"))
	}
	if _, err := up.tmp.Write(data); err != nil {
		return fail(err)
	}
	up.written += int64(len(data))
	if !last {
		return false, "", nil
	}
	if up.written != up.size {
		return fail(fmt.Errorf("upload incomplete: %d of %d bytes", up.written, up.size))
	}
	if err := up.tmp.Sync(); err != nil {
		return fail(err)
	}
	if err := up.tmp.Close(); err != nil {
		return fail(err)
	}
	_ = os.Chmod(up.tmp.Name(), 0o644)
	if err := os.Rename(up.tmp.Name(), up.target); err != nil {
		return fail(err)
	}
	up.timer.Stop()
	u.mu.Lock()
	delete(u.m, id)
	u.mu.Unlock()
	return true, up.target, nil
}

// Abort discards a partial upload.
func (u *Uploads) Abort(id string) {
	u.mu.Lock()
	up := u.m[id]
	delete(u.m, id)
	u.mu.Unlock()
	if up == nil {
		return
	}
	up.timer.Stop()
	_ = up.tmp.Close()
	_ = os.Remove(up.tmp.Name())
}

// AbortAll discards every partial upload (on disconnect).
func (u *Uploads) AbortAll() {
	u.mu.Lock()
	ids := make([]string, 0, len(u.m))
	for id := range u.m {
		ids = append(ids, id)
	}
	u.mu.Unlock()
	for _, id := range ids {
		u.Abort(id)
	}
}
