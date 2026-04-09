const express = require("express");
const { WebSocketServer } = require("ws");
const http = require("http");

const TOKEN = process.env.PCLOCK_TOKEN;
if (!TOKEN) {
  console.error("PCLOCK_TOKEN environment variable is required");
  process.exit(1);
}

const PORT = process.env.PORT || 3000;

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const clients = new Set();

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.searchParams.get("token") !== TOKEN) {
    ws.close(4001, "Unauthorized");
    return;
  }

  clients.add(ws);
  console.log(`Client connected (${clients.size} total)`);

  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("close", () => {
    clients.delete(ws);
    console.log(`Client disconnected (${clients.size} total)`);
  });

  ws.on("error", (err) => {
    console.error("WebSocket error:", err.message);
    clients.delete(ws);
  });
});

// Ping clients every 30s to detect dead connections
const pingInterval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) {
      clients.delete(ws);
      return ws.terminate();
    }
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

wss.on("close", () => clearInterval(pingInterval));

// HTTP endpoint to trigger lock
app.post("/lock", (req, res) => {
  const auth = req.headers.authorization;
  if (auth !== `Bearer ${TOKEN}`) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  if (clients.size === 0) {
    return res.status(503).json({ error: "No clients connected" });
  }

  let sent = 0;
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ action: "lock" }));
      sent++;
    }
  }

  console.log(`Lock command sent to ${sent} client(s)`);
  res.json({ ok: true, clients: sent });
});

// Health check
app.get("/status", (req, res) => {
  res.json({ clients: clients.size });
});

server.listen(PORT, () => {
  console.log(`pclock server listening on port ${PORT}`);
});
