// Package desktop wraps Hyprland/Wayland tools: locking, screen and camera capture.
package desktop

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
)

// Env returns the environment for desktop subprocesses. A systemd --user
// service may start before (or without) the compositor's variables being
// imported, so missing ones are discovered from $XDG_RUNTIME_DIR.
func Env() []string {
	env := os.Environ()
	runtime := os.Getenv("XDG_RUNTIME_DIR")
	if runtime == "" {
		runtime = fmt.Sprintf("/run/user/%d", os.Getuid())
		env = append(env, "XDG_RUNTIME_DIR="+runtime)
	}
	if os.Getenv("WAYLAND_DISPLAY") == "" {
		if sockets, _ := filepath.Glob(filepath.Join(runtime, "wayland-[0-9]*")); len(sockets) > 0 {
			for _, s := range sockets {
				if !strings.HasSuffix(s, ".lock") {
					env = append(env, "WAYLAND_DISPLAY="+filepath.Base(s))
					break
				}
			}
		}
	}
	if os.Getenv("HYPRLAND_INSTANCE_SIGNATURE") == "" {
		if sig := newestHyprInstance(runtime); sig != "" {
			env = append(env, "HYPRLAND_INSTANCE_SIGNATURE="+sig)
		}
	}
	return env
}

func newestHyprInstance(runtime string) string {
	dirs, _ := filepath.Glob(filepath.Join(runtime, "hypr", "*"))
	type cand struct {
		name string
		mod  int64
	}
	var cands []cand
	for _, d := range dirs {
		st, err := os.Stat(filepath.Join(d, ".socket.sock"))
		if err != nil {
			continue
		}
		cands = append(cands, cand{filepath.Base(d), st.ModTime().UnixNano()})
	}
	if len(cands) == 0 {
		return ""
	}
	sort.Slice(cands, func(i, j int) bool { return cands[i].mod > cands[j].mod })
	return cands[0].name
}

// Command builds an exec.Cmd that runs with the desktop environment.
func Command(name string, args ...string) *exec.Cmd {
	cmd := exec.Command(name, args...)
	cmd.Env = Env()
	return cmd
}

func Has(bin string) bool {
	_, err := exec.LookPath(bin)
	return err == nil
}

// OSName returns e.g. "Arch Linux · Hyprland".
func OSName() string {
	name := "Linux"
	if data, err := os.ReadFile("/etc/os-release"); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			if v, ok := strings.CutPrefix(line, "PRETTY_NAME="); ok {
				name = strings.Trim(v, `"`)
			}
		}
	}
	if _, err := os.Stat("/usr/share/omarchy"); err == nil || Has("omarchy-version") {
		name += " · Omarchy"
	}
	if Has("hyprctl") {
		name += " · Hyprland"
	}
	return name
}
