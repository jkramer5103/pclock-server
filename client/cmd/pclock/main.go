// Command pclock is the pclock device client.
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"

	"github.com/jkramer5103/pclock/client/internal/agent"
	"github.com/jkramer5103/pclock/client/internal/config"
	"github.com/jkramer5103/pclock/client/internal/enroll"
)

// Set at build time with -ldflags "-X main.version=…".
var version = "dev"

// Exit code for a revoked key; the systemd unit doesn't restart on it.
const exitRevoked = 3

const usage = `pclock — remote control client for your own PCs

Usage:
  pclock enroll <server-url>   Pair this PC with a pclock server
  pclock run                   Connect and serve commands (used by the systemd unit)
  pclock status                Show enrollment and detected capabilities
  pclock unenroll              Forget the server and device key
  pclock version               Print the version

Config: ~/.config/pclock/config.json
`

func main() {
	log.SetFlags(0)
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	switch os.Args[1] {
	case "enroll":
		if len(os.Args) != 3 {
			fmt.Fprintln(os.Stderr, "usage: pclock enroll <server-url>")
			os.Exit(2)
		}
		cfg, err := enroll.Run(ctx, os.Args[2], os.Stdout)
		if err != nil {
			fatal(err)
		}
		p, _ := config.Path()
		fmt.Printf("\nEnrolled as device %s. Config saved to %s\n", cfg.DeviceID, p)
		fmt.Println("Start the client with:  systemctl --user enable --now pclock")

	case "run":
		cfg, err := config.Load()
		if err != nil {
			fatal(err)
		}
		a := agent.New(cfg, version)
		log.Printf("pclock %s starting; capabilities: %v", version, a.Capabilities())
		if err := a.Run(ctx); err != nil {
			log.Print(err)
			if errors.Is(err, agent.ErrRevoked) {
				os.Exit(exitRevoked)
			}
			os.Exit(1)
		}

	case "status":
		cfg, err := config.Load()
		if err != nil {
			fatal(err)
		}
		p, _ := config.Path()
		fmt.Printf("server:       %s\ndevice id:    %s\nconfig:       %s\ncapabilities: %v\n",
			cfg.Server, cfg.DeviceID, p, agent.New(cfg, version).Capabilities())

	case "unenroll":
		if err := config.Remove(); err != nil {
			fatal(err)
		}
		fmt.Println("Removed local enrollment. Also delete the device in the dashboard to revoke its key.")

	case "version", "--version", "-v":
		fmt.Println(version)

	case "help", "--help", "-h":
		fmt.Print(usage)

	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n\n%s", os.Args[1], usage)
		os.Exit(2)
	}
}

func fatal(err error) {
	fmt.Fprintln(os.Stderr, "error:", err)
	os.Exit(1)
}
