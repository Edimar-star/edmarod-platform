/**
 * Cloudflare Worker — External Edge System Monitor & Status Console for edmarod.com
 * - Cron every 5 min (288 KV writes/day, well within Cloudflare Free Tier 1,000/day)
 * - Persists 24h uptime ticks (288 checks), rolling latency samples (96 points), HTTP codes,
 *   origin /health telemetry metadata, and real state/spike events in a single KV key
 * - Sends Telegram alert only on real status transitions
 * - Exposes / (System Monitor UI), /api/status (JSON), /api/ping (on-demand live edge probe, 0 KV writes), /health
 */

const SERVICES = [
  {
    id: "portfolio",
    name: "Portfolio & 3D Hub",
    url: "https://edmarod.com/",
    publicUrl: "https://edmarod.com",
    tier: "Cloudflare Edge",
    role: "Three.js + Classic Editorial",
    enabled: true,
  },
  {
    id: "excel-engine",
    name: "Excel Automation Engine",
    url: "https://excel.edmarod.com/health",
    publicUrl: "https://excel.edmarod.com",
    tier: "VPS · FastAPI",
    role: "YAML Pipeline Engine",
    enabled: true,
  },
  {
    id: "data-platform",
    name: "Data / ML Lakehouse",
    url: "https://data.edmarod.com/health",
    publicUrl: "https://data.edmarod.com",
    tier: "VPS · DuckDB + ML",
    role: "Wildfire, Climate & NDVI",
    enabled: true,
  },
  {
    id: "support-platform",
    name: "Support Realtime Desk",
    url: "https://support.edmarod.com/health",
    publicUrl: "https://support.edmarod.com",
    tier: "VPS · Flask + Socket.IO",
    role: "WhatsApp & Postgres Desk",
    enabled: true,
  },
  {
    id: "wegotyou",
    name: "WeGotYou Marketplace",
    url: "https://wegotyou-api.edmarod.com/health",
    publicUrl: "https://wegotyou.edmarod.com",
    tier: "Cloudflare + API",
    role: "Service Marketplace",
    enabled: true,
  },
  {
    id: "docs-hub",
    name: "Engineering Docs Hub",
    url: "https://docs.edmarod.com/",
    publicUrl: "https://docs.edmarod.com",
    tier: "Cloudflare Edge",
    role: "Astro Starlight Docs",
    enabled: true,
  },
];

const SERVICE_MAP = Object.fromEntries(SERVICES.map((s) => [s.id, s]));

const KV_KEY = "status_v1";
const TIMEOUT_MS = 8000;
const MAX_HISTORY = 288; // 24h at 5-min cron intervals
const MAX_SAMPLES = 96;  // 8h of detailed latency + HTTP code samples
const MAX_EVENTS = 30;   // Rolling real transition / spike event log

function percentile(sortedAsc, p) {
  if (!sortedAsc.length) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx];
}

function extractHealthMeta(rawJson) {
  if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) return null;
  const allow = [
    "version",
    "service",
    "database",
    "socketio_async_mode",
    "conversations",
    "messages",
    "mode",
    "rows_total",
    "parquet_partitions",
    "model_name",
    "model_roc_auc",
    "duckdb_probe_ms",
  ];
  const meta = {};
  let count = 0;
  for (const key of allow) {
    if (rawJson[key] !== undefined && rawJson[key] !== null) {
      meta[key] = rawJson[key];
      count += 1;
    }
  }
  return count > 0 ? meta : null;
}

async function probeEndpoint(service) {
  const checkedAt = new Date().toISOString();
  const epochSec = Math.floor(Date.now() / 1000);
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  let status = "outage";
  let httpStatus = 0;
  let meta = null;

  try {
    const res = await fetch(service.url, {
      method: "GET",
      signal: controller.signal,
      headers: { "User-Agent": "edmarod-status-worker/2.0", Accept: "application/json,text/html;q=0.9,*/*;q=0.8" },
    });
    httpStatus = res.status;
    status = res.status >= 200 && res.status < 300 ? "operational" : "degraded";
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("application/json")) {
      try {
        const body = await res.json();
        meta = extractHealthMeta(body);
      } catch {
        meta = null;
      }
    }
  } catch {
    status = "outage";
    httpStatus = 0;
  } finally {
    clearTimeout(timer);
  }

  const latencyMs = Math.max(1, Date.now() - started);
  return { status, httpStatus, latencyMs, checkedAt, epochSec, meta };
}

async function checkService(service, prevService) {
  const probe = await probeEndpoint(service);

  const prevHistory = typeof prevService?.history === "string" ? prevService.history : "";
  const tick = probe.status === "operational" ? "1" : "0";
  const history = (prevHistory + tick).slice(-MAX_HISTORY);
  const upCount = [...history].filter((c) => c === "1").length;
  const uptime24h = Number(((upCount / history.length) * 100).toFixed(2));

  const prevSamples = Array.isArray(prevService?.samples) ? prevService.samples : [];
  const samples = [...prevSamples, [probe.epochSec, probe.latencyMs, probe.httpStatus]].slice(-MAX_SAMPLES);

  return {
    id: service.id,
    name: service.name,
    publicUrl: service.publicUrl,
    tier: service.tier,
    role: service.role,
    enabled: true,
    status: probe.status,
    httpStatus: probe.httpStatus,
    latencyMs: probe.latencyMs,
    uptime24h,
    history,
    samples,
    meta: probe.meta || prevService?.meta || null,
    checkedAt: probe.checkedAt,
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
  const active = services.filter((s) => s.enabled !== false && s.status !== "initializing");
  if (active.length === 0) return "initializing";
  if (active.every((s) => s.status === "operational")) return "operational";
  if (active.every((s) => s.status === "outage")) return "major_outage";
  return "degraded";
}

function computeServiceStats(svc) {
  const samples = Array.isArray(svc.samples) ? svc.samples : [];
  const fallbackSamples =
    samples.length > 0
      ? samples
      : typeof svc.latencyMs === "number"
        ? [[svc.checkedAt ? Math.floor(Date.parse(svc.checkedAt) / 1000) : Math.floor(Date.now() / 1000), svc.latencyMs, svc.httpStatus || 200]]
        : [];

  const latencies = fallbackSamples.map((pt) => pt[1]).filter((v) => typeof v === "number" && v >= 0);
  const sorted = [...latencies].sort((a, b) => a - b);
  const minMs = sorted.length ? sorted[0] : null;
  const peakMs = sorted.length ? sorted[sorted.length - 1] : null;
  const p50Ms = percentile(sorted, 50);
  const p95Ms = percentile(sorted, 95);
  const avgMs = latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null;

  const spikeThresholdMs = p50Ms !== null ? Math.max(Math.round(p50Ms * 1.75), p50Ms + 140, 450) : 600;
  let spikeCount = 0;
  let http2xx = 0;
  let http4xx = 0;
  let http5xx = 0;
  let timeouts = 0;

  for (const pt of fallbackSamples) {
    const ms = pt[1];
    const code = pt[2];
    if (typeof ms === "number" && ms >= spikeThresholdMs) spikeCount += 1;
    if (code >= 200 && code < 300) http2xx += 1;
    else if (code >= 400 && code < 500) http4xx += 1;
    else if (code >= 500) http5xx += 1;
    else timeouts += 1;
  }

  const hist = typeof svc.history === "string" ? svc.history : "";
  const checks24h = hist.length;
  const up24h = [...hist].filter((c) => c === "1").length;
  const down24h = checks24h - up24h;

  return {
    samples: fallbackSamples,
    stats: {
      sampleCount: fallbackSamples.length,
      minMs,
      avgMs,
      p50Ms,
      p95Ms,
      peakMs,
      spikeThresholdMs,
      spikeCount,
      checks24h,
      up24h,
      down24h,
      http2xx,
      http4xx,
      http5xx,
      timeouts,
    },
  };
}

function sanitizePublicPayload(raw) {
  const byId = Object.fromEntries((raw?.services || []).map((s) => [s.id, s]));

  const services = SERVICES.map((cfg) => {
    const s = byId[cfg.id];
    if (!s) {
      return {
        id: cfg.id,
        name: cfg.name,
        url: cfg.publicUrl,
        tier: cfg.tier,
        role: cfg.role,
        status: "initializing",
        httpStatus: null,
        latencyMs: null,
        uptime24h: null,
        recentTicks: "",
        samples: [],
        stats: {
          sampleCount: 0,
          minMs: null,
          avgMs: null,
          p50Ms: null,
          p95Ms: null,
          peakMs: null,
          spikeThresholdMs: 600,
          spikeCount: 0,
          checks24h: 0,
          up24h: 0,
          down24h: 0,
          http2xx: 0,
          http4xx: 0,
          http5xx: 0,
          timeouts: 0,
        },
        meta: null,
        checkedAt: null,
      };
    }
    const computed = computeServiceStats(s);
    return {
      id: cfg.id,
      name: cfg.name,
      url: cfg.publicUrl,
      tier: cfg.tier,
      role: cfg.role,
      status: s.status || "initializing",
      httpStatus: typeof s.httpStatus === "number" ? s.httpStatus : s.status === "operational" ? 200 : null,
      latencyMs: typeof s.latencyMs === "number" ? s.latencyMs : null,
      uptime24h: typeof s.uptime24h === "number" ? s.uptime24h : null,
      recentTicks: typeof s.history === "string" ? s.history.slice(-48) : "",
      samples: computed.samples,
      stats: computed.stats,
      meta: s.meta || null,
      checkedAt: s.checkedAt || null,
    };
  });

  const active = services.filter((s) => s.status !== "initializing");
  const okCount = services.filter((s) => s.status === "operational").length;
  const currentLatencies = active.map((s) => s.latencyMs).filter((v) => typeof v === "number").sort((a, b) => a - b);
  const allSampleLatencies = services
    .flatMap((s) => s.samples.map((pt) => pt[1]))
    .filter((v) => typeof v === "number")
    .sort((a, b) => a - b);
  const uptimes = active.map((s) => s.uptime24h).filter((v) => typeof v === "number");

  // Aggregate cluster time-series by aligning samples from the tail
  const maxLen = Math.max(0, ...services.map((s) => s.samples.length));
  const clusterSamples = [];
  for (let i = 0; i < maxLen; i++) {
    const vals = [];
    let ts = null;
    let worstCode = 200;
    for (const s of services) {
      const offset = maxLen - s.samples.length;
      const idx = i - offset;
      if (idx >= 0 && idx < s.samples.length) {
        const pt = s.samples[idx];
        vals.push(pt[1]);
        ts = pt[0];
        if (pt[2] === 0 || pt[2] >= 400) worstCode = pt[2];
      }
    }
    if (vals.length && ts !== null) {
      vals.sort((a, b) => a - b);
      clusterSamples.push([ts, percentile(vals, 50), worstCode, vals[vals.length - 1]]);
    }
  }

  const overall = active.length === 0 ? "initializing" : computeOverall(services.map((s) => ({ ...s, enabled: true })));

  return {
    overall,
    updatedAt: raw?.updatedAt || null,
    cluster: {
      operational: okCount,
      total: services.length,
      uptimeAvg24h: uptimes.length ? Number((uptimes.reduce((a, b) => a + b, 0) / uptimes.length).toFixed(2)) : null,
      currentMedianMs: percentile(currentLatencies, 50),
      p50Ms: percentile(allSampleLatencies, 50),
      p95Ms: percentile(allSampleLatencies, 95),
      peakMs: allSampleLatencies.length ? allSampleLatencies[allSampleLatencies.length - 1] : null,
      totalChecks24h: services.reduce((acc, s) => acc + s.stats.checks24h, 0),
      totalSpikes: services.reduce((acc, s) => acc + s.stats.spikeCount, 0),
      http2xx: services.reduce((acc, s) => acc + s.stats.http2xx, 0),
      httpErrors: services.reduce((acc, s) => acc + s.stats.http4xx + s.stats.http5xx + s.stats.timeouts, 0),
      samples: clusterSamples,
    },
    events: Array.isArray(raw?.events) ? raw.events.slice(0, MAX_EVENTS) : [],
    services,
  };
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

function renderStatusHtml(data) {
  const initialJson = safeJsonForScript(data);
  const faviconSvg = encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#1e3a5f"/><polyline points="4,18 10,18 13,10 17,23 21,14 24,18 28,18" fill="none" stroke="#10b981" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  );

  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>System Monitor — status.edmarod.com</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${faviconSvg}" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet" />
  <script>
    (function(){
      try {
        var saved = localStorage.getItem('edmarod-status-theme');
        if (saved === 'dark' || saved === 'light') {
          document.documentElement.setAttribute('data-theme', saved);
        }
      } catch (e) {}
    })();
  </script>
  <style>
    :root, [data-theme="light"] {
      color-scheme: light;
      --bg: #f4f2ec;
      --surface: #ffffff;
      --surface-2: #faf9f6;
      --surface-3: #f1eee7;
      --screen-bg: #fcfcfa;
      --screen-grid: #e8e4da;
      --border: #e2ddd2;
      --border-strong: #cfc8b8;
      --ink: #0f172a;
      --ink-2: #334155;
      --muted: #64748b;
      --navy: #1e3a5f;
      --accent: #1e3a5f;
      --accent-soft: rgba(30, 58, 95, 0.08);
      --ok: #059669;
      --ok-soft: rgba(5, 150, 105, 0.11);
      --ok-border: rgba(5, 150, 105, 0.28);
      --warn: #c2410c;
      --warn-soft: rgba(194, 65, 12, 0.11);
      --warn-border: rgba(194, 65, 12, 0.30);
      --err: #dc2626;
      --err-soft: rgba(220, 38, 38, 0.11);
      --err-border: rgba(220, 38, 38, 0.30);
      --chart-line: #059669;
      --chart-fill-top: rgba(5, 150, 105, 0.22);
      --chart-fill-bot: rgba(5, 150, 105, 0.01);
      --chart-p50: #1e3a5f;
      --chart-p95: #c2410c;
      --shadow-shell: 0 12px 32px -12px rgba(15, 23, 42, 0.10), 0 1px 3px rgba(15, 23, 42, 0.05);
      --code-bg: #f7f5f0;
      --code-key: #1e3a5f;
      --code-str: #059669;
      --code-num: #c2410c;
    }

    [data-theme="dark"] {
      color-scheme: dark;
      --bg: #080c12;
      --surface: #0f1621;
      --surface-2: #141d2b;
      --surface-3: #1a2536;
      --screen-bg: #090e15;
      --screen-grid: #1b283b;
      --border: #1e2c40;
      --border-strong: #2d405b;
      --ink: #f1f5f9;
      --ink-2: #cbd5e1;
      --muted: #8296b0;
      --navy: #38bdf8;
      --accent: #38bdf8;
      --accent-soft: rgba(56, 189, 248, 0.11);
      --ok: #10b981;
      --ok-soft: rgba(16, 185, 129, 0.14);
      --ok-border: rgba(16, 185, 129, 0.35);
      --warn: #f59e0b;
      --warn-soft: rgba(245, 158, 11, 0.14);
      --warn-border: rgba(245, 158, 11, 0.38);
      --err: #ef4444;
      --err-soft: rgba(239, 68, 68, 0.15);
      --err-border: rgba(239, 68, 68, 0.40);
      --chart-line: #10b981;
      --chart-fill-top: rgba(16, 185, 129, 0.28);
      --chart-fill-bot: rgba(16, 185, 129, 0.01);
      --chart-p50: #38bdf8;
      --chart-p95: #f59e0b;
      --shadow-shell: 0 20px 50px -16px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(56, 189, 248, 0.05);
      --code-bg: #0a0f17;
      --code-key: #38bdf8;
      --code-str: #34d399;
      --code-num: #fbbf24;
    }

    *, *::before, *::after { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--ink);
      font-family: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
    }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .mono { font-family: 'JetBrains Mono', ui-monospace, monospace; }

    /* Dedicated Minimal Console Topbar */
    .topbar {
      position: sticky;
      top: 0;
      z-index: 30;
      background: color-mix(in srgb, var(--surface) 88%, transparent);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
    }
    .topbar-inner {
      max-width: 1260px;
      margin: 0 auto;
      padding: 12px 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
    }
    .brand-group {
      display: flex;
      align-items: center;
      gap: 14px;
      flex-wrap: wrap;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      color: var(--ink);
      font-weight: 800;
      font-size: 15px;
      letter-spacing: -0.01em;
    }
    .brand:hover { text-decoration: none; }
    .brand-mark {
      width: 32px;
      height: 32px;
      border-radius: 8px;
      background: #1e3a5f;
      display: grid;
      place-items: center;
      flex-shrink: 0;
    }
    .brand-slash { color: var(--muted); font-weight: 500; margin: 0 3px; }
    .cluster-pill {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 4px 11px;
      border-radius: 999px;
      font-family: 'JetBrains Mono', monospace;
      font-size: 11.5px;
      font-weight: 600;
      border: 1px solid var(--ok-border);
      background: var(--ok-soft);
      color: var(--ok);
    }
    .cluster-pill.is-warn { border-color: var(--warn-border); background: var(--warn-soft); color: var(--warn); }
    .cluster-pill.is-err { border-color: var(--err-border); background: var(--err-soft); color: var(--err); }
    .pulse-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: currentColor;
      box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 24%, transparent);
      animation: pulse 2.2s ease-in-out infinite;
    }
    @keyframes pulse {
      0%, 100% { transform: scale(1); opacity: 1; }
      50% { transform: scale(1.18); opacity: 0.72; }
    }

    .topbar-controls {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .ctrl-btn {
      appearance: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      border-radius: 8px;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--ink);
      font-family: 'JetBrains Mono', monospace;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
      transition: border-color 0.14s ease, background 0.14s ease, color 0.14s ease;
    }
    .ctrl-btn:hover { border-color: var(--accent); color: var(--accent); text-decoration: none; }
    .ctrl-btn:disabled { opacity: 0.55; cursor: wait; }
    .ctrl-btn.is-live {
      background: var(--ok-soft);
      border-color: var(--ok-border);
      color: var(--ok);
    }
    .ctrl-btn svg { width: 14px; height: 14px; flex-shrink: 0; }

    /* Main Workspace with generous spacing from Topbar */
    main.workspace {
      flex: 1;
      width: 100%;
      max-width: 1260px;
      margin: 0 auto;
      padding: 32px 24px 56px;
    }

    /* Computer System Monitor Shell */
    .monitor-shell {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      box-shadow: var(--shadow-shell);
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }

    /* Workstation Window Chrome Bar */
    .shell-chrome {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 18px;
      background: var(--surface-2);
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
    }
    .chrome-left {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .window-dots {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .window-dots span {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      background: var(--border-strong);
    }
    .window-dots span:nth-child(1) { background: #ef4444; opacity: 0.78; }
    .window-dots span:nth-child(2) { background: #f59e0b; opacity: 0.78; }
    .window-dots span:nth-child(3) { background: #10b981; opacity: 0.78; }
    .chrome-title {
      font-family: 'JetBrains Mono', monospace;
      font-size: 11.5px;
      font-weight: 600;
      color: var(--muted);
    }
    .chrome-right {
      display: flex;
      align-items: center;
      gap: 14px;
      font-family: 'JetBrains Mono', monospace;
      font-size: 11px;
      color: var(--muted);
    }
    .chrome-tabs {
      display: inline-flex;
      background: var(--surface-3);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 2px;
      gap: 2px;
    }
    .tab-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: var(--muted);
      font-family: 'JetBrains Mono', monospace;
      font-size: 11px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 6px;
      cursor: pointer;
    }
    .tab-btn.is-active {
      background: var(--surface);
      color: var(--ink);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
    }

    /* Two-column Task Manager Body */
    .shell-body {
      display: grid;
      grid-template-columns: 300px minmax(0, 1fr);
      min-height: 640px;
    }

    /* Left Resource / Process Sidebar */
    .proc-sidebar {
      border-right: 1px solid var(--border);
      background: var(--surface-2);
      display: flex;
      flex-direction: column;
    }
    .sidebar-head {
      padding: 14px 16px 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-family: 'JetBrains Mono', monospace;
      font-size: 10.5px;
      font-weight: 700;
      letter-spacing: 0.06em;
      color: var(--muted);
      text-transform: uppercase;
      border-bottom: 1px solid var(--border);
    }
    .proc-list {
      display: flex;
      flex-direction: column;
      padding: 10px;
      gap: 6px;
    }
    .proc-item {
      appearance: none;
      width: 100%;
      text-align: left;
      background: var(--surface);
      border: 1px solid var(--border);
      border-left: 3px solid transparent;
      border-radius: 10px;
      padding: 10px 12px;
      cursor: pointer;
      display: grid;
      grid-template-columns: 58px minmax(0, 1fr);
      gap: 10px;
      align-items: center;
      transition: border-color 0.14s ease, background 0.14s ease, transform 0.1s ease;
    }
    .proc-item:hover {
      border-color: var(--border-strong);
      background: var(--screen-bg);
    }
    .proc-item.is-selected {
      border-color: var(--accent);
      border-left-color: var(--accent);
      background: var(--accent-soft);
    }
    .mini-scope {
      width: 58px;
      height: 36px;
      border-radius: 6px;
      background: var(--screen-bg);
      border: 1px solid var(--border);
      overflow: hidden;
      display: block;
    }
    .proc-meta { min-width: 0; }
    .proc-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .proc-name-wrap {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .led {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
      background: var(--ok);
    }
    .led.warn { background: var(--warn); }
    .led.err { background: var(--err); }
    .led.init { background: var(--muted); }
    .proc-name {
      font-size: 12.5px;
      font-weight: 700;
      color: var(--ink);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .proc-ms {
      font-family: 'JetBrains Mono', monospace;
      font-size: 11.5px;
      font-weight: 700;
      color: var(--ink);
      flex-shrink: 0;
    }
    .proc-sub {
      margin-top: 2px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-family: 'JetBrains Mono', monospace;
      font-size: 10.5px;
      color: var(--muted);
    }
    .proc-host {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .proc-up { color: var(--ok); font-weight: 600; flex-shrink: 0; }

    /* Right Telemetry Stage */
    .monitor-stage {
      padding: 22px 24px 26px;
      display: flex;
      flex-direction: column;
      gap: 20px;
      min-width: 0;
    }
    .stage-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
    }
    .stage-title-row {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .stage-title-row h1 {
      margin: 0;
      font-size: 21px;
      font-weight: 800;
      letter-spacing: -0.02em;
      color: var(--ink);
    }
    .http-badge {
      font-family: 'JetBrains Mono', monospace;
      font-size: 11px;
      font-weight: 700;
      padding: 3px 9px;
      border-radius: 6px;
      border: 1px solid var(--ok-border);
      background: var(--ok-soft);
      color: var(--ok);
    }
    .http-badge.warn { border-color: var(--warn-border); background: var(--warn-soft); color: var(--warn); }
    .http-badge.err { border-color: var(--err-border); background: var(--err-soft); color: var(--err); }
    .stage-sub {
      margin-top: 4px;
      font-size: 12.5px;
      color: var(--muted);
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .stage-sub .sep { opacity: 0.45; }
    .stage-right-meta {
      text-align: right;
      font-family: 'JetBrains Mono', monospace;
      font-size: 11px;
      color: var(--muted);
    }
    .stage-right-meta strong {
      display: block;
      font-size: 12.5px;
      color: var(--ink);
      margin-top: 2px;
    }

    /* Main Oscilloscope Chart Screen */
    .scope-card {
      border: 1px solid var(--border);
      border-radius: 12px;
      background: var(--screen-bg);
      overflow: hidden;
    }
    .scope-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 14px;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      flex-wrap: wrap;
    }
    .scope-label {
      font-family: 'JetBrains Mono', monospace;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.04em;
      color: var(--ink-2);
    }
    .scope-legend {
      display: flex;
      align-items: center;
      gap: 14px;
      font-family: 'JetBrains Mono', monospace;
      font-size: 10.5px;
      color: var(--muted);
      flex-wrap: wrap;
    }
    .scope-legend span { display: inline-flex; align-items: center; gap: 5px; }
    .lg-line { width: 12px; height: 2px; display: inline-block; border-radius: 1px; }
    .lg-dash { width: 12px; height: 0; border-top: 2px dashed; display: inline-block; }
    .lg-dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; }

    .scope-canvas-wrap {
      position: relative;
      padding: 12px 14px 8px;
    }
    .scope-svg {
      width: 100%;
      height: 215px;
      display: block;
      overflow: visible;
    }
    .scope-tooltip {
      position: absolute;
      pointer-events: none;
      z-index: 10;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: 8px;
      padding: 7px 10px;
      font-family: 'JetBrains Mono', monospace;
      font-size: 11px;
      color: var(--ink);
      box-shadow: 0 8px 20px rgba(0, 0, 0, 0.14);
      opacity: 0;
      transition: opacity 0.1s ease;
      white-space: nowrap;
    }
    .scope-tooltip.is-visible { opacity: 1; }
    .scope-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 14px 10px;
      border-top: 1px solid var(--border);
      font-family: 'JetBrains Mono', monospace;
      font-size: 10.5px;
      color: var(--muted);
      flex-wrap: wrap;
    }

    /* 24h Segmented Uptime Bar */
    .uptime-strip {
      border: 1px solid var(--border);
      border-radius: 12px;
      background: var(--surface-2);
      padding: 12px 14px;
    }
    .uptime-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 8px;
      font-family: 'JetBrains Mono', monospace;
      font-size: 11px;
      color: var(--muted);
    }
    .uptime-top strong { color: var(--ink); }
    .ticks-row {
      display: flex;
      align-items: center;
      gap: 3px;
      height: 24px;
    }
    .tick {
      flex: 1 1 0;
      height: 100%;
      border-radius: 3px;
      background: var(--border);
      transition: transform 0.1s ease, filter 0.1s ease;
      cursor: crosshair;
    }
    .tick:hover { transform: scaleY(1.16); filter: brightness(1.08); }
    .tick.ok { background: var(--ok); }
    .tick.err { background: var(--err); }
    .uptime-bottom {
      margin-top: 6px;
      display: flex;
      justify-content: space-between;
      font-family: 'JetBrains Mono', monospace;
      font-size: 10px;
      color: var(--muted);
    }

    /* 6-Cell Hardware Spec Grid */
    .spec-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 12px;
    }
    .spec-card {
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--surface-2);
      padding: 12px 14px;
    }
    .spec-k {
      font-family: 'JetBrains Mono', monospace;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: var(--muted);
    }
    .spec-v {
      margin-top: 5px;
      font-family: 'JetBrains Mono', monospace;
      font-size: 19px;
      font-weight: 700;
      color: var(--ink);
      display: flex;
      align-items: baseline;
      gap: 8px;
      flex-wrap: wrap;
    }
    .spec-v.sm { font-size: 13px; line-height: 1.45; }
    .spec-tag {
      font-size: 10.5px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 999px;
      background: var(--ok-soft);
      color: var(--ok);
    }
    .spec-tag.warn { background: var(--warn-soft); color: var(--warn); }
    .spec-sub {
      margin-top: 4px;
      font-family: 'JetBrains Mono', monospace;
      font-size: 10.5px;
      color: var(--muted);
    }

    /* Lower Dual Telemetry Panels */
    .dual-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 14px;
    }
    .sub-panel {
      border: 1px solid var(--border);
      border-radius: 12px;
      background: var(--surface-2);
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    .sub-panel-head {
      padding: 11px 14px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .sub-panel-head h2 {
      margin: 0;
      font-size: 12.5px;
      font-weight: 800;
      letter-spacing: -0.01em;
      color: var(--ink);
    }
    .sub-panel-head span {
      font-family: 'JetBrains Mono', monospace;
      font-size: 10.5px;
      color: var(--muted);
    }
    .sub-panel-body {
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      flex: 1;
    }

    /* Latency Comparison Bars */
    .cmp-row {
      display: grid;
      grid-template-columns: 126px minmax(0, 1fr) 64px;
      align-items: center;
      gap: 10px;
      cursor: pointer;
      padding: 4px 6px;
      border-radius: 7px;
      transition: background 0.12s ease;
    }
    .cmp-row:hover { background: var(--surface-3); }
    .cmp-name {
      font-size: 12px;
      font-weight: 600;
      color: var(--ink);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .cmp-track {
      height: 10px;
      border-radius: 999px;
      background: var(--surface-3);
      position: relative;
      overflow: hidden;
    }
    .cmp-fill-peak {
      position: absolute;
      inset: 0 auto 0 0;
      background: var(--warn-soft);
      border-right: 2px solid var(--warn);
      border-radius: 999px;
    }
    .cmp-fill-cur {
      position: absolute;
      inset: 0 auto 0 0;
      background: var(--ok);
      border-radius: 999px;
    }
    .cmp-val {
      text-align: right;
      font-family: 'JetBrains Mono', monospace;
      font-size: 11px;
      font-weight: 700;
      color: var(--ink);
    }

    /* Event / Spike Log */
    .event-list {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 8px;
      max-height: 220px;
      overflow-y: auto;
    }
    .event-item {
      display: flex;
      align-items: flex-start;
      gap: 9px;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--surface);
      border: 1px solid var(--border);
      font-size: 11.5px;
    }
    .ev-tag {
      font-family: 'JetBrains Mono', monospace;
      font-size: 9.5px;
      font-weight: 700;
      padding: 2px 6px;
      border-radius: 5px;
      flex-shrink: 0;
      margin-top: 1px;
    }
    .ev-tag.spike { background: var(--warn-soft); color: var(--warn); }
    .ev-tag.alert { background: var(--err-soft); color: var(--err); }
    .ev-tag.ok { background: var(--ok-soft); color: var(--ok); }
    .ev-body { min-width: 0; flex: 1; }
    .ev-top { display: flex; justify-content: space-between; gap: 8px; font-weight: 700; color: var(--ink); }
    .ev-ts { font-family: 'JetBrains Mono', monospace; font-size: 10px; color: var(--muted); font-weight: 500; }
    .ev-msg { font-family: 'JetBrains Mono', monospace; font-size: 10.5px; color: var(--muted); margin-top: 2px; }
    .empty-log {
      padding: 20px 12px;
      text-align: center;
      border: 1px dashed var(--border-strong);
      border-radius: 10px;
      font-family: 'JetBrains Mono', monospace;
      font-size: 11.5px;
      color: var(--muted);
    }
    .empty-log strong { display: block; color: var(--ok); margin-bottom: 4px; font-size: 12px; }

    /* Matrix View Table */
    .matrix-table-wrap { overflow-x: auto; }
    table.matrix-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
    }
    table.matrix-table th {
      text-align: left;
      padding: 10px 12px;
      font-family: 'JetBrains Mono', monospace;
      font-size: 10.5px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
    }
    table.matrix-table td {
      padding: 12px;
      border-bottom: 1px solid var(--border);
      vertical-align: middle;
    }
    table.matrix-table tr:last-child td { border-bottom: none; }
    table.matrix-table tbody tr:hover { background: var(--surface-2); }

    /* API / cURL Console Tab */
    .code-console {
      border: 1px solid var(--border);
      border-radius: 12px;
      background: var(--code-bg);
      overflow: hidden;
    }
    .code-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 9px 14px;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      font-family: 'JetBrains Mono', monospace;
      font-size: 11.5px;
      flex-wrap: wrap;
    }
    pre.code-pre {
      margin: 0;
      padding: 16px;
      font-family: 'JetBrains Mono', monospace;
      font-size: 11.5px;
      line-height: 1.55;
      overflow-x: auto;
      max-height: 460px;
      color: var(--ink-2);
    }
    .ck { color: var(--code-key); }
    .cs { color: var(--code-str); }
    .cn { color: var(--code-num); }

    /* Minimal Technical Footer */
    footer.site-footer {
      border-top: 1px solid var(--border);
      background: var(--surface);
      padding: 18px 0;
      font-family: 'JetBrains Mono', monospace;
      font-size: 11.5px;
      color: var(--muted);
    }
    .footer-inner {
      max-width: 1260px;
      margin: 0 auto;
      padding: 0 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .footer-links {
      display: flex;
      align-items: center;
      gap: 16px;
      flex-wrap: wrap;
    }
    .footer-links a { color: var(--ink-2); font-weight: 600; }

    /* Responsive Breakpoints */
    @media (max-width: 980px) {
      .shell-body { grid-template-columns: 1fr; }
      .proc-sidebar { border-right: none; border-bottom: 1px solid var(--border); }
      .proc-list {
        flex-direction: row;
        overflow-x: auto;
        padding: 10px 12px;
        gap: 8px;
      }
      .proc-item { min-width: 220px; flex-shrink: 0; }
      .spec-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .dual-grid { grid-template-columns: 1fr; }
    }
    @media (max-width: 620px) {
      main.workspace { padding: 20px 14px 40px; }
      .topbar-inner { padding: 10px 14px; }
      .monitor-stage { padding: 16px; }
      .spec-grid { grid-template-columns: 1fr; }
      .stage-right-meta { text-align: left; }
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand-group">
        <a class="brand" href="/">
          <span class="brand-mark" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="2 13 6 13 9 5 13 19 16 10 19 13 22 13"></polyline>
            </svg>
          </span>
          <span>edmarod.com<span class="brand-slash">/</span>System Monitor</span>
        </a>
        <span id="overall-pill" class="cluster-pill"><i class="pulse-dot"></i><span id="overall-text">Loading...</span></span>
      </div>

      <div class="topbar-controls">
        <button type="button" id="btn-live" class="ctrl-btn" title="Poll real edge probes every 5 seconds (0 KV writes)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M4.9 19.1a10 10 0 0 1 0-14.2M19.1 4.9a10 10 0 0 1 0 14.2"/></svg>
          <span id="live-label">Live 5s: OFF</span>
        </button>
        <button type="button" id="btn-probe" class="ctrl-btn" title="Run an immediate edge health probe across all 6 services">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>
          <span id="probe-label">Probe Now</span>
        </button>
        <button type="button" id="btn-theme" class="ctrl-btn" title="Toggle Light / Dark Monitor">
          <span id="theme-label">☾ Dark</span>
        </button>
        <a class="ctrl-btn" href="/api/status" target="_blank" rel="noopener">JSON API ↗</a>
      </div>
    </div>
  </header>

  <main class="workspace">
    <section class="monitor-shell" aria-label="Edge Resource and Latency Monitor">
      <div class="shell-chrome">
        <div class="chrome-left">
          <span class="window-dots" aria-hidden="true"><span></span><span></span><span></span></span>
          <span class="chrome-title">edge-monitor@cloudflare-workers — telemetry console v2.0</span>
        </div>
        <div class="chrome-right">
          <span id="sync-countdown">Sync in 60s</span>
          <div class="chrome-tabs" role="tablist">
            <button type="button" class="tab-btn is-active" data-tab="scope">Oscilloscope</button>
            <button type="button" class="tab-btn" data-tab="matrix">All Services</button>
            <button type="button" class="tab-btn" data-tab="api">API / cURL</button>
          </div>
        </div>
      </div>

      <div class="shell-body">
        <aside class="proc-sidebar" aria-label="Monitored services">
          <div class="sidebar-head">
            <span>Services &amp; Probes</span>
            <span id="sidebar-count">6 active</span>
          </div>
          <div id="proc-list" class="proc-list"></div>
        </aside>

        <div id="monitor-stage" class="monitor-stage"></div>
      </div>
    </section>
  </main>

  <footer class="site-footer">
    <div class="footer-inner">
      <span><strong>edmarod.com</strong> · External Cloudflare Edge Monitor · 5m KV Telemetry</span>
      <div class="footer-links">
        <a href="/api/status">/api/status</a>
        <a href="/health">/health</a>
        <a href="https://edmarod.com">← edmarod.com</a>
      </div>
    </div>
  </footer>

  <script>
    window.__INITIAL_STATUS__ = ${initialJson};
  </script>
  <script>
    (function () {
      var state = {
        data: window.__INITIAL_STATUS__ || { overall: 'initializing', services: [], cluster: {}, events: [] },
        selectedId: 'cluster',
        activeTab: 'scope',
        apiSubTab: 'json',
        liveMode: false,
        liveTimer: null,
        countdown: 60,
        sessionProbes: {},
        sessionEvents: [],
        probing: false
      };

      function esc(s) {
        return String(s == null ? '' : s)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
      }

      function fmtTime(epochSec) {
        if (!epochSec) return '--:--';
        var d = new Date(epochSec * 1000);
        return d.toISOString().slice(11, 19) + ' UTC';
      }

      function fmtShortTime(epochSec) {
        if (!epochSec) return '--:--';
        var d = new Date(epochSec * 1000);
        return d.toISOString().slice(11, 16);
      }

      function fmtIso(iso) {
        if (!iso) return 'Pending first tick';
        return iso.replace('T', ' · ').replace(/\\.\\d+Z$/, ' UTC');
      }

      function percentile(arr, p) {
        if (!arr.length) return null;
        var sorted = arr.slice().sort(function (a, b) { return a - b; });
        var idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
        return sorted[idx];
      }

      function mergedSamplesFor(id) {
        var base = [];
        if (id === 'cluster') {
          base = (state.data.cluster && state.data.cluster.samples) ? state.data.cluster.samples.slice() : [];
        } else {
          var svc = state.data.services.find(function (x) { return x.id === id; });
          base = (svc && svc.samples) ? svc.samples.slice() : [];
        }
        var live = state.sessionProbes[id] || [];
        if (!live.length) return base;
        var lastBaseTs = base.length ? base[base.length - 1][0] : 0;
        var extra = live.filter(function (pt) { return pt[0] > lastBaseTs; });
        return base.concat(extra).slice(-96);
      }

      function computeWindowStats(samples, fallbackStats) {
        if (!samples || !samples.length) return fallbackStats || {};
        var vals = samples.map(function (pt) { return pt[1]; });
        var sorted = vals.slice().sort(function (a, b) { return a - b; });
        var p50 = percentile(sorted, 50);
        var p95 = percentile(sorted, 95);
        var minMs = sorted[0];
        var peakMs = sorted[sorted.length - 1];
        var avgMs = Math.round(vals.reduce(function (a, b) { return a + b; }, 0) / vals.length);
        var thr = Math.max(Math.round(p50 * 1.75), p50 + 140, 450);
        var spikes = 0;
        var h2 = 0, h4 = 0, h5 = 0, to = 0;
        for (var i = 0; i < samples.length; i++) {
          var ms = samples[i][1];
          var code = samples[i][2];
          if (ms >= thr) spikes++;
          if (code >= 200 && code < 300) h2++;
          else if (code >= 400 && code < 500) h4++;
          else if (code >= 500) h5++;
          else to++;
        }
        return {
          sampleCount: samples.length,
          currentMs: vals[vals.length - 1],
          minMs: minMs,
          avgMs: avgMs,
          p50Ms: p50,
          p95Ms: p95,
          peakMs: peakMs,
          spikeThresholdMs: thr,
          spikeCount: spikes,
          http2xx: h2,
          http4xx: h4,
          http5xx: h5,
          timeouts: to
        };
      }

      function renderMiniSpark(samples, isWarn) {
        var w = 58, h = 36, pad = 4;
        var stroke = isWarn ? 'var(--warn)' : 'var(--chart-line)';
        var grid = '<line x1="0" y1="12" x2="58" y2="12" stroke="var(--screen-grid)" stroke-width="0.7"/>' +
                   '<line x1="0" y1="24" x2="58" y2="24" stroke="var(--screen-grid)" stroke-width="0.7"/>';
        if (!samples || !samples.length) {
          return '<svg class="mini-scope" viewBox="0 0 58 36">' + grid + '<line x1="4" y1="18" x2="54" y2="18" stroke="var(--muted)" stroke-dasharray="2 2" stroke-width="1"/></svg>';
        }
        var pts = samples.slice(-24);
        var vals = pts.map(function (p) { return p[1]; });
        var maxV = Math.max.apply(null, vals.concat([50]));
        var minV = Math.min.apply(null, vals.concat([0]));
        var span = Math.max(20, maxV - minV);
        var coords = pts.map(function (p, i) {
          var x = pts.length === 1 ? w / 2 : pad + (i / (pts.length - 1)) * (w - pad * 2);
          var y = h - pad - ((p[1] - minV) / span) * (h - pad * 2);
          return x.toFixed(1) + ',' + y.toFixed(1);
        });
        if (pts.length === 1) {
          var c = coords[0].split(',');
          return '<svg class="mini-scope" viewBox="0 0 58 36">' + grid +
            '<line x1="4" y1="' + c[1] + '" x2="54" y2="' + c[1] + '" stroke="' + stroke + '" stroke-width="1.3" stroke-opacity="0.45"/>' +
            '<circle cx="' + c[0] + '" cy="' + c[1] + '" r="2.6" fill="' + stroke + '"/></svg>';
        }
        var poly = coords.join(' ');
        var area = pad + ',' + (h - pad) + ' ' + poly + ' ' + (w - pad) + ',' + (h - pad);
        return '<svg class="mini-scope" viewBox="0 0 58 36">' + grid +
          '<polygon points="' + area + '" fill="' + stroke + '" fill-opacity="0.16"/>' +
          '<polyline points="' + poly + '" fill="none" stroke="' + stroke + '" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/></svg>';
      }

      function renderHeaderPill() {
        var pill = document.getElementById('overall-pill');
        var text = document.getElementById('overall-text');
        var c = state.data.cluster || {};
        var ok = c.operational || 0;
        var total = c.total || state.data.services.length;
        pill.className = 'cluster-pill';
        if (state.data.overall === 'operational') {
          text.textContent = ok + '/' + total + ' Systems Operational';
        } else if (state.data.overall === 'degraded') {
          pill.classList.add('is-warn');
          text.textContent = ok + '/' + total + ' Partial Degradation';
        } else if (state.data.overall === 'major_outage') {
          pill.classList.add('is-err');
          text.textContent = 'Major Outage (' + ok + '/' + total + ')';
        } else {
          text.textContent = 'Initializing Probes';
        }
        document.getElementById('sidebar-count').textContent = total + ' active';
      }

      function renderSidebar() {
        var list = document.getElementById('proc-list');
        var clusterSamples = mergedSamplesFor('cluster');
        var cStats = computeWindowStats(clusterSamples, state.data.cluster);
        var clusterMs = cStats.currentMs != null ? cStats.currentMs + 'ms' : (state.data.cluster.currentMedianMs != null ? state.data.cluster.currentMedianMs + 'ms' : '—');
        var clusterUp = state.data.cluster.uptimeAvg24h != null ? state.data.cluster.uptimeAvg24h + '%' : '—';

        var html = '';
        html += '<button type="button" class="proc-item ' + (state.selectedId === 'cluster' ? 'is-selected' : '') + '" data-id="cluster">' +
          renderMiniSpark(clusterSamples, state.data.overall !== 'operational') +
          '<div class="proc-meta">' +
            '<div class="proc-top">' +
              '<span class="proc-name-wrap"><span class="led ' + (state.data.overall === 'operational' ? '' : state.data.overall === 'degraded' ? 'warn' : 'err') + '"></span><span class="proc-name">Cluster Overview</span></span>' +
              '<span class="proc-ms">' + esc(clusterMs) + '</span>' +
            '</div>' +
            '<div class="proc-sub"><span class="proc-host">All ' + state.data.services.length + ' services (p50)</span><span class="proc-up">' + esc(clusterUp) + '</span></div>' +
          '</div></button>';

        for (var i = 0; i < state.data.services.length; i++) {
          var s = state.data.services[i];
          var sSamples = mergedSamplesFor(s.id);
          var lastMs = sSamples.length ? sSamples[sSamples.length - 1][1] : s.latencyMs;
          var ledCls = s.status === 'operational' ? '' : s.status === 'degraded' ? 'warn' : s.status === 'outage' ? 'err' : 'init';
          var host = (s.url || '').replace(/^https?:\\/\\//, '');
          var upTxt = s.uptime24h != null ? s.uptime24h + '%' : '—';
          html += '<button type="button" class="proc-item ' + (state.selectedId === s.id ? 'is-selected' : '') + '" data-id="' + esc(s.id) + '">' +
            renderMiniSpark(sSamples, s.status !== 'operational') +
            '<div class="proc-meta">' +
              '<div class="proc-top">' +
                '<span class="proc-name-wrap"><span class="led ' + ledCls + '"></span><span class="proc-name">' + esc(s.name) + '</span></span>' +
                '<span class="proc-ms">' + (lastMs != null ? lastMs + 'ms' : '—') + '</span>' +
              '</div>' +
              '<div class="proc-sub"><span class="proc-host">' + esc(host) + '</span><span class="proc-up">' + esc(upTxt) + '</span></div>' +
            '</div></button>';
        }
        list.innerHTML = html;

        var items = list.querySelectorAll('.proc-item');
        for (var j = 0; j < items.length; j++) {
          items[j].addEventListener('click', function () {
            state.selectedId = this.getAttribute('data-id');
            if (state.activeTab !== 'scope') state.activeTab = 'scope';
            syncTabButtons();
            renderAll();
          });
        }
      }

      function buildOscilloscopeSvg(samples, stats) {
        var W = 760, H = 215;
        var padL = 46, padR = 16, padT = 18, padB = 28;
        var plotW = W - padL - padR;
        var plotH = H - padT - padB;

        var vals = samples.map(function (p) { return p[1]; });
        var rawMax = vals.length ? Math.max.apply(null, vals) : 200;
        var yMax = Math.max(100, Math.ceil((rawMax * 1.22) / 50) * 50);

        function xOf(idx, len) {
          if (len <= 1) return padL + plotW / 2;
          return padL + (idx / (len - 1)) * plotW;
        }
        function yOf(val) {
          var clamped = Math.max(0, Math.min(yMax, val));
          return padT + plotH - (clamped / yMax) * plotH;
        }

        // Gridlines (4 horizontal, 6 vertical)
        var grid = '';
        for (var g = 0; g <= 4; g++) {
          var gv = Math.round((yMax / 4) * g);
          var gy = yOf(gv);
          grid += '<line x1="' + padL + '" y1="' + gy.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + gy.toFixed(1) + '" stroke="var(--screen-grid)" stroke-width="1"/>';
          grid += '<text x="' + (padL - 8) + '" y="' + (gy + 3.5).toFixed(1) + '" text-anchor="end" fill="var(--muted)" font-family="JetBrains Mono,monospace" font-size="10">' + gv + 'ms</text>';
        }
        for (var vx = 0; vx <= 6; vx++) {
          var gx = padL + (plotW / 6) * vx;
          grid += '<line x1="' + gx.toFixed(1) + '" y1="' + padT + '" x2="' + gx.toFixed(1) + '" y2="' + (padT + plotH) + '" stroke="var(--screen-grid)" stroke-width="1" stroke-dasharray="3 3"/>';
        }

        // Reference guide lines for p50 and p95
        var guides = '';
        if (stats.p50Ms != null) {
          var y50 = yOf(stats.p50Ms);
          guides += '<line x1="' + padL + '" y1="' + y50.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y50.toFixed(1) + '" stroke="var(--chart-p50)" stroke-width="1.2" stroke-dasharray="5 4" stroke-opacity="0.75"/>';
          guides += '<text x="' + (W - padR - 4) + '" y="' + (y50 - 4).toFixed(1) + '" text-anchor="end" fill="var(--chart-p50)" font-family="JetBrains Mono,monospace" font-size="9.5" font-weight="700">p50 ' + stats.p50Ms + 'ms</text>';
        }
        if (stats.p95Ms != null && stats.p95Ms !== stats.p50Ms) {
          var y95 = yOf(stats.p95Ms);
          guides += '<line x1="' + padL + '" y1="' + y95.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y95.toFixed(1) + '" stroke="var(--chart-p95)" stroke-width="1.2" stroke-dasharray="4 4" stroke-opacity="0.8"/>';
          guides += '<text x="' + (padL + 6) + '" y="' + (y95 - 4).toFixed(1) + '" text-anchor="start" fill="var(--chart-p95)" font-family="JetBrains Mono,monospace" font-size="9.5" font-weight="700">p95 ' + stats.p95Ms + 'ms</text>';
        }

        // Series curve + spike markers
        var curve = '';
        var spikesSvg = '';
        var xLabels = '';
        var coords = [];

        for (var i = 0; i < samples.length; i++) {
          var pt = samples[i];
          var cx = xOf(i, samples.length);
          var cy = yOf(pt[1]);
          coords.push({ x: cx, y: cy, ts: pt[0], ms: pt[1], code: pt[2], peak: pt[3] });
          var isSpike = pt[1] >= (stats.spikeThresholdMs || 600);
          var isErr = pt[2] === 0 || pt[2] >= 400;
          if (isErr || isSpike || samples.length <= 12) {
            var dotColor = isErr ? 'var(--err)' : isSpike ? 'var(--warn)' : 'var(--chart-line)';
            spikesSvg += '<circle cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="' + (isSpike || isErr ? '4.5' : '3') + '" fill="' + dotColor + '" stroke="var(--screen-bg)" stroke-width="1.5"/>';
          }
        }

        if (coords.length >= 2) {
          var poly = coords.map(function (c) { return c.x.toFixed(1) + ',' + c.y.toFixed(1); }).join(' ');
          var baseY = (padT + plotH).toFixed(1);
          var area = coords[0].x.toFixed(1) + ',' + baseY + ' ' + poly + ' ' + coords[coords.length - 1].x.toFixed(1) + ',' + baseY;
          curve = '<polygon points="' + area + '" fill="url(#scopeGrad)"/>' +
                  '<polyline points="' + poly + '" fill="none" stroke="var(--chart-line)" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>';
        } else if (coords.length === 1) {
          curve = '<line x1="' + padL + '" y1="' + coords[0].y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + coords[0].y.toFixed(1) + '" stroke="var(--chart-line)" stroke-width="1.5" stroke-dasharray="4 4" stroke-opacity="0.55"/>' +
                  '<circle cx="' + coords[0].x.toFixed(1) + '" cy="' + coords[0].y.toFixed(1) + '" r="5" fill="var(--chart-line)" stroke="var(--screen-bg)" stroke-width="2"/>';
        } else {
          curve = '<text x="' + (W / 2) + '" y="' + (H / 2) + '" text-anchor="middle" fill="var(--muted)" font-family="JetBrains Mono,monospace" font-size="12">Waiting for first edge probe — click "Probe Now" or "Live 5s"</text>';
        }

        // X axis time ticks
        if (coords.length > 0) {
          var indices = coords.length === 1 ? [0] : [0, Math.floor((coords.length - 1) / 2), coords.length - 1];
          for (var k = 0; k < indices.length; k++) {
            var ci = coords[indices[k]];
            var anchor = k === 0 ? 'start' : k === indices.length - 1 ? 'end' : 'middle';
            xLabels += '<text x="' + ci.x.toFixed(1) + '" y="' + (H - 6) + '" text-anchor="' + anchor + '" fill="var(--muted)" font-family="JetBrains Mono,monospace" font-size="10">' + fmtShortTime(ci.ts) + ' UTC</text>';
          }
        }

        var svg = '<svg id="main-scope-svg" class="scope-svg" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' +
          '<defs><linearGradient id="scopeGrad" x1="0" y1="0" x2="0" y2="1">' +
            '<stop offset="0%" stop-color="var(--chart-fill-top)"/>' +
            '<stop offset="100%" stop-color="var(--chart-fill-bot)"/>' +
          '</linearGradient></defs>' +
          grid + guides + curve + spikesSvg +
          '<line id="scope-crosshair" x1="0" y1="' + padT + '" x2="0" y2="' + (padT + plotH) + '" stroke="var(--accent)" stroke-width="1.2" stroke-dasharray="3 3" visibility="hidden"/>' +
          '<circle id="scope-focus-dot" cx="0" cy="0" r="5" fill="var(--accent)" stroke="var(--screen-bg)" stroke-width="2" visibility="hidden"/>' +
          xLabels +
          '<rect id="scope-hit" x="' + padL + '" y="' + padT + '" width="' + plotW + '" height="' + plotH + '" fill="transparent" style="cursor:crosshair;"/>' +
        '</svg>';

        return { svg: svg, coords: coords };
      }

      function attachScopeInteractivity(coords, stats) {
        var svg = document.getElementById('main-scope-svg');
        var hit = document.getElementById('scope-hit');
        var cross = document.getElementById('scope-crosshair');
        var dot = document.getElementById('scope-focus-dot');
        var tip = document.getElementById('scope-tooltip');
        if (!svg || !hit || !coords.length) return;

        hit.addEventListener('mousemove', function (e) {
          var rect = svg.getBoundingClientRect();
          var relX = ((e.clientX - rect.left) / rect.width) * 760;
          var best = coords[0];
          var bestDist = Math.abs(coords[0].x - relX);
          for (var i = 1; i < coords.length; i++) {
            var d = Math.abs(coords[i].x - relX);
            if (d < bestDist) { bestDist = d; best = coords[i]; }
          }
          cross.setAttribute('x1', best.x.toFixed(1));
          cross.setAttribute('x2', best.x.toFixed(1));
          cross.setAttribute('visibility', 'visible');
          dot.setAttribute('cx', best.x.toFixed(1));
          dot.setAttribute('cy', best.y.toFixed(1));
          dot.setAttribute('visibility', 'visible');

          var isSpike = best.ms >= (stats.spikeThresholdMs || 600);
          var badge = best.code === 0 ? 'TIMEOUT' : ('HTTP ' + best.code);
          tip.innerHTML =
            '<strong>' + best.ms + ' ms</strong> · ' + badge + (isSpike ? ' · <span style="color:var(--warn)">SPIKE</span>' : '') +
            '<br/><span style="color:var(--muted)">' + fmtTime(best.ts) + '</span>';
          tip.classList.add('is-visible');

          var tipX = (best.x / 760) * rect.width;
          var left = tipX > rect.width * 0.65 ? Math.max(8, tipX - 180) : Math.min(rect.width - 170, tipX + 14);
          tip.style.left = left + 'px';
          tip.style.top = '18px';
        });

        hit.addEventListener('mouseleave', function () {
          cross.setAttribute('visibility', 'hidden');
          dot.setAttribute('visibility', 'hidden');
          tip.classList.remove('is-visible');
        });
      }

      function formatOriginMeta(svc) {
        if (!svc) {
          return {
            val: 'Cloudflare Edge · Zero-SPOF',
            sub: 'Independent worker probes + Telegram transition alerts'
          };
        }
        var m = svc.meta;
        if (m) {
          if (m.rows_total != null) {
            return {
              val: 'DuckDB ' + m.duckdb_probe_ms + 'ms · AUC ' + m.model_roc_auc,
              sub: Number(m.rows_total).toLocaleString() + ' rows · ' + m.parquet_partitions + ' Parquet partitions'
            };
          }
          if (m.database) {
            return {
              val: m.database + ' · ' + (m.socketio_async_mode || 'ws'),
              sub: (m.conversations || 0) + ' convos · ' + (m.messages || 0) + ' msgs · v' + (m.version || '1.0')
            };
          }
          if (m.version) {
            return {
              val: (m.service || svc.id) + ' v' + m.version,
              sub: svc.tier + ' · ' + svc.role
            };
          }
        }
        return {
          val: svc.tier,
          sub: svc.role + ' · HTTP ' + (svc.httpStatus || 200)
        };
      }

      function renderScopeView() {
        var isCluster = state.selectedId === 'cluster';
        var svc = isCluster ? null : state.data.services.find(function (x) { return x.id === state.selectedId; });
        var samples = mergedSamplesFor(state.selectedId);
        var baseStats = isCluster ? state.data.cluster : (svc ? svc.stats : {});
        var stats = computeWindowStats(samples, baseStats);

        var title = isCluster ? 'Cluster Overview — All 6 Production Services' : svc.name;
        var host = isCluster ? 'edmarod.com ecosystem (Cloudflare Edge + Coolify VPS)' : svc.url;
        var status = isCluster ? state.data.overall : svc.status;
        var badgeCls = status === 'operational' ? '' : status === 'degraded' ? 'warn' : 'err';
        var badgeLabel = isCluster
          ? (state.data.cluster.operational + '/' + state.data.cluster.total + ' Operational')
          : ((svc.httpStatus ? 'HTTP ' + svc.httpStatus + ' · ' : '') + (status === 'operational' ? 'Operational' : status.toUpperCase()));

        var scope = buildOscilloscopeSvg(samples, stats);

        // Build 48-tick uptime bar
        var tickStr = '';
        var upPct = '—';
        if (isCluster) {
          var merged = [];
          for (var t = 0; t < 48; t++) {
            var anyDown = false, anyData = false;
            for (var si = 0; si < state.data.services.length; si++) {
              var rt = (state.data.services[si].recentTicks || '').padStart(48, '.').slice(-48);
              if (rt[t] === '0') { anyDown = true; anyData = true; }
              else if (rt[t] === '1') { anyData = true; }
            }
            merged.push(!anyData ? '.' : anyDown ? '0' : '1');
          }
          tickStr = merged.join('');
          upPct = state.data.cluster.uptimeAvg24h != null ? state.data.cluster.uptimeAvg24h + '%' : '—';
        } else {
          tickStr = (svc.recentTicks || '').padStart(48, '.').slice(-48);
          upPct = svc.uptime24h != null ? svc.uptime24h + '%' : '—';
        }

        var ticksHtml = '';
        for (var ti = 0; ti < tickStr.length; ti++) {
          var ch = tickStr[ti];
          var minsAgo = (47 - ti) * 5;
          var cls = ch === '1' ? 'ok' : ch === '0' ? 'err' : '';
          var lbl = ch === '1' ? 'Operational' : ch === '0' ? 'Outage / Degraded' : 'No probe recorded';
          var when = minsAgo === 0 ? 'Latest cron tick' : ('~' + minsAgo + 'm ago');
          ticksHtml += '<span class="tick ' + cls + '" title="' + esc(when + ' · ' + lbl) + '"></span>';
        }

        var deltaStr = (stats.currentMs != null && stats.p50Ms != null)
          ? ((stats.currentMs - stats.p50Ms >= 0 ? '+' : '') + (stats.currentMs - stats.p50Ms) + 'ms vs p50')
          : 'Live edge probe';
        var checks24 = isCluster ? (state.data.cluster.totalChecks24h || 0) : (svc.stats.checks24h || 0);
        var originInfo = formatOriginMeta(svc);

        // Service latency comparison bars
        var maxPeakAll = Math.max(120, Math.max.apply(null, state.data.services.map(function (x) {
          var xs = computeWindowStats(mergedSamplesFor(x.id), x.stats);
          return Math.max(xs.peakMs || 0, xs.currentMs || 0, x.latencyMs || 0);
        })));

        var cmpHtml = '';
        for (var ci = 0; ci < state.data.services.length; ci++) {
          var cs = state.data.services[ci];
          var cWin = computeWindowStats(mergedSamplesFor(cs.id), cs.stats);
          var cur = cWin.currentMs != null ? cWin.currentMs : (cs.latencyMs || 0);
          var pk = Math.max(cur, cWin.peakMs || cur);
          var curPct = Math.min(100, Math.round((cur / maxPeakAll) * 100));
          var pkPct = Math.min(100, Math.round((pk / maxPeakAll) * 100));
          cmpHtml += '<div class="cmp-row" data-pick="' + esc(cs.id) + '" title="Current: ' + cur + 'ms · Peak: ' + pk + 'ms">' +
            '<span class="cmp-name">' + esc(cs.name) + '</span>' +
            '<div class="cmp-track">' +
              '<div class="cmp-fill-peak" style="width:' + pkPct + '%"></div>' +
              '<div class="cmp-fill-cur" style="width:' + curPct + '%"></div>' +
            '</div>' +
            '<span class="cmp-val">' + (cur ? cur + 'ms' : '—') + '</span>' +
          '</div>';
        }

        // Real Spike & Event Log
        var allEvents = state.sessionEvents.concat(state.data.events || []);
        var filteredEvents = isCluster
          ? allEvents
          : allEvents.filter(function (ev) { return ev.serviceId === svc.id; });
        var eventsHtml = '';
        if (!filteredEvents.length) {
          eventsHtml = '<div class="empty-log"><strong>✓ 0 Outages · 0 Latency Spikes</strong>All automated edge probes within normal threshold (' + (stats.spikeThresholdMs || 600) + 'ms). Click "Probe Now" to log a live edge check.</div>';
        } else {
          eventsHtml = '<ul class="event-list">' + filteredEvents.slice(0, 12).map(function (ev) {
            var tagCls = ev.type === 'ALERT' ? 'alert' : ev.type === 'SPIKE' ? 'spike' : 'ok';
            return '<li class="event-item">' +
              '<span class="ev-tag ' + tagCls + '">' + esc(ev.type || 'PROBE') + '</span>' +
              '<div class="ev-body">' +
                '<div class="ev-top"><span>' + esc(ev.serviceName || ev.serviceId) + '</span><span class="ev-ts">' + esc(fmtShortTime(ev.ts)) + ' UTC</span></div>' +
                '<div class="ev-msg">' + esc(ev.message) + '</div>' +
              '</div></li>';
          }).join('') + '</ul>';
        }

        return '<div class="stage-head">' +
            '<div>' +
              '<div class="stage-title-row"><h1>' + esc(title) + '</h1><span class="http-badge ' + badgeCls + '">' + esc(badgeLabel) + '</span></div>' +
              '<div class="stage-sub">' +
                (isCluster ? '<span>' + esc(host) + '</span>' : '<a href="' + esc(svc.url) + '" target="_blank" rel="noopener">' + esc(host) + ' ↗</a><span class="sep">·</span><span>' + esc(svc.tier) + '</span>') +
              '</div>' +
            '</div>' +
            '<div class="stage-right-meta"><span>LAST EDGE SYNC</span><strong>' + esc(fmtIso(isCluster ? state.data.updatedAt : (svc.checkedAt || state.data.updatedAt))) + '</strong></div>' +
          '</div>' +

          '<div class="scope-card">' +
            '<div class="scope-head">' +
              '<span class="scope-label">EDGE LATENCY OSCILLOSCOPE · ' + (state.liveMode ? 'LIVE 5s STREAM' : 'ROLLING PROBE WINDOW (' + samples.length + ' pts)') + '</span>' +
              '<div class="scope-legend">' +
                '<span><i class="lg-line" style="background:var(--chart-line)"></i>Latency</span>' +
                '<span><i class="lg-dash" style="border-color:var(--chart-p50)"></i>p50</span>' +
                '<span><i class="lg-dash" style="border-color:var(--chart-p95)"></i>p95</span>' +
                '<span><i class="lg-dot" style="background:var(--warn)"></i>Spike (&ge;' + (stats.spikeThresholdMs || 600) + 'ms)</span>' +
              '</div>' +
            '</div>' +
            '<div class="scope-canvas-wrap">' +
              scope.svg +
              '<div id="scope-tooltip" class="scope-tooltip"></div>' +
            '</div>' +
            '<div class="scope-foot">' +
              '<span>Hover trace to inspect exact timestamp, latency &amp; HTTP code</span>' +
              '<span>Min ' + (stats.minMs != null ? stats.minMs + 'ms' : '—') + ' · Avg ' + (stats.avgMs != null ? stats.avgMs + 'ms' : '—') + ' · Peak ' + (stats.peakMs != null ? stats.peakMs + 'ms' : '—') + '</span>' +
            '</div>' +
          '</div>' +

          '<div class="uptime-strip">' +
            '<div class="uptime-top"><span>24H UPTIME TELEMETRY · LAST 48 CRON TICKS (4H WINDOW)</span><strong>' + esc(upPct) + ' uptime</strong></div>' +
            '<div class="ticks-row">' + ticksHtml + '</div>' +
            '<div class="uptime-bottom"><span>4h ago</span><span>' + checks24 + ' total probes recorded in 24h</span><span>Now</span></div>' +
          '</div>' +

          '<div class="spec-grid">' +
            '<div class="spec-card"><div class="spec-k">Current Latency</div><div class="spec-v">' + (stats.currentMs != null ? stats.currentMs + 'ms' : '—') + '</div><div class="spec-sub">' + esc(deltaStr) + '</div></div>' +
            '<div class="spec-card"><div class="spec-k">Median (p50)</div><div class="spec-v">' + (stats.p50Ms != null ? stats.p50Ms + 'ms' : '—') + '</div><div class="spec-sub">Typical edge round-trip</div></div>' +
            '<div class="spec-card"><div class="spec-k">95th Percentile (p95)</div><div class="spec-v">' + (stats.p95Ms != null ? stats.p95Ms + 'ms' : '—') + '</div><div class="spec-sub">Tail latency boundary</div></div>' +
            '<div class="spec-card"><div class="spec-k">Peak Latency &amp; Spikes</div><div class="spec-v">' + (stats.peakMs != null ? stats.peakMs + 'ms' : '—') + '<span class="spec-tag ' + (stats.spikeCount > 0 ? 'warn' : '') + '">' + (stats.spikeCount || 0) + ' spikes</span></div><div class="spec-sub">Threshold &ge; ' + (stats.spikeThresholdMs || 600) + 'ms</div></div>' +
            '<div class="spec-card"><div class="spec-k">Probes &amp; HTTP Mix</div><div class="spec-v">' + (stats.http2xx || 0) + ' <span class="spec-tag">2xx</span></div><div class="spec-sub">' + (stats.http4xx || 0) + ' 4xx · ' + (stats.http5xx || 0) + ' 5xx · ' + (stats.timeouts || 0) + ' timeouts</div></div>' +
            '<div class="spec-card"><div class="spec-k">Origin Telemetry</div><div class="spec-v sm">' + esc(originInfo.val) + '</div><div class="spec-sub">' + esc(originInfo.sub) + '</div></div>' +
          '</div>' +

          '<div class="dual-grid">' +
            '<div class="sub-panel">' +
              '<div class="sub-panel-head"><h2>Latency vs Peak by Service</h2><span>Green = current · Amber = peak</span></div>' +
              '<div class="sub-panel-body">' + cmpHtml + '</div>' +
            '</div>' +
            '<div class="sub-panel">' +
              '<div class="sub-panel-head"><h2>Real Spike &amp; Probe Event Log</h2><span>Authentic KV + live session</span></div>' +
              '<div class="sub-panel-body">' + eventsHtml + '</div>' +
            '</div>' +
          '</div>';
      }

      function renderMatrixView() {
        var rows = state.data.services.map(function (s) {
          var w = computeWindowStats(mergedSamplesFor(s.id), s.stats);
          var ledCls = s.status === 'operational' ? '' : s.status === 'degraded' ? 'warn' : 'err';
          return '<tr>' +
            '<td><div style="display:flex;align-items:center;gap:8px;"><span class="led ' + ledCls + '"></span><div><strong>' + esc(s.name) + '</strong><div class="mono" style="font-size:11px;color:var(--muted)">' + esc(s.url.replace(/^https?:\\/\\//, '')) + '</div></div></div></td>' +
            '<td class="mono">' + (s.httpStatus ? 'HTTP ' + s.httpStatus : '—') + '</td>' +
            '<td class="mono"><strong>' + (w.currentMs != null ? w.currentMs + 'ms' : '—') + '</strong></td>' +
            '<td class="mono">' + (w.p50Ms != null ? w.p50Ms + 'ms' : '—') + ' / ' + (w.p95Ms != null ? w.p95Ms + 'ms' : '—') + '</td>' +
            '<td class="mono" style="color:' + (w.spikeCount > 0 ? 'var(--warn)' : 'var(--ink)') + '">' + (w.peakMs != null ? w.peakMs + 'ms' : '—') + ' (' + (w.spikeCount || 0) + ')</td>' +
            '<td class="mono" style="color:var(--ok);font-weight:700">' + (s.uptime24h != null ? s.uptime24h + '%' : '—') + '</td>' +
            '<td><button type="button" class="ctrl-btn" data-inspect="' + esc(s.id) + '">Inspect →</button></td>' +
          '</tr>';
        }).join('');

        return '<div class="stage-head"><div><div class="stage-title-row"><h1>All Monitored Services Matrix</h1></div><div class="stage-sub"><span>6 real production endpoints monitored from Cloudflare Edge</span></div></div></div>' +
          '<div class="scope-card matrix-table-wrap"><table class="matrix-table">' +
            '<thead><tr><th>Service</th><th>HTTP</th><th>Current</th><th>p50 / p95</th><th>Peak (Spikes)</th><th>24h Uptime</th><th>Monitor</th></tr></thead>' +
            '<tbody>' + rows + '</tbody>' +
          '</table></div>';
      }

      function highlightJson(str) {
        return esc(str)
          .replace(/(&quot;[^&]+?&quot;)(\\s*:)/g, '<span class="ck">$1</span>$2')
          .replace(/:\\s*(&quot;[^&]*?&quot;)/g, ': <span class="cs">$1</span>')
          .replace(/:\\s*(-?\\d+(?:\\.\\d+)?)/g, ': <span class="cn">$1</span>');
      }

      function renderApiView() {
        var compactPayload = {
          overall: state.data.overall,
          updatedAt: state.data.updatedAt,
          cluster: {
            operational: state.data.cluster.operational,
            total: state.data.cluster.total,
            uptimeAvg24h: state.data.cluster.uptimeAvg24h,
            p50Ms: state.data.cluster.p50Ms,
            p95Ms: state.data.cluster.p95Ms,
            peakMs: state.data.cluster.peakMs,
            totalChecks24h: state.data.cluster.totalChecks24h
          },
          services: state.data.services.map(function (s) {
            return {
              id: s.id,
              name: s.name,
              url: s.url,
              status: s.status,
              httpStatus: s.httpStatus,
              latencyMs: s.latencyMs,
              uptime24h: s.uptime24h,
              p50Ms: s.stats.p50Ms,
              p95Ms: s.stats.p95Ms,
              peakMs: s.stats.peakMs
            };
          })
        };
        var rawJson = JSON.stringify(compactPayload, null, 2);
        var curlCmd = '# Fetch cached KV telemetry (updated every 5m)\\ncurl -s https://status.edmarod.com/api/status | jq .\\n\\n# Trigger a real-time on-demand edge probe (0 KV writes)\\ncurl -s https://status.edmarod.com/api/ping | jq .';

        var content = state.apiSubTab === 'curl' ? esc(curlCmd) : highlightJson(rawJson);
        return '<div class="stage-head"><div><div class="stage-title-row"><h1>Public Telemetry API &amp; cURL</h1></div><div class="stage-sub"><span>Unauthenticated read-only JSON telemetry from Cloudflare Workers Edge</span></div></div></div>' +
          '<div class="code-console">' +
            '<div class="code-bar">' +
              '<div style="display:flex;align-items:center;gap:8px;">' +
                '<button type="button" class="tab-btn ' + (state.apiSubTab === 'json' ? 'is-active' : '') + '" data-apisub="json">GET /api/status</button>' +
                '<button type="button" class="tab-btn ' + (state.apiSubTab === 'curl' ? 'is-active' : '') + '" data-apisub="curl">cURL Examples</button>' +
              '</div>' +
              '<button type="button" id="btn-copy-code" class="ctrl-btn">Copy</button>' +
            '</div>' +
            '<pre id="api-code-pre" class="code-pre">' + content + '</pre>' +
          '</div>';
      }

      function renderStage() {
        var stage = document.getElementById('monitor-stage');
        if (state.activeTab === 'scope') {
          stage.innerHTML = renderScopeView();
          var samples = mergedSamplesFor(state.selectedId);
          var isCluster = state.selectedId === 'cluster';
          var svc = isCluster ? null : state.data.services.find(function (x) { return x.id === state.selectedId; });
          var stats = computeWindowStats(samples, isCluster ? state.data.cluster : (svc ? svc.stats : {}));
          var built = buildOscilloscopeSvg(samples, stats);
          attachScopeInteractivity(built.coords, stats);

          var pickers = stage.querySelectorAll('[data-pick]');
          for (var i = 0; i < pickers.length; i++) {
            pickers[i].addEventListener('click', function () {
              state.selectedId = this.getAttribute('data-pick');
              renderAll();
            });
          }
        } else if (state.activeTab === 'matrix') {
          stage.innerHTML = renderMatrixView();
          var btns = stage.querySelectorAll('[data-inspect]');
          for (var j = 0; j < btns.length; j++) {
            btns[j].addEventListener('click', function () {
              state.selectedId = this.getAttribute('data-inspect');
              state.activeTab = 'scope';
              syncTabButtons();
              renderAll();
            });
          }
        } else {
          stage.innerHTML = renderApiView();
          var subBtns = stage.querySelectorAll('[data-apisub]');
          for (var k = 0; k < subBtns.length; k++) {
            subBtns[k].addEventListener('click', function () {
              state.apiSubTab = this.getAttribute('data-apisub');
              renderStage();
            });
          }
          var copyBtn = document.getElementById('btn-copy-code');
          var pre = document.getElementById('api-code-pre');
          if (copyBtn && pre) {
            copyBtn.addEventListener('click', function () {
              if (navigator.clipboard) {
                navigator.clipboard.writeText(pre.textContent || '').then(function () {
                  copyBtn.textContent = 'Copied!';
                  setTimeout(function () { copyBtn.textContent = 'Copy'; }, 1500);
                });
              }
            });
          }
        }
      }

      function syncTabButtons() {
        var tabs = document.querySelectorAll('[data-tab]');
        for (var i = 0; i < tabs.length; i++) {
          tabs[i].classList.toggle('is-active', tabs[i].getAttribute('data-tab') === state.activeTab);
        }
      }

      function renderAll() {
        renderHeaderPill();
        renderSidebar();
        renderStage();
      }

      async function fetchStatusSnapshot() {
        try {
          var res = await fetch('/api/status', { cache: 'no-store' });
          if (!res.ok) return;
          state.data = await res.json();
          renderAll();
        } catch (e) {}
      }

      async function runLiveProbe(silent) {
        if (state.probing) return;
        state.probing = true;
        var btn = document.getElementById('btn-probe');
        var lbl = document.getElementById('probe-label');
        if (!silent && btn && lbl) {
          btn.disabled = true;
          lbl.textContent = 'Probing...';
        }
        try {
          var res = await fetch('/api/ping', { cache: 'no-store' });
          if (res.ok) {
            var payload = await res.json();
            var ts = payload.epochSec || Math.floor(Date.now() / 1000);
            var vals = [];
            var worstCode = 200;
            for (var i = 0; i < payload.results.length; i++) {
              var r = payload.results[i];
              if (!state.sessionProbes[r.id]) state.sessionProbes[r.id] = [];
              state.sessionProbes[r.id].push([ts, r.latencyMs, r.httpStatus]);
              if (state.sessionProbes[r.id].length > 96) state.sessionProbes[r.id].shift();
              vals.push(r.latencyMs);
              if (r.httpStatus === 0 || r.httpStatus >= 400) worstCode = r.httpStatus;

              var targetSvc = state.data.services.find(function (x) { return x.id === r.id; });
              if (targetSvc) {
                targetSvc.latencyMs = r.latencyMs;
                targetSvc.httpStatus = r.httpStatus;
                targetSvc.status = r.status;
                targetSvc.checkedAt = r.checkedAt;
                if (r.meta) targetSvc.meta = r.meta;
              }
            }
            if (vals.length) {
              var med = percentile(vals, 50);
              var pk = Math.max.apply(null, vals);
              if (!state.sessionProbes.cluster) state.sessionProbes.cluster = [];
              state.sessionProbes.cluster.push([ts, med, worstCode, pk]);
              if (state.sessionProbes.cluster.length > 96) state.sessionProbes.cluster.shift();
              state.data.updatedAt = payload.checkedAt || new Date().toISOString();
              var okNow = state.data.services.filter(function (x) { return x.status === 'operational'; }).length;
              var outNow = state.data.services.filter(function (x) { return x.status === 'outage'; }).length;
              state.data.cluster.operational = okNow;
              state.data.cluster.total = state.data.services.length;
              state.data.overall = okNow === state.data.services.length ? 'operational' : (outNow === state.data.services.length ? 'major_outage' : 'degraded');

              if (!silent) {
                state.sessionEvents.unshift({
                  type: worstCode >= 400 || worstCode === 0 ? 'ALERT' : 'PROBE',
                  serviceId: 'cluster',
                  serviceName: 'Live Edge Probe (' + vals.length + ' services)',
                  ts: ts,
                  message: 'Median ' + med + 'ms · Peak ' + pk + 'ms · All endpoints queried directly from Cloudflare Edge'
                });
                state.sessionEvents = state.sessionEvents.slice(0, 15);
              }
            }
            renderAll();
          }
        } catch (e) {}
        state.probing = false;
        if (btn && lbl) {
          btn.disabled = false;
          lbl.textContent = 'Probe Now';
        }
      }

      // Wire topbar controls
      var tabBtns = document.querySelectorAll('[data-tab]');
      for (var t = 0; t < tabBtns.length; t++) {
        tabBtns[t].addEventListener('click', function () {
          state.activeTab = this.getAttribute('data-tab');
          syncTabButtons();
          renderStage();
        });
      }

      document.getElementById('btn-probe').addEventListener('click', function () {
        runLiveProbe(false);
      });

      document.getElementById('btn-live').addEventListener('click', function () {
        state.liveMode = !state.liveMode;
        var btn = document.getElementById('btn-live');
        var lbl = document.getElementById('live-label');
        btn.classList.toggle('is-live', state.liveMode);
        lbl.textContent = state.liveMode ? 'Live 5s: ON' : 'Live 5s: OFF';
        if (state.liveMode) {
          runLiveProbe(false);
          state.liveTimer = setInterval(function () { runLiveProbe(true); }, 5000);
        } else if (state.liveTimer) {
          clearInterval(state.liveTimer);
          state.liveTimer = null;
        }
        renderStage();
      });

      function syncThemeLabel() {
        var cur = document.documentElement.getAttribute('data-theme') || 'light';
        document.getElementById('theme-label').textContent = cur === 'dark' ? '☀ Light' : '☾ Dark';
      }
      document.getElementById('btn-theme').addEventListener('click', function () {
        var cur = document.documentElement.getAttribute('data-theme') || 'light';
        var next = cur === 'dark' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', next);
        try { localStorage.setItem('edmarod-status-theme', next); } catch (e) {}
        syncThemeLabel();
      });
      syncThemeLabel();

      // Smooth 60s background sync without full page reload
      setInterval(function () {
        state.countdown -= 1;
        if (state.countdown <= 0) {
          state.countdown = 60;
          if (!state.liveMode) fetchStatusSnapshot();
        }
        var el = document.getElementById('sync-countdown');
        if (el) {
          el.textContent = state.liveMode ? 'Streaming 5s' : ('Sync in ' + state.countdown + 's');
        }
      }, 1000);

      renderAll();

      // Hydrate live edge probe once on boot if KV lacks multi-point samples or origin metadata
      var needsWarm = state.data.services.some(function (s) {
        return s.status === 'initializing' || !s.samples || s.samples.length < 2 || (s.id === 'data-platform' && !s.meta);
      });
      if (needsWarm) {
        runLiveProbe(true);
      }
    })();
  </script>
</body>
</html>`;
}

export default {
  async scheduled(_event, env) {
    const previousRaw = await env.STATUS_KV.get(KV_KEY);
    const previous = previousRaw ? JSON.parse(previousRaw) : { services: [], events: [] };
    const prevById = Object.fromEntries((previous.services || []).map((s) => [s.id, s]));
    const events = Array.isArray(previous.events) ? previous.events.slice(0, MAX_EVENTS) : [];

    const results = await Promise.all(SERVICES.map((svc) => checkService(svc, prevById[svc.id])));
    const nowSec = Math.floor(Date.now() / 1000);

    for (const current of results) {
      const prev = prevById[current.id];
      if (prev && prev.enabled !== false && prev.status !== current.status) {
        const type = current.status === "operational" ? "RECOVERED" : "ALERT";
        events.unshift({
          type,
          serviceId: current.id,
          serviceName: current.name,
          ts: nowSec,
          message: `${prev.status} -> ${current.status} (HTTP ${current.httpStatus}, ${current.latencyMs}ms)`,
        });
        await notifyTelegram(
          env,
          `[${type}] ${current.name}: ${prev.status} -> ${current.status} (HTTP ${current.httpStatus}, ${current.latencyMs} ms)`
        );
      } else {
        const stats = computeServiceStats(current).stats;
        if (stats.sampleCount >= 4 && current.latencyMs >= stats.spikeThresholdMs) {
          events.unshift({
            type: "SPIKE",
            serviceId: current.id,
            serviceName: current.name,
            ts: nowSec,
            message: `Latency spike ${current.latencyMs}ms (p50 ${stats.p50Ms}ms · HTTP ${current.httpStatus})`,
          });
        }
      }
    }

    const payload = {
      overall: computeOverall(results),
      updatedAt: new Date().toISOString(),
      services: results,
      events: events.slice(0, MAX_EVENTS),
    };

    await env.STATUS_KV.put(KV_KEY, JSON.stringify(payload));
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({ status: "ok", service: "edmarod-status-monitor", version: "2.0.0" });
    }

    if (url.pathname === "/api/ping") {
      const idFilter = url.searchParams.get("id");
      const targets = idFilter && SERVICE_MAP[idFilter] ? [SERVICE_MAP[idFilter]] : SERVICES;
      const checkedAt = new Date().toISOString();
      const epochSec = Math.floor(Date.now() / 1000);
      const probed = await Promise.all(
        targets.map(async (svc) => {
          const r = await probeEndpoint(svc);
          return {
            id: svc.id,
            name: svc.name,
            status: r.status,
            httpStatus: r.httpStatus,
            latencyMs: r.latencyMs,
            meta: r.meta,
            checkedAt: r.checkedAt,
          };
        })
      );
      return new Response(JSON.stringify({ checkedAt, epochSec, results: probed }), {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "public, max-age=3",
        },
      });
    }

    if (url.pathname === "/api/status") {
      const stored = await env.STATUS_KV.get(KV_KEY);
      const data = sanitizePublicPayload(stored ? JSON.parse(stored) : { overall: "initializing", updatedAt: null, services: [], events: [] });
      return new Response(JSON.stringify(data), {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "public, max-age=15",
        },
      });
    }

    if (url.pathname === "/") {
      const stored = await env.STATUS_KV.get(KV_KEY);
      const data = sanitizePublicPayload(stored ? JSON.parse(stored) : { overall: "initializing", updatedAt: null, services: [], events: [] });
      return new Response(renderStatusHtml(data), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=15",
        },
      });
    }

    return new Response("Not Found", { status: 404 });
  },
};
