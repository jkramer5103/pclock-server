import express, { type Router } from "express";
import { deviceRoutes } from "./routes-devices.ts";
import { adminRoutes } from "./routes-admin.ts";

/**
 * Routes behind requireAuth. Order matters: device routes (usable with API
 * tokens) are mounted before admin routes, whose router applies
 * requireSession to everything that reaches it.
 */
export function protectedRoutes(): Router {
  const r = express.Router();
  r.use(deviceRoutes());
  r.use(adminRoutes());
  return r;
}
