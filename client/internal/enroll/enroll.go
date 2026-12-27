// Package enroll pairs this machine with a pclock server.
package enroll

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/jkramer5103/pclock/client/internal/config"
)

type startResp struct {
	RequestID string `json:"requestId"`
	Code      string `json:"code"`
	PollToken string `json:"pollToken"`
	Error     string `json:"error"`
}

type pollResp struct {
	Status    string `json:"status"`
	DeviceID  string `json:"deviceId"`
	DeviceKey string `json:"deviceKey"`
	Error     string `json:"error"`
}

// Run requests pairing, prints the code and waits for approval in the dashboard.
func Run(ctx context.Context, server string, out io.Writer) (*config.Config, error) {
	server = strings.TrimRight(strings.TrimSpace(server), "/")
	u, err := url.Parse(server)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return nil, fmt.Errorf("invalid server URL %q (expected https://host)", server)
	}
	if u.Scheme == "http" && !isLocal(u.Hostname()) {
		fmt.Fprintln(out, "warning: using plain http; the device key will travel unencrypted")
	}

	client := &http.Client{Timeout: 15 * time.Second}
	host, _ := os.Hostname()
	body, _ := json.Marshal(map[string]string{"hostname": host})
	resp, err := client.Post(server+"/api/enroll", "application/json", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	var start startResp
	err = json.NewDecoder(resp.Body).Decode(&start)
	resp.Body.Close()
	if err != nil {
		return nil, fmt.Errorf("unexpected response from server (HTTP %d)", resp.StatusCode)
	}
	if resp.StatusCode != http.StatusCreated {
		return nil, fmt.Errorf("server refused enrollment: %s", start.Error)
	}

	fmt.Fprintf(out, "\nPairing code:  %s\n\n", start.Code)
	fmt.Fprintf(out, "Approve this device at %s (Devices → Pending).\nWaiting for approval…\n", server)

	pollURL := fmt.Sprintf("%s/api/enroll/%s?pollToken=%s", server, url.PathEscape(start.RequestID), url.QueryEscape(start.PollToken))
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(2 * time.Second):
		}
		resp, err := client.Get(pollURL)
		if err != nil {
			continue // transient network error; keep waiting
		}
		var p pollResp
		err = json.NewDecoder(resp.Body).Decode(&p)
		resp.Body.Close()
		if err != nil {
			continue
		}
		switch p.Status {
		case "pending":
			continue
		case "approved":
			cfg := &config.Config{Server: server, DeviceID: p.DeviceID, DeviceKey: p.DeviceKey}
			// Keep local settings from a previous enrollment.
			if old, err := config.Load(); err == nil {
				cfg.LockCommand, cfg.Camera, cfg.Disable = old.LockCommand, old.Camera, old.Disable
			}
			if err := config.Save(cfg); err != nil {
				return nil, fmt.Errorf("approved, but saving config failed: %w", err)
			}
			return cfg, nil
		case "rejected":
			return nil, errors.New("enrollment was rejected in the dashboard")
		case "expired":
			return nil, errors.New("enrollment request expired; run enroll again")
		default:
			return nil, fmt.Errorf("enrollment failed: %s", p.Error)
		}
	}
}

func isLocal(host string) bool {
	return host == "localhost" || host == "127.0.0.1" || host == "::1" ||
		strings.HasPrefix(host, "192.168.") || strings.HasPrefix(host, "10.") || strings.HasSuffix(host, ".local")
}
