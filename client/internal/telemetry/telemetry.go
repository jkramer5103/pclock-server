// Package telemetry collects system metrics from /proc and /sys.
package telemetry

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"github.com/jkramer5103/pclock/client/internal/desktop"
)

type Pair struct {
	Used  uint64 `json:"used"`
	Total uint64 `json:"total"`
}

type Battery struct {
	Percent  float64 `json:"percent"`
	Charging bool    `json:"charging"`
}

type Snapshot struct {
	Type         string             `json:"type"`
	CPU          *float64           `json:"cpu"`
	Load         []float64          `json:"load"`
	Mem          *Pair              `json:"mem"`
	Disk         *Pair              `json:"disk"`
	Temps        map[string]float64 `json:"temps"`
	Battery      *Battery           `json:"battery"`
	IdleMs       *int64             `json:"idleMs"`
	Locked       bool               `json:"locked"`
	ActiveWindow string             `json:"activeWindow,omitempty"`
	Uptime       *float64           `json:"uptime"`
}

// Collector keeps the previous CPU sample to compute utilisation deltas.
type Collector struct {
	prevIdle, prevTotal uint64
}

func (c *Collector) Collect() Snapshot {
	s := Snapshot{Type: "telemetry"}
	s.CPU = c.cpu()
	s.Load = loadavg()
	s.Mem = mem()
	s.Disk = disk("/")
	s.Temps = temps()
	s.Battery = battery()
	s.Locked = desktop.IsLocked()
	s.ActiveWindow = desktop.ActiveWindow()
	s.Uptime = uptime()
	return s
}

func (c *Collector) cpu() *float64 {
	data, err := os.ReadFile("/proc/stat")
	if err != nil {
		return nil
	}
	line, _, _ := strings.Cut(string(data), "\n")
	fields := strings.Fields(line)
	if len(fields) < 5 || fields[0] != "cpu" {
		return nil
	}
	var total, idle uint64
	for i, f := range fields[1:] {
		v, _ := strconv.ParseUint(f, 10, 64)
		// Fields 9 and 10 (guest, guest_nice) are already counted in user/nice.
		if i >= 8 {
			break
		}
		total += v
		if i == 3 || i == 4 { // idle + iowait
			idle += v
		}
	}
	dTotal, dIdle := total-c.prevTotal, idle-c.prevIdle
	first := c.prevTotal == 0
	c.prevTotal, c.prevIdle = total, idle
	if first || dTotal == 0 {
		return nil
	}
	pct := round1(100 * float64(dTotal-dIdle) / float64(dTotal))
	return &pct
}

func loadavg() []float64 {
	data, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return nil
	}
	f := strings.Fields(string(data))
	var out []float64
	for i := 0; i < 3 && i < len(f); i++ {
		v, _ := strconv.ParseFloat(f[i], 64)
		out = append(out, v)
	}
	return out
}

func mem() *Pair {
	data, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return nil
	}
	vals := map[string]uint64{}
	for _, line := range strings.Split(string(data), "\n") {
		k, rest, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		f := strings.Fields(rest)
		if len(f) == 0 {
			continue
		}
		v, _ := strconv.ParseUint(f[0], 10, 64)
		vals[k] = v * 1024
	}
	total, avail := vals["MemTotal"], vals["MemAvailable"]
	if total == 0 {
		return nil
	}
	return &Pair{Used: total - avail, Total: total}
}

func disk(path string) *Pair {
	var st syscall.Statfs_t
	if syscall.Statfs(path, &st) != nil {
		return nil
	}
	total := st.Blocks * uint64(st.Bsize)
	free := st.Bavail * uint64(st.Bsize)
	return &Pair{Used: total - free, Total: total}
}

// temps reads CPU (and GPU, if present) temperatures from hwmon.
func temps() map[string]float64 {
	out := map[string]float64{}
	hwmons, _ := filepath.Glob("/sys/class/hwmon/hwmon*")
	for _, h := range hwmons {
		name := readTrim(filepath.Join(h, "name"))
		var key string
		switch name {
		case "coretemp", "k10temp", "zenpower", "cpu_thermal":
			key = "cpu"
		case "amdgpu", "nouveau":
			key = "gpu"
		case "nvme":
			key = "nvme"
		default:
			continue
		}
		if _, exists := out[key]; exists {
			continue
		}
		// temp1 is the package/Tctl sensor on coretemp and k10temp.
		if v, err := strconv.ParseFloat(readTrim(filepath.Join(h, "temp1_input")), 64); err == nil {
			out[key] = round1(v / 1000)
		}
	}
	if _, ok := out["cpu"]; !ok {
		zones, _ := filepath.Glob("/sys/class/thermal/thermal_zone*")
		for _, z := range zones {
			t := readTrim(filepath.Join(z, "type"))
			if t != "x86_pkg_temp" && t != "acpitz" && t != "cpu-thermal" {
				continue
			}
			if v, err := strconv.ParseFloat(readTrim(filepath.Join(z, "temp")), 64); err == nil && v > 0 {
				out["cpu"] = round1(v / 1000)
				break
			}
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func battery() *Battery {
	supplies, _ := filepath.Glob("/sys/class/power_supply/*")
	for _, p := range supplies {
		if readTrim(filepath.Join(p, "type")) != "Battery" {
			continue
		}
		// Skip peripheral batteries (mice, headsets).
		if readTrim(filepath.Join(p, "scope")) == "Device" {
			continue
		}
		pct, err := strconv.ParseFloat(readTrim(filepath.Join(p, "capacity")), 64)
		if err != nil {
			continue
		}
		status := readTrim(filepath.Join(p, "status"))
		return &Battery{Percent: pct, Charging: status == "Charging" || status == "Full"}
	}
	return nil
}

func uptime() *float64 {
	data, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return nil
	}
	f := strings.Fields(string(data))
	if len(f) == 0 {
		return nil
	}
	v, err := strconv.ParseFloat(f[0], 64)
	if err != nil {
		return nil
	}
	return &v
}

func readTrim(p string) string {
	data, _ := os.ReadFile(p)
	return strings.TrimSpace(string(data))
}

func round1(v float64) float64 {
	return float64(int64(v*10+0.5)) / 10
}
