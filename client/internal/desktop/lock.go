package desktop

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// Lock locks the session. With a custom command it runs that via `sh -c`;
// otherwise it tries omarchy-lock-screen, hyprlock, then loginctl.
func Lock(custom string) error {
	if custom != "" {
		return startDetached("sh", "-c", custom)
	}
	if IsLocked() {
		return nil
	}
	switch {
	case Has("omarchy-lock-screen"):
		return startDetached("omarchy-lock-screen")
	case Has("hyprlock"):
		return startDetached("hyprlock")
	case Has("loginctl"):
		out, err := Command("loginctl", "lock-session").CombinedOutput()
		if err != nil {
			return fmt.Errorf("loginctl lock-session: %v: %s", err, strings.TrimSpace(string(out)))
		}
		return nil
	}
	return errors.New("no lock method found (install hyprlock or set lockCommand)")
}

// startDetached launches a long-lived process (the locker stays running until
// unlocked) in its own session so it outlives this client if it restarts.
func startDetached(name string, args ...string) error {
	cmd := Command(name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	// A locker that exits within a moment failed (e.g. no Wayland display).
	select {
	case err := <-done:
		if err != nil {
			return fmt.Errorf("%s exited: %w", name, err)
		}
		return nil
	case <-time.After(700 * time.Millisecond):
		return nil
	}
}

// IsLocked reports whether a screen locker process is running.
func IsLocked() bool {
	procs, _ := filepath.Glob("/proc/[0-9]*/comm")
	uid := os.Getuid()
	for _, p := range procs {
		comm, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		name := strings.TrimSpace(string(comm))
		if name != "hyprlock" && name != "swaylock" && name != "gtklock" {
			continue
		}
		if st, err := os.Stat(filepath.Dir(p)); err == nil {
			if sys, ok := st.Sys().(*syscall.Stat_t); ok && int(sys.Uid) == uid {
				return true
			}
		}
	}
	return false
}

// ActiveWindow returns "class — title" of the focused Hyprland window.
func ActiveWindow() string {
	if !Has("hyprctl") {
		return ""
	}
	out, err := Command("hyprctl", "activewindow", "-j").Output()
	if err != nil {
		return ""
	}
	var w struct {
		Class string `json:"class"`
		Title string `json:"title"`
	}
	if json.Unmarshal(out, &w) != nil || (w.Class == "" && w.Title == "") {
		return ""
	}
	if w.Title == "" || w.Title == w.Class {
		return w.Class
	}
	return w.Class + " — " + w.Title
}
