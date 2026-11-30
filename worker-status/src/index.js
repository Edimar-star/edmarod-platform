/**
 * Cloudflare Worker — Monitor externo y Status Page de edmarod.com
 * - Cron cada 5 min (288 escrituras/dia, dentro del limite gratuito de 1,000/dia en KV)
 * - Guarda estado actual + ventana movil de 24h (ultimos 288 checks) en 1 sola clave KV
 * - Envia alerta a Telegram solo ante transiciones de estado en servicios activos
 * - Expone JSON publico en /api/status y Status Page HTML en /
 */

const SERVICES = [
  { id: "excel-engine", name: "Excel Automation Engine", url: "https://excel.edmarod.com/health", publicUrl: "https://excel.edmarod.com", enabled: false },
  { id: "wegotyou", name: "WeGotYou", url: "https://wegotyou.edmarod.com/health", publicUrl: "https://wegotyou.edmarod.com", enabled: false },
  { id: "data-platform", name: "Data / ML Platform", url: "https://data.edmarod.com/health", publicUrl: "https://data.edmarod.com", enabled: false },
  { id: "support-platform", name: "Support Platform", url: "https://support.edmarod.com/health", publicUrl: "https://support.edmarod.com", enabled: false },
  { id: "platform", name: "Engineering Platform", url: "https://platform.edmarod.com/health", publicUrl: "https://platform.edmarod.com", enabled: false },
  { id: "docs-hub", name: "Engineering Docs Hub", url: "https://docs.edmarod.com/", publicUrl: "https://docs.edmarod.com", enabled: false },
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
    return new Response("Not Found", { status: 404 });
  },
};