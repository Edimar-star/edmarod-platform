/**
 * Cloudflare Worker — Monitor externo y Status Page de edmarod.com
 * - Cron cada 5 min (288 escrituras/dia, dentro del limite gratuito de 1,000/dia en KV)
 * - Guarda estado actual + ventana movil de 24h (ultimos 288 checks) en 1 sola clave KV
 * - Envia alerta a Telegram solo ante transiciones de estado en servicios activos
 * - Expone JSON publico en /api/status y Status Page HTML en /
 */

const SERVICES = [
  { id: "excel-engine", name: "Excel Automation Engine", url: "https://excel.edmarod.com/health", publicUrl: "https://excel.edmarod.com", enabled: true },
  { id: "wegotyou", name: "WeGotYou", url: "https://wegotyou-api.edmarod.com/health", publicUrl: "https://wegotyou-api.edmarod.com/health", enabled: true },
  { id: "data-platform", name: "Data / ML Platform", url: "https://data.edmarod.com/health", publicUrl: "https://data.edmarod.com", enabled: false },
  { id: "support-platform", name: "Support Platform", url: "https://support.edmarod.com/health", publicUrl: "https://support.edmarod.com", enabled: false },
  { id: "platform", name: "Engineering Platform", url: "https://platform.edmarod.com/health", publicUrl: "https://platform.edmarod.com", enabled: false },
  { id: "docs-hub", name: "Engineering Docs Hub", url: "https://docs.edmarod.com/", publicUrl: "https://docs.edmarod.com", enabled: true },
];

const KV_KEY = "status_v1";
const TIMEOUT_MS = 8000;
const MAX_HISTORY = 288; // 24h con checks cada 5 min

async function checkService(service, prevService) {
  const checkedAt = new Date().toISOString();
  if (!service.enabled) {
    return {
      id: service.id,
      name: service.name,
      publicUrl: service.publicUrl,
      enabled: false,
      status: "planned",
      httpStatus: null,
      latencyMs: null,
      uptime24h: null,
      history: "",
      checkedAt,
    };
  }

  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  let status = "outage";
  let httpStatus = 0;

  try {
    const res = await fetch(service.url, {
      method: "GET",
      signal: controller.signal,
      headers: { "User-Agent": "edmarod-status-worker/1.1" },
    });
    httpStatus = res.status;
    status = res.status >= 200 && res.status < 300 ? "operational" : "degraded";
  } catch {
    status = "outage";
    httpStatus = 0;
  } finally {
    clearTimeout(timer);
  }

  const latencyMs = Date.now() - started;
  const prevHistory = typeof prevService?.history === "string" ? prevService.history : "";
  const tick = status === "operational" ? "1" : "0";
  const history = (prevHistory + tick).slice(-MAX_HISTORY);
  const upCount = [...history].filter((c) => c === "1").length;
  const uptime24h = Number(((upCount / history.length) * 100).toFixed(2));

  return {
    id: service.id,
    name: service.name,
    publicUrl: service.publicUrl,
    enabled: true,
    status,
    httpStatus,
    latencyMs,
    uptime24h,
    history,
    checkedAt,
  };
}

async function notifyTelegram(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: env.TELEGRAM_CHAT_ID,
      text,
    }),
  });
}

function computeOverall(services) {
  const active = services.filter((s) => s.enabled);
  if (active.length === 0) return "initializing";
  if (active.every((s) => s.status === "operational")) return "operational";
  if (active.every((s) => s.status === "outage")) return "major_outage";
  return "degraded";
}

function sanitizePublicPayload(raw) {
  return {
    overall: raw.overall,
    updatedAt: raw.updatedAt,
    services: (raw.services || []).map((s) => ({
      id: s.id,
      name: s.name,
      url: s.publicUrl,
      status: s.status,
      latencyMs: s.latencyMs,
      uptime24h: s.uptime24h,
      recentTicks: typeof s.history === "string" ? s.history.slice(-48) : "",
      checkedAt: s.checkedAt,
    })),
  };
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function statusMeta(status) {
  switch (status) {
    case "operational": return { label: "Operational", color: "#22c55e" };
    case "degraded": return { label: "Degraded", color: "#f59e0b" };
    case "outage":
    case "major_outage": return { label: "Outage", color: "#ef4444" };
    case "planned": return { label: "Planned", color: "#64748b" };
    default: return { label: "Initializing", color: "#38bdf8" };
  }
}

function renderStatusHtml(data) {
  const overall = statusMeta(data.overall);
  const bannerText =
    data.overall === "operational" ? "All active systems operational" :
    data.overall === "initializing" ? "Platform provisioning in progress" :
    data.overall === "major_outage" ? "Major service outage detected" :
    "Partial service degradation";

  const cards = data.services.map((s) => {
    const m = statusMeta(s.status);
    const bars = (s.recentTicks || "").padStart(30, ".").slice(-30).split("").map((t) => {
      const bg = t === "1" ? "#22c55e" : t === "0" ? "#ef4444" : "#1e293b";
      return `<span style="display:inline-block;width:6px;height:18px;border-radius:2px;background:${bg};margin-right:2px;"></span>`;
    }).join("");
    const metaRight = s.uptime24h !== null
      ? `${s.uptime24h}% · ${s.latencyMs ?? "-"} ms`
      : "Coming soon";
    return `
      <div class="card">
        <div class="row">
          <div>
            <div class="name">${escapeHtml(s.name)}</div>
            <div class="url">${escapeHtml(s.url)}</div>
          </div>
          <div class="pill" style="border-color:${m.color};color:${m.color};">● ${m.label}</div>
        </div>
        <div class="row foot">
          <div class="bars" aria-label="Recent checks">${bars}</div>
          <div class="meta">${escapeHtml(metaRight)}</div>
        </div>
      </div>`;
  }).join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta http-equiv="refresh" content="60" />
  <title>System Status — edmarod.com</title>
  <style>
    :root { color-scheme: dark; }
    body { margin:0; font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:#0b1120; color:#e2e8f0; }
    main { max-width:760px; margin:0 auto; padding:48px 20px; }
    header { display:flex; justify-content:space-between; align-items:center; margin-bottom:24px; }
    h1 { margin:0; font-size:1.35rem; letter-spacing:0.04em; }
    a { color:#38bdf8; text-decoration:none; font-size:0.9rem; }
    .banner { padding:16px 20px; border-radius:12px; background:#111827; border:1px solid ${overall.color}; margin-bottom:24px; display:flex; justify-content:space-between; align-items:center; }
    .card { background:#111827; border:1px solid #1e293b; border-radius:12px; padding:16px 18px; margin-bottom:12px; }
    .row { display:flex; justify-content:space-between; align-items:center; gap:12px; }
    .foot { margin-top:12px; }
    .name { font-weight:600; font-size:1rem; }
    .url, .meta, footer { color:#94a3b8; font-size:0.82rem; }
    .pill { font-size:0.8rem; font-weight:600; padding:4px 10px; border-radius:999px; border:1px solid; white-space:nowrap; }
    footer { margin-top:28px; display:flex; justify-content:space-between; flex-wrap:wrap; gap:8px; }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>EDMAROD · SYSTEM STATUS</h1>
      <a href="https://edmarod.com">← Portfolio</a>
    </header>
    <section class="banner">
      <strong style="color:${overall.color};">● ${escapeHtml(bannerText)}</strong>
      <span class="meta">Updated: ${escapeHtml(data.updatedAt || "pending first tick")}</span>
    </section>
    ${cards}
    <footer>
      <span>External monitor running on Cloudflare Edge (independent from VPS)</span>
      <a href="/api/status">JSON API</a>
    </footer>
  </main>
</body>
</html>`;
}

export default {
  async scheduled(_event, env) {
    const previousRaw = await env.STATUS_KV.get(KV_KEY);
    const previous = previousRaw ? JSON.parse(previousRaw) : { services: [] };
    const prevById = Object.fromEntries((previous.services || []).map((s) => [s.id, s]));

    const results = await Promise.all(SERVICES.map((svc) => checkService(svc, prevById[svc.id])));
    const payload = {
      overall: computeOverall(results),
      updatedAt: new Date().toISOString(),
      services: results,
    };

    await env.STATUS_KV.put(KV_KEY, JSON.stringify(payload));

    for (const current of results) {
      if (!current.enabled) continue;
      const prev = prevById[current.id];
      if (prev && prev.enabled && prev.status !== current.status) {
        const icon = current.status === "operational" ? "RECOVERED" : "ALERT";
        await notifyTelegram(
          env,
          `[${icon}] ${current.name}: ${prev.status} -> ${current.status} (HTTP ${current.httpStatus}, ${current.latencyMs} ms)`
        );
      }
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ status: "ok", service: "edmarod-status-monitor" });
    }
    if (url.pathname === "/api/status") {
      const stored = await env.STATUS_KV.get(KV_KEY);
      const data = stored
        ? sanitizePublicPayload(JSON.parse(stored))
        : sanitizePublicPayload({ overall: "initializing", updatedAt: null, services: SERVICES.map((s) => ({ ...s, status: s.enabled ? "unknown" : "planned", latencyMs: null, uptime24h: null, history: "", checkedAt: null })) });

      return new Response(JSON.stringify(data), {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "public, max-age=30",
        },
      });
    }
    if (url.pathname === "/") {
      const stored = await env.STATUS_KV.get(KV_KEY);
      const data = stored
        ? sanitizePublicPayload(JSON.parse(stored))
        : sanitizePublicPayload({ overall: "initializing", updatedAt: null, services: SERVICES.map((s) => ({ ...s, status: s.enabled ? "unknown" : "planned", latencyMs: null, uptime24h: null, history: "", checkedAt: null })) });

      return new Response(renderStatusHtml(data), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=30",
        },
      });
    }
    return new Response("Not Found", { status: 404 });
  },
};