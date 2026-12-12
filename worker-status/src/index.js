/**
 * Cloudflare Worker — Monitor externo y Status Page de edmarod.com
 * - Cron cada 5 min (288 escrituras/dia, dentro del limite gratuito de 1,000/dia en KV)
 * - Guarda estado actual + ventana movil de 24h (ultimos 288 checks) en 1 sola clave KV
 * - Envia alerta a Telegram solo ante transiciones de estado en servicios activos
 * - Expone JSON publico en /api/status y Status Page HTML en /
 */

const SERVICES = [
  { id: "excel-engine", name: "Excel Automation Engine", url: "https://excel.edmarod.com/health", publicUrl: "https://excel.edmarod.com", enabled: true },
  { id: "wegotyou", name: "WeGotYou", url: "https://wegotyou-api.edmarod.com/health", publicUrl: "https://wegotyou.edmarod.com", enabled: true },
  { id: "data-platform", name: "Data / ML Platform", url: "https://data.edmarod.com/health", publicUrl: "https://data.edmarod.com", enabled: true },
  { id: "support-platform", name: "Support Platform", url: "https://support.edmarod.com/health", publicUrl: "https://support.edmarod.com", enabled: true },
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
    case "operational": return { label: "Operational", color: "#059669", bg: "#ecfdf5", border: "#a7f3d0" };
    case "degraded": return { label: "Degraded", color: "#c2410c", bg: "#fff7ed", border: "#fed7aa" };
    case "outage":
    case "major_outage": return { label: "Outage", color: "#dc2626", bg: "#fef2f2", border: "#fecaca" };
    case "planned": return { label: "Planned", color: "#6b7280", bg: "#f5f3ee", border: "#e5e1d8" };
    default: return { label: "Initializing", color: "#1e3a5f", bg: "#f0f4f8", border: "#d9e2ec" };
  }
}

function renderStatusHtml(data) {
  const overall = statusMeta(data.overall);
  const bannerText =
    data.overall === "operational" ? "All Systems Operational" :
    data.overall === "initializing" ? "Platform Provisioning in Progress" :
    data.overall === "major_outage" ? "Major Service Outage Detected" :
    "Partial Service Degradation";

  const activeServices = (data.services || []).filter((s) => s.status !== "planned");
  const okCount = activeServices.filter((s) => s.status === "operational").length;
  const totalActive = activeServices.length;
  const pctActive = totalActive > 0 ? Math.round((okCount / totalActive) * 100) : 0;

  const latencies = activeServices.map((s) => s.latencyMs).filter((v) => typeof v === "number").sort((a, b) => a - b);
  const medianLatency = latencies.length > 0 ? latencies[Math.floor(latencies.length / 2)] : null;

  const uptimes = activeServices.map((s) => s.uptime24h).filter((v) => typeof v === "number");
  const avgUptime = uptimes.length > 0
    ? (uptimes.reduce((acc, v) => acc + v, 0) / uptimes.length).toFixed(2)
    : "—";

  const updatedLabel = data.updatedAt
    ? data.updatedAt.replace("T", " · ").replace(/\.\d+Z$/, " UTC")
    : "Pending first cron tick";

  const rows = (data.services || []).map((s) => {
    const m = statusMeta(s.status);
    const ticks = (s.recentTicks || "").padStart(32, ".").slice(-32).split("");
    const bars = ticks.map((t) => {
      const cls = t === "1" ? "bar-ok" : t === "0" ? "bar-err" : "bar-empty";
      return `<span class="tick-bar ${cls}"></span>`;
    }).join("");

    const host = (s.url || "").replace(/^https?:\/\//, "");
    const latencyText = typeof s.latencyMs === "number" ? `${s.latencyMs}ms` : "—";
    const uptimeText = typeof s.uptime24h === "number" ? `${s.uptime24h}% uptime` : "Planned";
    const checkedText = s.checkedAt ? s.checkedAt.replace("T", " ").replace(/\.\d+Z$/, " UTC") : "—";

    return `
      <details class="svc-row">
        <summary class="svc-summary">
          <div class="svc-left">
            <span class="svc-dot" style="background:${m.color};"></span>
            <div>
              <div class="svc-name">${escapeHtml(s.name)}</div>
              <div class="svc-host">${escapeHtml(host)}</div>
            </div>
          </div>
          <div class="svc-bars-wrap">
            <div class="svc-bars" aria-label="24-hour check history">${bars}</div>
            <div class="svc-bars-meta">
              <span>24h ago</span>
              <span>${escapeHtml(uptimeText)}</span>
              <span>Now</span>
            </div>
          </div>
          <div class="svc-right">
            <span class="latency-pill">${escapeHtml(latencyText)}</span>
            <span class="svc-chevron" aria-hidden="true">⌄</span>
          </div>
        </summary>
        <div class="svc-detail">
          <div class="svc-detail-grid">
            <div><span class="detail-k">STATUS</span><span class="status-chip" style="color:${m.color};background:${m.bg};border-color:${m.border};">● ${escapeHtml(m.label)}</span></div>
            <div><span class="detail-k">PUBLIC ENDPOINT</span><a class="detail-link" href="${escapeHtml(s.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(s.url)} ↗</a></div>
            <div><span class="detail-k">LAST CHECK</span><span class="detail-v">${escapeHtml(checkedText)}</span></div>
          </div>
        </div>
      </details>`;
  }).join("");

  const timelineItems = activeServices.map((s) => {
    const m = statusMeta(s.status);
    const ts = s.checkedAt ? s.checkedAt.slice(11, 16) + " UTC" : "Pending";
    const msg = s.status === "operational"
      ? `Edge health probe succeeded (${s.latencyMs ?? "-"}ms · ${s.uptime24h ?? 100}% 24h uptime).`
      : `Service reported ${s.status} on latest edge probe (${s.latencyMs ?? "-"}ms).`;
    return `
      <li class="tl-item">
        <span class="tl-dot" style="border-color:${m.color};background:${m.bg};"></span>
        <div class="tl-body">
          <div class="tl-head">
            <strong>${escapeHtml(s.name)}</strong>
            <span class="tl-time">${escapeHtml(ts)}</span>
          </div>
          <p>${escapeHtml(msg)}</p>
        </div>
      </li>`;
  }).join("");

  const apiPreview = JSON.stringify({
    overall: data.overall,
    updatedAt: data.updatedAt,
    services: (data.services || []).map((s) => ({
      id: s.id,
      name: s.name,
      status: s.status,
      latencyMs: s.latencyMs,
      uptime24h: s.uptime24h,
    })),
  }, null, 2);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta http-equiv="refresh" content="60" />
  <title>System Status — edmarod.com</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@500;600;700&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet" />
  <style>
    :root {
      --bg: #f8f7f4;
      --surface: #ffffff;
      --surface-soft: #f3f1eb;
      --border: #e5e1d8;
      --border-strong: #d3cdc0;
      --ink: #111827;
      --ink-body: #374151;
      --ink-muted: #6b7280;
      --navy: #1e3a5f;
      --terracotta: #c2410c;
      --emerald: #059669;
      --font-sans: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif;
      --font-mono: 'JetBrains Mono', ui-monospace, monospace;
    }
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: var(--font-sans);
      line-height: 1.55;
      -webkit-font-smoothing: antialiased;
    }
    a { color: var(--navy); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .container { max-width: 1120px; margin: 0 auto; padding: 0 24px; }

    /* Sticky Ecosystem Navbar */
    .topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      background: rgba(248, 247, 244, 0.9);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
    }
    .topbar-inner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      min-height: 64px;
      gap: 16px;
      flex-wrap: wrap;
      padding: 8px 0;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      font-weight: 800;
      font-size: 15px;
      color: var(--ink);
      text-decoration: none;
    }
    .brand:hover { text-decoration: none; }
    .brand-badge {
      width: 32px;
      height: 32px;
      border-radius: 8px;
      background: var(--navy);
      color: #ffffff;
      font-family: var(--font-mono);
      font-weight: 700;
      font-size: 12.5px;
      display: grid;
      place-items: center;
    }
    .brand-slash { color: var(--ink-muted); font-weight: 500; margin: 0 2px; }
    .nav-links {
      display: flex;
      align-items: center;
      gap: 20px;
      font-size: 13.5px;
      font-weight: 600;
      flex-wrap: wrap;
    }
    .nav-links a { color: var(--ink-body); }
    .nav-links a:hover { color: var(--navy); text-decoration: none; }
    .api-pill {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 6px 12px;
      border-radius: 999px;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      font-family: var(--font-mono);
      font-size: 11.5px;
      font-weight: 600;
      color: var(--ink);
      text-decoration: none;
    }
    .api-pill:hover { border-color: var(--navy); text-decoration: none; }
    .api-pill i { width: 7px; height: 7px; border-radius: 50%; background: var(--emerald); display: inline-block; }

    main { padding: 30px 0 48px; display: flex; flex-direction: column; gap: 22px; }

    /* Hero Status Banner */
    .hero-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 24px 26px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 24px;
      flex-wrap: wrap;
      box-shadow: 0 1px 2px rgba(17, 24, 39, 0.04);
    }
    .hero-left { display: flex; align-items: center; gap: 18px; }
    .hero-beacon {
      width: 48px;
      height: 48px;
      border-radius: 50%;
      background: ${overall.bg};
      border: 1px solid ${overall.border};
      display: grid;
      place-items: center;
      flex-shrink: 0;
    }
    .hero-beacon span {
      width: 14px;
      height: 14px;
      border-radius: 50%;
      background: ${overall.color};
      box-shadow: 0 0 0 5px ${overall.border};
    }
    .hero-title-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .hero-title-row h1 { margin: 0; font-size: clamp(22px, 3vw, 28px); letter-spacing: -0.02em; }
    .live-badge {
      font-family: var(--font-mono);
      font-size: 10.5px;
      font-weight: 700;
      padding: 3px 8px;
      border-radius: 6px;
      color: ${overall.color};
      background: ${overall.bg};
      border: 1px solid ${overall.border};
      letter-spacing: 0.05em;
    }
    .hero-sub { margin: 3px 0 0; font-size: 13.5px; color: var(--ink-muted); }
    .hero-stats { display: flex; align-items: center; gap: 24px; flex-wrap: wrap; }
    .hero-stat { padding-left: 20px; border-left: 1px solid var(--border); }
    .hero-stat span { display: block; font-size: 11.5px; color: var(--ink-muted); }
    .hero-stat strong { display: block; font-family: var(--font-mono); font-size: 17px; font-weight: 700; color: var(--ink); margin-top: 2px; }
    .hero-stat strong.ts { font-size: 12.5px; font-weight: 600; color: var(--ink-body); }

    /* 4-Card KPI Strip */
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 14px;
    }
    .kpi-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px 20px;
      box-shadow: 0 1px 2px rgba(17, 24, 39, 0.03);
    }
    .kpi-label { font-size: 12px; font-weight: 600; color: var(--ink-muted); margin-bottom: 10px; }
    .kpi-val { font-family: var(--font-mono); font-size: 22px; font-weight: 700; color: var(--ink); display: flex; align-items: baseline; gap: 8px; }
    .kpi-val.sm { font-family: var(--font-sans); font-size: 15.5px; font-weight: 700; }
    .kpi-tag { font-family: var(--font-mono); font-size: 11px; font-weight: 700; padding: 2px 7px; border-radius: 999px; background: #ecfdf5; color: #059669; }
    .kpi-note { font-family: var(--font-mono); font-size: 11.5px; color: var(--ink-muted); margin-top: 4px; }

    /* Service Health Matrix */
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      overflow: hidden;
      box-shadow: 0 1px 2px rgba(17, 24, 39, 0.03);
    }
    .panel-head {
      padding: 18px 22px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .panel-head h2 { margin: 0; font-size: 16.5px; font-weight: 800; letter-spacing: -0.01em; }
    .panel-head p { margin: 2px 0 0; font-size: 12.5px; color: var(--ink-muted); }
    .legend { display: flex; align-items: center; gap: 14px; font-family: var(--font-mono); font-size: 11px; color: var(--ink-muted); }
    .legend span { display: inline-flex; align-items: center; gap: 5px; }
    .legend i { width: 8px; height: 8px; border-radius: 2px; display: inline-block; }

    .svc-row { border-bottom: 1px solid var(--border); }
    .svc-row:last-child { border-bottom: none; }
    .svc-summary {
      list-style: none;
      cursor: pointer;
      padding: 16px 22px;
      display: grid;
      grid-template-columns: minmax(210px, 1fr) minmax(240px, 1.35fr) auto;
      align-items: center;
      gap: 20px;
      transition: background 0.14s ease;
    }
    .svc-summary::-webkit-details-marker { display: none; }
    .svc-summary:hover { background: #fbfaf7; }
    .svc-left { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .svc-dot { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; }
    .svc-name { font-weight: 700; font-size: 14.5px; color: var(--ink); }
    .svc-host { font-family: var(--font-mono); font-size: 11.5px; color: var(--ink-muted); }
    .svc-bars-wrap { display: flex; flex-direction: column; gap: 5px; }
    .svc-bars { display: flex; align-items: center; gap: 3px; }
    .tick-bar { flex: 1 1 0; height: 22px; border-radius: 3px; }
    .bar-ok { background: #10b981; }
    .bar-err { background: #dc2626; }
    .bar-empty { background: #e5e1d8; }
    .svc-bars-meta { display: flex; justify-content: space-between; font-family: var(--font-mono); font-size: 10.5px; color: var(--ink-muted); }
    .svc-right { display: flex; align-items: center; gap: 10px; }
    .latency-pill {
      font-family: var(--font-mono);
      font-size: 12px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 7px;
      background: var(--surface-soft);
      border: 1px solid var(--border);
      color: var(--ink);
      min-width: 64px;
      text-align: center;
    }
    .svc-chevron { color: var(--ink-muted); font-size: 15px; transition: transform 0.16s ease; }
    .svc-row[open] .svc-chevron { transform: rotate(180deg); }
    .svc-detail {
      padding: 0 22px 16px 43px;
      background: #fbfaf7;
    }
    .svc-detail-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 14px;
      padding-top: 12px;
      border-top: 1px dashed var(--border);
    }
    .detail-k { display: block; font-family: var(--font-mono); font-size: 10px; font-weight: 700; color: var(--ink-muted); margin-bottom: 4px; }
    .detail-v { font-family: var(--font-mono); font-size: 12px; color: var(--ink-body); }
    .detail-link { font-family: var(--font-mono); font-size: 12px; font-weight: 600; color: var(--navy); }
    .status-chip { display: inline-block; font-family: var(--font-mono); font-size: 11px; font-weight: 700; padding: 2px 9px; border-radius: 999px; border: 1px solid; }

    /* Bottom Two-Column Section */
    .bottom-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 20px;
    }
    .tl-list { list-style: none; margin: 0; padding: 18px 22px; display: flex; flex-direction: column; gap: 16px; }
    .tl-item { display: flex; align-items: flex-start; gap: 12px; }
    .tl-dot { width: 11px; height: 11px; border-radius: 50%; border: 2px solid; margin-top: 4px; flex-shrink: 0; }
    .tl-body { flex: 1; min-width: 0; }
    .tl-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; flex-wrap: wrap; }
    .tl-head strong { font-size: 13.5px; color: var(--ink); }
    .tl-time { font-family: var(--font-mono); font-size: 11px; color: var(--ink-muted); }
    .tl-body p { margin: 3px 0 0; font-size: 12.5px; color: var(--ink-body); }

    .api-box-wrap { padding: 18px 22px; }
    .api-box {
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
      background: #fbfaf7;
    }
    .api-box-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 8px 12px;
      background: var(--surface-soft);
      border-bottom: 1px solid var(--border);
      font-family: var(--font-mono);
      font-size: 11.5px;
    }
    .ok-code { color: var(--emerald); font-weight: 700; }
    pre.api-pre {
      margin: 0;
      padding: 14px;
      font-family: var(--font-mono);
      font-size: 11.5px;
      line-height: 1.5;
      color: var(--ink-body);
      overflow-x: auto;
      max-height: 280px;
    }
    .copy-btn {
      appearance: none;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--ink);
      font-family: var(--font-mono);
      font-size: 11.5px;
      font-weight: 600;
      padding: 5px 11px;
      border-radius: 8px;
      cursor: pointer;
    }
    .copy-btn:hover { border-color: var(--navy); color: var(--navy); }

    footer {
      border-top: 1px solid var(--border);
      background: var(--surface);
      padding: 22px 0;
      font-size: 12.5px;
      color: var(--ink-muted);
    }
    .footer-inner { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
    .footer-links { display: flex; gap: 16px; flex-wrap: wrap; }
    .footer-links a { color: var(--ink-body); font-weight: 600; }

    @media (max-width: 920px) {
      .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .svc-summary { grid-template-columns: 1fr; gap: 12px; }
      .svc-right { justify-content: space-between; }
      .svc-detail-grid, .bottom-grid { grid-template-columns: 1fr; }
      .hero-stat { padding-left: 0; border-left: none; }
    }
    @media (max-width: 600px) {
      .container { padding: 0 16px; }
      .nav-links { display: none; }
      .kpi-grid { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="container topbar-inner">
      <a class="brand" href="/">
        <span class="brand-badge">ER</span>
        <span>edmarod.com<span class="brand-slash">/</span>Status</span>
      </a>
      <nav class="nav-links" aria-label="Ecosystem navigation">
        <a href="https://edmarod.com">Portfolio</a>
        <a href="https://docs.edmarod.com">Docs</a>
        <a href="https://excel.edmarod.com">Excel</a>
        <a href="https://data.edmarod.com">Data</a>
        <a href="https://support.edmarod.com">Support</a>
      </nav>
      <a class="api-pill" href="/api/status"><i></i>JSON API /api/status</a>
    </div>
  </header>

  <main class="container">
    <section class="hero-card">
      <div class="hero-left">
        <div class="hero-beacon"><span></span></div>
        <div>
          <div class="hero-title-row">
            <h1>${escapeHtml(bannerText)}</h1>
            <span class="live-badge">LIVE · EDGE</span>
          </div>
          <p class="hero-sub">External Cloudflare Workers &amp; KV telemetry monitoring independently from the origin VPS.</p>
        </div>
      </div>
      <div class="hero-stats">
        <div class="hero-stat">
          <span>24h Avg Uptime</span>
          <strong>${escapeHtml(avgUptime)}%</strong>
        </div>
        <div class="hero-stat">
          <span>Median Edge Latency</span>
          <strong>${medianLatency !== null ? `${medianLatency}ms` : "—"}</strong>
        </div>
        <div class="hero-stat">
          <span>Telemetry Sync</span>
          <strong class="ts">${escapeHtml(updatedLabel)}</strong>
        </div>
      </div>
    </section>

    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Operational Services</div>
        <div class="kpi-val">${okCount}/${totalActive} <span class="kpi-tag">${pctActive}%</span></div>
        <div class="kpi-note">Active production monitors</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Median Latency</div>
        <div class="kpi-val">${medianLatency !== null ? `${medianLatency}ms` : "—"}</div>
        <div class="kpi-note">Global edge probe p50</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Architecture</div>
        <div class="kpi-val sm">Zero-SPOF Cloudflare Edge</div>
        <div class="kpi-note">Decoupled from origin VPS</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Persistence &amp; Cadence</div>
        <div class="kpi-val sm">Workers KV Telemetry</div>
        <div class="kpi-note">5m cron · 24h rolling window</div>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <div>
          <h2>Service Health Matrix</h2>
          <p>24-hour segmented uptime telemetry and live edge response latency (click any row for details)</p>
        </div>
        <div class="legend">
          <span><i style="background:#10b981;"></i>Operational</span>
          <span><i style="background:#dc2626;"></i>Outage</span>
          <span><i style="background:#e5e1d8;"></i>No data</span>
        </div>
      </div>
      ${rows}
    </section>

    <section class="bottom-grid">
      <div class="panel">
        <div class="panel-head">
          <div>
            <h2>Latest Edge Probe Log</h2>
            <p>Most recent automated verification checks across active services</p>
          </div>
        </div>
        <ul class="tl-list">${timelineItems}</ul>
      </div>

      <div class="panel">
        <div class="panel-head">
          <div>
            <h2>Live Public JSON API Endpoint</h2>
            <p>Unauthenticated read-only telemetry feed consumed by edmarod.com</p>
          </div>
          <button type="button" class="copy-btn" id="btn-copy-json">Copy JSON</button>
        </div>
        <div class="api-box-wrap">
          <div class="api-box">
            <div class="api-box-bar">
              <span>GET https://status.edmarod.com/api/status</span>
              <span class="ok-code">200 OK</span>
            </div>
            <pre class="api-pre" id="api-json-pre">${escapeHtml(apiPreview)}</pre>
          </div>
        </div>
      </div>
    </section>
  </main>

  <footer>
    <div class="container footer-inner">
      <span><strong>edmarod.com</strong> · Independent Cloudflare Edge Monitor (auto-refreshes every 60s)</span>
      <div class="footer-links">
        <a href="https://edmarod.com">Portfolio</a>
        <a href="https://docs.edmarod.com">Docs</a>
        <a href="https://excel.edmarod.com">Excel</a>
        <a href="https://data.edmarod.com">Data</a>
        <a href="https://support.edmarod.com">Support</a>
        <a href="/api/status">API Status</a>
      </div>
    </div>
  </footer>

  <script>
    (function () {
      var btn = document.getElementById('btn-copy-json');
      var pre = document.getElementById('api-json-pre');
      if (!btn || !pre) return;
      btn.addEventListener('click', function () {
        if (navigator.clipboard) {
          navigator.clipboard.writeText(pre.textContent || '').then(function () {
            btn.textContent = 'Copied!';
            setTimeout(function () { btn.textContent = 'Copy JSON'; }, 1600);
          });
        }
      });
    })();
  </script>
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