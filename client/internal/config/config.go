// Package config loads and stores the client's enrollment and settings.
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

type Camera struct {
	// Video device, e.g. /dev/video0. Empty = first available.
	Device string `json:"device,omitempty"`
	// Capture size for live view, e.g. 640x480.
	StreamSize string `json:"streamSize,omitempty"`
	// Capture size for snapshots, e.g. 1280x720.
	SnapshotSize string `json:"snapshotSize,omitempty"`
}

type Config struct {
	Server    string `json:"server"`
	DeviceID  string `json:"deviceId"`
	DeviceKey string `json:"deviceKey"`

	// Optional override, run through `sh -c`. Default: omarchy-lock-screen,
	// then hyprlock, then loginctl lock-session.
	LockCommand string `json:"lockCommand,omitempty"`
	Camera      Camera `json:"camera,omitempty"`
	// Disable individual capabilities, e.g. ["camera"].
	Disable []string `json:"disable,omitempty"`
}

var ErrNotEnrolled = errors.New("not enrolled: run `pclock enroll <server-url>` first")

// Path returns ~/.config/pclock/config.json (respecting XDG_CONFIG_HOME).
func Path() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "pclock", "config.json"), nil
}

func Load() (*Config, error) {
	p, err := Path()
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(p)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNotEnrolled
	}
	if err != nil {
		return nil, err
	}
	var c Config
	if err := json.Unmarshal(data, &c); err != nil {
		return nil, fmt.Errorf("parse %s: %w", p, err)
	}
	if c.Server == "" || c.DeviceKey == "" {
		return nil, ErrNotEnrolled
	}
	return &c, nil
}

// Save writes the config atomically with 0600 permissions.
func Save(c *Config) error {
	p, err := Path()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, append(data, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, p)
}

func Remove() error {
	p, err := Path()
	if err != nil {
		return err
	}
	err = os.Remove(p)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func (c *Config) Disabled(capability string) bool {
	for _, d := range c.Disable {
		if d == capability {
			return true
		}
	}
	return false
}
