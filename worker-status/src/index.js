/**
 * Cloudflare Worker — Monitor externo de edmarod.com
 * - Ejecuta healthchecks cada 5 min sobre los 5 proyectos
 * - Guarda estado actual e historial resumido en KV
 * - Envía alerta a Telegram solo cuando cambia el estado de un servicio
 * - Expone JSON público (CORS) para status.edmarod.com y edmarod.com
 */

const SERVICES = [
  { id: "excel-engine", name: "Excel Automation Engine", url: "https://excel.edmarod.com/health" },
  { id: "wegotyou", name: "WeGotYou", url: "https://wegotyou.edmarod.com/health" },
  { id: "data-platform", name: "Data / ML Platform", url: "https://data.edmarod.com/health" },
  { id: "support-platform", name: "Support Platform", url: "https://support.edmarod.com/health" },
  { id: "platform", name: "Engineering Platform", url: "https://platform.edmarod.com/health" },
];

const TIMEOUT_MS = 8000;

async function checkService(service) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const res = await fetch(service.url, {
      method: "GET",
      signal: controller.signal,
      headers: { "User-Agent": "edmarod-status-worker/1.0" },
    });
    const latencyMs = Date.now() - started;
    const ok = res.status >= 200 && res.status < 300;
    return {
      id: service.id,
      name: service.name,
      status: ok ? "operational" : "degraded",
      httpStatus: res.status,
      latencyMs,
      checkedAt: new Date().toISOString(),
    };
  } catch {
    return {
      id: service.id,
      name: service.name,
      status: "outage",
      httpStatus: 0,
      latencyMs: Date.now() - started,
      checkedAt: new Date().toISOString(),
    };
  } finally {
    clearTimeout(timer);
  }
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

export default {
  async scheduled(_event, env) {
    const previousRaw = await env.STATUS_KV.get("latest");
    const previous = previousRaw ? JSON.parse(previousRaw) : { services: [] };
    const prevById = Object.fromEntries((previous.services || []).map((s) => [s.id, s]));

    const results = await Promise.all(SERVICES.map(checkService));
    const allOperational = results.every((r) => r.status === "operational");

    const payload = {
      overall: allOperational ? "operational" : "degraded",
      updatedAt: new Date().toISOString(),
      services: results,
    };

    await env.STATUS_KV.put("latest", JSON.stringify(payload));

    for (const current of results) {
      const prev = prevById[current.id];
      if (prev && prev.status !== current.status) {
        const icon = current.status === "operational" ? "RECOVERED" : "ALERT";
        await notifyTelegram(
          env,
          `[${icon}] ${current.name} cambio de ${prev.status} a ${current.status} (${current.latencyMs} ms)`
        );
      }
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/status" || url.pathname === "/") {
      const data = (await env.STATUS_KV.get("latest")) || JSON.stringify({ overall: "unknown", services: [] });
      return new Response(data, {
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
