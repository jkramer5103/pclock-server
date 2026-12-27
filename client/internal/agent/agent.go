// Package agent maintains the connection to the pclock server and executes its commands.
package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/jkramer5103/pclock/client/internal/config"
	"github.com/jkramer5103/pclock/client/internal/desktop"
	"github.com/jkramer5103/pclock/client/internal/files"
	"github.com/jkramer5103/pclock/client/internal/proto"
	"github.com/jkramer5103/pclock/client/internal/telemetry"
)

// ErrRevoked means the server no longer accepts this device's key.
var ErrRevoked = errors.New("device key rejected by server (device removed or revoked); re-enroll with `pclock enroll`")

const (
	telemetryInterval = 5 * time.Second
	readTimeout       = 90 * time.Second
	writeTimeout      = 20 * time.Second
	streamTTL         = 30 * time.Second
)

type Agent struct {
	cfg     *config.Config
	version string
	uploads *files.Uploads
}

func New(cfg *config.Config, version string) *Agent {
	return &Agent{cfg: cfg, version: version, uploads: files.NewUploads()}
}

// Capabilities lists what this machine can do, minus anything disabled in config.
func (a *Agent) Capabilities() []string {
	var caps []string
	add := func(name string, ok bool) {
		if ok && !a.cfg.Disabled(name) {
			caps = append(caps, name)
		}
	}
	add("lock", true)
	add("screen", desktop.Has("grim"))
	add("camera", desktop.HasCamera(a.cfg.Camera.Device))
	add("files", true)
	add("telemetry", true)
	return caps
}

// Run connects and reconnects until ctx is cancelled or the key is revoked.
func (a *Agent) Run(ctx context.Context) error {
	backoff := time.Second
	for {
		connectedAt := time.Now()
		err := a.session(ctx)
		if ctx.Err() != nil {
			return nil
		}
		if errors.Is(err, ErrRevoked) {
			return err
		}
		// A connection that lasted a while resets the backoff.
		if time.Since(connectedAt) > time.Minute {
			backoff = time.Second
		}
		wait := backoff + time.Duration(rand.Int64N(int64(backoff/2)+1))
		log.Printf("disconnected: %v; reconnecting in %s", err, wait.Round(100*time.Millisecond))
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(wait):
		}
		backoff = min(backoff*2, 30*time.Second)
	}
}

func wsURL(server string) (string, error) {
	u, err := url.Parse(strings.TrimRight(server, "/"))
	if err != nil {
		return "", err
	}
	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	default:
		return "", fmt.Errorf("server URL must start with http:// or https://")
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/ws/device"
	return u.String(), nil
}

/* ---------------------------------------------------------------- session */

type session struct {
	a       *Agent
	ws      *websocket.Conn
	ctx     context.Context
	wmu     sync.Mutex
	smu     sync.Mutex
	streams map[string]*stream
}

type stream struct {
	cancel    context.CancelFunc
	refreshed time.Time
}

func (a *Agent) session(parent context.Context) error {
	target, err := wsURL(a.cfg.Server)
	if err != nil {
		return err
	}
	header := http.Header{}
	header.Set("Authorization", "Bearer "+a.cfg.DeviceKey)
	header.Set("User-Agent", "pclock-client/"+a.version)
	dialer := websocket.Dialer{HandshakeTimeout: 15 * time.Second, Proxy: http.ProxyFromEnvironment}
	ws, resp, err := dialer.DialContext(parent, target, header)
	if err != nil {
		if resp != nil && resp.StatusCode == http.StatusUnauthorized {
			return ErrRevoked
		}
		return err
	}
	defer ws.Close()
	ws.SetReadLimit(64 * 1024 * 1024)

	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	s := &session{a: a, ws: ws, ctx: ctx, streams: map[string]*stream{}}
	defer a.uploads.AbortAll()

	// Unblock the read loop when the agent is shut down.
	go func() {
		<-ctx.Done()
		_ = ws.WriteControl(websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseGoingAway, "client shutting down"),
			time.Now().Add(time.Second))
		_ = ws.Close()
	}()

	extend := func() { _ = ws.SetReadDeadline(time.Now().Add(readTimeout)) }
	extend()
	ws.SetPingHandler(func(data string) error {
		extend()
		return ws.WriteControl(websocket.PongMessage, []byte(data), time.Now().Add(writeTimeout))
	})

	host, _ := os.Hostname()
	if err := s.sendJSON(map[string]any{
		"type":         "hello",
		"hostname":     host,
		"os":           desktop.OSName(),
		"version":      a.version,
		"capabilities": a.Capabilities(),
	}); err != nil {
		return err
	}
	log.Printf("connected to %s", a.cfg.Server)

	go s.telemetryLoop()
	go s.streamWatchdog()

	for {
		kind, data, err := ws.ReadMessage()
		if err != nil {
			var ce *websocket.CloseError
			if errors.As(err, &ce) && ce.Code == 4001 {
				return ErrRevoked
			}
			return err
		}
		extend()
		if kind == websocket.BinaryMessage {
			s.onBinary(data)
		} else {
			s.onText(data)
		}
	}
}

func (s *session) sendJSON(v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return s.write(websocket.TextMessage, data)
}

func (s *session) sendBinary(header any, payload []byte) error {
	data, err := proto.EncodeBinary(header, payload)
	if err != nil {
		return err
	}
	return s.write(websocket.BinaryMessage, data)
}

func (s *session) write(kind int, data []byte) error {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	if s.ctx.Err() != nil {
		return s.ctx.Err()
	}
	_ = s.ws.SetWriteDeadline(time.Now().Add(writeTimeout))
	return s.ws.WriteMessage(kind, data)
}

func (s *session) reply(r proto.Result) {
	if err := s.sendJSON(r); err != nil {
		log.Printf("send result: %v", err)
	}
}

func (s *session) telemetryLoop() {
	var c telemetry.Collector
	c.Collect() // prime the CPU counters
	t := time.NewTimer(time.Second)
	defer t.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-t.C:
			if err := s.sendJSON(c.Collect()); err != nil {
				return
			}
			t.Reset(telemetryInterval)
		}
	}
}
