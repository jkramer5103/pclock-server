package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"time"

	"github.com/jkramer5103/pclock/client/internal/desktop"
	"github.com/jkramer5103/pclock/client/internal/files"
	"github.com/jkramer5103/pclock/client/internal/proto"
)

var errDisabled = errors.New("capability disabled on this device")

func (s *session) can(capability string) bool {
	for _, c := range s.a.Capabilities() {
		if c == capability {
			return true
		}
	}
	return false
}

func (s *session) onText(data []byte) {
	var m proto.Incoming
	if err := json.Unmarshal(data, &m); err != nil {
		log.Printf("bad message: %v", err)
		return
	}
	switch m.Type {
	case "lock":
		go s.handleLock(m)
	case "snapshot":
		go s.handleSnapshot(m)
	case "stream-start":
		s.startStream(m.Stream, m.FPS)
	case "stream-stop":
		s.stopStream(m.Stream)
	case "fs-list":
		go s.handleList(m)
	case "fs-read":
		go s.handleRead(m)
	case "fs-write":
		// Handled inline so it is registered before its first chunk arrives.
		s.handleWriteBegin(m)
	case "fs-abort":
		s.a.uploads.Abort(m.ID)
	default:
		log.Printf("ignoring unknown message type %q", m.Type)
	}
}

func (s *session) onBinary(data []byte) {
	h, payload, err := proto.DecodeBinary(data)
	if err != nil {
		log.Printf("bad binary frame: %v", err)
		return
	}
	if h.Type != "fs-chunk" {
		return
	}
	done, path, err := s.a.uploads.Chunk(h.ID, h.Seq, payload, h.Last)
	switch {
	case err != nil:
		s.reply(proto.Fail(h.ID, err))
	case done:
		log.Printf("upload saved: %s", path)
		s.reply(proto.OK(h.ID, map[string]any{"path": path}))
	}
}

/* ------------------------------------------------------------------- lock */

func (s *session) handleLock(m proto.Incoming) {
	if !s.can("lock") {
		s.reply(proto.Fail(m.ID, errDisabled))
		return
	}
	if err := desktop.Lock(s.a.cfg.LockCommand); err != nil {
		log.Printf("lock failed: %v", err)
		s.reply(proto.Fail(m.ID, err))
		return
	}
	log.Printf("locked by server request")
	s.reply(proto.OK(m.ID, nil))
}

/* --------------------------------------------------------------- capture */

func (s *session) handleSnapshot(m proto.Incoming) {
	if m.Kind != "camera" && m.Kind != "screen" {
		s.reply(proto.Fail(m.ID, fmt.Errorf("unknown snapshot kind %q", m.Kind)))
		return
	}
	if !s.can(m.Kind) {
		s.reply(proto.Fail(m.ID, errDisabled))
		return
	}
	ctx, cancel := context.WithTimeout(s.ctx, 25*time.Second)
	defer cancel()
	var img []byte
	var err error
	if m.Kind == "screen" {
		img, err = desktop.Screenshot(ctx, 1, 85)
	} else if s.streamRunning("camera") {
		// The camera is busy with a live stream; v4l2 allows one reader.
		err = errors.New("camera is busy with a live view; stop it to take a full-resolution snapshot")
	} else {
		img, err = desktop.CameraSnapshot(ctx, s.a.cfg.Camera.Device, s.a.cfg.Camera.SnapshotSize)
	}
	if err != nil {
		s.reply(proto.Fail(m.ID, err))
		return
	}
	if err := s.sendBinary(map[string]any{"type": "snapshot", "id": m.ID, "kind": m.Kind, "mime": "image/jpeg"}, img); err != nil {
		log.Printf("send snapshot: %v", err)
	}
}

func (s *session) streamRunning(kind string) bool {
	s.smu.Lock()
	defer s.smu.Unlock()
	_, ok := s.streams[kind]
	return ok
}

func (s *session) startStream(kind string, fps int) {
	if kind != "camera" && kind != "screen" {
		return
	}
	if !s.can(kind) {
		return
	}
	s.smu.Lock()
	defer s.smu.Unlock()
	if st, ok := s.streams[kind]; ok {
		st.refreshed = time.Now()
		return
	}
	ctx, cancel := context.WithCancel(s.ctx)
	st := &stream{cancel: cancel, refreshed: time.Now()}
	s.streams[kind] = st
	log.Printf("%s stream started (%d fps)", kind, fps)

	go func() {
		emit := func(frame []byte) error {
			return s.sendBinary(map[string]any{"type": "frame", "stream": kind, "mime": "image/jpeg"}, frame)
		}
		var err error
		if kind == "screen" {
			err = desktop.StreamScreen(ctx, fps, emit)
		} else {
			cam := s.a.cfg.Camera
			err = desktop.StreamCamera(ctx, cam.Device, cam.StreamSize, fps, emit)
		}
		if err != nil && ctx.Err() == nil {
			log.Printf("%s stream failed: %v", kind, err)
		}
		s.smu.Lock()
		if s.streams[kind] == st {
			delete(s.streams, kind)
		}
		s.smu.Unlock()
		cancel()
		log.Printf("%s stream stopped", kind)
	}()
}

func (s *session) stopStream(kind string) {
	s.smu.Lock()
	st, ok := s.streams[kind]
	if ok {
		delete(s.streams, kind)
	}
	s.smu.Unlock()
	if ok {
		st.cancel()
	}
}

// streamWatchdog stops streams the server stopped refreshing (e.g. lost stream-stop).
func (s *session) streamWatchdog() {
	t := time.NewTicker(5 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-t.C:
			var stale []string
			s.smu.Lock()
			for kind, st := range s.streams {
				if time.Since(st.refreshed) > streamTTL {
					stale = append(stale, kind)
				}
			}
			s.smu.Unlock()
			for _, kind := range stale {
				log.Printf("%s stream not refreshed by server; stopping", kind)
				s.stopStream(kind)
			}
		}
	}
}

/* ----------------------------------------------------------------- files */

func (s *session) handleList(m proto.Incoming) {
	if !s.can("files") {
		s.reply(proto.Fail(m.ID, errDisabled))
		return
	}
	listing, err := files.List(m.Path)
	if err != nil {
		s.reply(proto.Fail(m.ID, err))
		return
	}
	s.reply(proto.OK(m.ID, listing))
}

func (s *session) handleRead(m proto.Incoming) {
	if !s.can("files") {
		s.reply(proto.Fail(m.ID, errDisabled))
		return
	}
	sentAny := false
	err := files.Read(m.Path, func(seq int, data []byte, last bool) error {
		sentAny = true
		return s.sendBinary(proto.BinaryHeader{Type: "fs-chunk", ID: m.ID, Seq: seq, Last: last}, data)
	})
	if err != nil && !sentAny {
		s.reply(proto.Fail(m.ID, err))
	} else if err != nil {
		// Mid-transfer failure: report it so the server can abort the download.
		s.reply(proto.Fail(m.ID, fmt.Errorf("read failed mid-transfer: %w", err)))
	}
}

func (s *session) handleWriteBegin(m proto.Incoming) {
	if !s.can("files") {
		s.reply(proto.Fail(m.ID, errDisabled))
		return
	}
	if err := s.a.uploads.Begin(m.ID, m.Path, m.Size); err != nil {
		s.reply(proto.Fail(m.ID, err))
	}
}
