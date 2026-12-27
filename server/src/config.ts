import path from "node:path";

function env(name: string, fallback?: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

const publicUrl = env("PUBLIC_URL");

export const config = {
  port: Number(env("PORT", "3000")),
  host: env("HOST", "0.0.0.0")!,
  dataDir: path.resolve(env("DATA_DIR", "./data")!),
  /** Public origin, e.g. https://pclock.jk6.top. Enables Secure cookies and origin checks. */
  publicUrl,
  secureCookies: publicUrl ? publicUrl.startsWith("https://") : env("SECURE_COOKIES") === "1",
  /** Only used to create the admin account on first start (or with ADMIN_PASSWORD_RESET=1). */
  adminPassword: env("ADMIN_PASSWORD"),
  adminPasswordReset: env("ADMIN_PASSWORD_RESET") === "1",
  /** Number of reverse-proxy hops to trust for X-Forwarded-For (Coolify/Traefik = 1). */
  trustProxy: Number(env("TRUST_PROXY", "1")),
  sessionDays: Number(env("SESSION_DAYS", "30")),
  metricsRetentionDays: Number(env("METRICS_RETENTION_DAYS", "7")),
  auditRetentionDays: Number(env("AUDIT_RETENTION_DAYS", "90")),
  /** Max upload size accepted by the dashboard file upload, in bytes. */
  maxUploadBytes: Number(env("MAX_UPLOAD_MB", "512")) * 1024 * 1024,
};
