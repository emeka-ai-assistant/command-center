#!/usr/bin/env node
'use strict';

/**
 * OpenClaw Command Center - Server
 * Lightweight Node.js HTTP server with SSE, no external dependencies
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, exec } = require('child_process');

// ─── Config ────────────────────────────────────────────────────────────────

const PORT = parseInt(process.env.PORT || '3333', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DASHBOARD_TOKEN = process.env.DASHBOARD_TOKEN || '';
const OPENCLAW_DIR = process.env.OPENCLAW_DIR || path.join(os.homedir(), '.openclaw');
const WORKSPACE_DIR = path.join(OPENCLAW_DIR, 'workspace');
const MEMORY_DIR = path.join(WORKSPACE_DIR, 'memory');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

// ─── Privacy state ─────────────────────────────────────────────────────────

let privacyMode = false;

// ─── SSE Clients ───────────────────────────────────────────────────────────

const sseClients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch (_) { sseClients.delete(res); }
  }
}

// ─── Auth middleware ────────────────────────────────────────────────────────

function checkAuth(req, res) {
  if (!DASHBOARD_TOKEN) return true;
  const authHeader = req.headers['authorization'] || '';
  const tokenParam = new URL(req.url, `http://localhost`).searchParams.get('token');
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : tokenParam;
  if (token !== DASHBOARD_TOKEN) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return false;
  }
  return true;
}

// ─── Data collectors ────────────────────────────────────────────────────────

function getSystemVitals() {
  const cpus = os.cpus();
  const loadAvg = os.loadavg();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;

  // CPU usage via /proc/stat (linux)
  let cpuPercent = null;
  try {
    const stat1 = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].split(/\s+/).slice(1).map(Number);
    const idle1 = stat1[3];
    const total1 = stat1.reduce((a, b) => a + b, 0);
    // Brief sleep then read again
    execSync('sleep 0.1');
    const stat2 = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].split(/\s+/).slice(1).map(Number);
    const idle2 = stat2[3];
    const total2 = stat2.reduce((a, b) => a + b, 0);
    const idleDiff = idle2 - idle1;
    const totalDiff = total2 - total1;
    cpuPercent = totalDiff > 0 ? Math.round((1 - idleDiff / totalDiff) * 100) : 0;
  } catch (_) {
    cpuPercent = Math.round(loadAvg[0] / cpus.length * 100);
  }

  // Disk usage
  let diskInfo = [];
  try {
    const dfOut = execSync('df -h --output=source,size,used,avail,pcent,target 2>/dev/null | tail -n +2', { encoding: 'utf8', timeout: 5000 });
    diskInfo = dfOut.trim().split('\n')
      .filter(line => !line.startsWith('tmpfs') && !line.startsWith('devtmpfs') && !line.startsWith('udev'))
      .map(line => {
        const [source, size, used, avail, pcent, target] = line.trim().split(/\s+/);
        return { source, size, used, avail, pcent: parseInt(pcent) || 0, target };
      })
      .filter(d => d.target && (d.target === '/' || d.target.startsWith('/data') || !d.target.startsWith('/sys')));
  } catch (_) {}

  // Uptime
  let uptimeStr = '';
  try {
    const up = Math.floor(os.uptime());
    const days = Math.floor(up / 86400);
    const hours = Math.floor((up % 86400) / 3600);
    const mins = Math.floor((up % 3600) / 60);
    uptimeStr = days > 0 ? `${days}d ${hours}h ${mins}m` : hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
  } catch (_) {}

  return {
    cpu: {
      percent: cpuPercent,
      cores: cpus.length,
      model: cpus[0]?.model || 'Unknown',
      loadAvg: loadAvg.map(v => Math.round(v * 100) / 100),
    },
    memory: {
      total: totalMem,
      used: usedMem,
      free: freeMem,
      percent: Math.round((usedMem / totalMem) * 100),
      totalHuman: formatBytes(totalMem),
      usedHuman: formatBytes(usedMem),
      freeHuman: formatBytes(freeMem),
    },
    disk: diskInfo,
    uptime: uptimeStr,
    hostname: os.hostname(),
    platform: `${os.platform()} ${os.release()}`,
    nodeVersion: process.version,
  };
}

function formatBytes(bytes) {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(1) + 'G';
  if (bytes >= 1e6) return (bytes / 1e6).toFixed(1) + 'M';
  return (bytes / 1e3).toFixed(1) + 'K';
}

function getSessions() {
  try {
    const sessionsFile = path.join(OPENCLAW_DIR, 'agents', 'main', 'sessions.json');
    if (!fs.existsSync(sessionsFile)) return [];
    const data = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
    return Object.entries(data).map(([key, val]) => ({
      key,
      sessionId: val.sessionId,
      updatedAt: val.updatedAt,
      age: formatAge(val.updatedAt),
    }));
  } catch (_) {
    return [];
  }
}

function getCronJobs() {
  try {
    const jobsFile = path.join(OPENCLAW_DIR, 'cron', 'jobs.json');
    if (!fs.existsSync(jobsFile)) return [];
    const data = JSON.parse(fs.readFileSync(jobsFile, 'utf8'));
    const runsDir = path.join(OPENCLAW_DIR, 'cron', 'runs');

    return (data.jobs || []).map(job => {
      // Get last run info from run file
      let lastRun = null;
      try {
        const runFile = path.join(runsDir, `${job.id}.jsonl`);
        if (fs.existsSync(runFile)) {
          const lines = fs.readFileSync(runFile, 'utf8').trim().split('\n').filter(Boolean);
          const last = lines.length > 0 ? JSON.parse(lines[lines.length - 1]) : null;
          if (last && last.action === 'finished') {
            lastRun = {
              status: last.status,
              durationMs: last.durationMs,
              summary: privacyMode ? '[hidden]' : (last.summary || '').slice(0, 200),
              model: last.model,
              usage: last.usage,
              ts: last.ts,
            };
          }
        }
      } catch (_) {}

      return {
        id: job.id,
        name: privacyMode ? maskString(job.name) : job.name,
        enabled: job.enabled,
        schedule: job.schedule,
        sessionTarget: job.sessionTarget,
        state: {
          nextRunAtMs: job.state?.nextRunAtMs,
          lastRunAtMs: job.state?.lastRunAtMs,
          lastStatus: job.state?.lastStatus,
          lastDurationMs: job.state?.lastDurationMs,
          consecutiveErrors: job.state?.consecutiveErrors || 0,
          nextRunIn: job.state?.nextRunAtMs ? formatAge(job.state.nextRunAtMs, true) : null,
          lastRunAgo: job.state?.lastRunAtMs ? formatAge(job.state.lastRunAtMs) : null,
        },
        model: job.payload?.model,
        lastRun,
      };
    });
  } catch (_) {
    return [];
  }
}

function getCosts() {
  // Parse all session JSONL files for usage/cost data
  const agentsDir = path.join(OPENCLAW_DIR, 'agents');
  const result = {
    totalCost: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheRead: 0,
    totalCacheWrite: 0,
    byAgent: {},
    byModel: {},
    recentMessages: [],
    sessionCount: 0,
  };

  try {
    const agents = fs.readdirSync(agentsDir).filter(a => {
      try { return fs.statSync(path.join(agentsDir, a)).isDirectory(); } catch (_) { return false; }
    });

    for (const agentId of agents) {
      const sessionsDir = path.join(agentsDir, agentId, 'sessions');
      if (!fs.existsSync(sessionsDir)) continue;

      const files = fs.readdirSync(sessionsDir)
        .filter(f => f.endsWith('.jsonl') && !f.includes('.deleted'))
        .map(f => ({ name: f, mtime: fs.statSync(path.join(sessionsDir, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);

      result.sessionCount += files.length;

      for (const file of files) {
        try {
          const content = fs.readFileSync(path.join(sessionsDir, file.name), 'utf8');
          const lines = content.trim().split('\n').filter(Boolean);

          for (const line of lines) {
            try {
              const obj = JSON.parse(line);
              if (obj.type === 'message' && obj.message?.usage) {
                const usage = obj.message.usage;
                const model = obj.message.model || 'unknown';
                const cost = usage.cost?.total || 0;
                const inputTokens = usage.input || 0;
                const outputTokens = usage.output || 0;
                const cacheRead = usage.cacheRead || 0;
                const cacheWrite = usage.cacheWrite || 0;

                result.totalCost += cost;
                result.totalInputTokens += inputTokens;
                result.totalOutputTokens += outputTokens;
                result.totalCacheRead += cacheRead;
                result.totalCacheWrite += cacheWrite;

                if (!result.byAgent[agentId]) {
                  result.byAgent[agentId] = { cost: 0, inputTokens: 0, outputTokens: 0 };
                }
                result.byAgent[agentId].cost += cost;
                result.byAgent[agentId].inputTokens += inputTokens;
                result.byAgent[agentId].outputTokens += outputTokens;

                if (!result.byModel[model]) {
                  result.byModel[model] = { cost: 0, inputTokens: 0, outputTokens: 0, messages: 0 };
                }
                result.byModel[model].cost += cost;
                result.byModel[model].inputTokens += inputTokens;
                result.byModel[model].outputTokens += outputTokens;
                result.byModel[model].messages++;

                // Track recent messages
                if (result.recentMessages.length < 20) {
                  result.recentMessages.push({
                    agent: agentId,
                    model,
                    cost,
                    inputTokens,
                    outputTokens,
                    timestamp: obj.timestamp,
                    role: obj.message?.role,
                  });
                }
              }
            } catch (_) {}
          }
        } catch (_) {}
      }
    }

    // Sort recent messages by timestamp desc
    result.recentMessages.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    result.recentMessages = result.recentMessages.slice(0, 10);

    // Round costs
    result.totalCost = Math.round(result.totalCost * 10000) / 10000;
    for (const k of Object.keys(result.byModel)) {
      result.byModel[k].cost = Math.round(result.byModel[k].cost * 10000) / 10000;
    }
    for (const k of Object.keys(result.byAgent)) {
      result.byAgent[k].cost = Math.round(result.byAgent[k].cost * 10000) / 10000;
    }

  } catch (_) {}

  return result;
}

function getAgentsConfig() {
  try {
    const configFile = path.join(OPENCLAW_DIR, 'openclaw.json');
    if (!fs.existsSync(configFile)) return { agents: [], models: {} };
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    return {
      agents: (config.agents?.list || []).map(a => ({
        id: a.id,
        name: a.name,
        model: a.model,
        default: a.default || false,
        emoji: a.identity?.emoji,
      })),
      defaultModel: config.agents?.defaults?.model?.primary,
      maxConcurrent: config.agents?.defaults?.maxConcurrent,
    };
  } catch (_) {
    return { agents: [], models: {} };
  }
}

function getOpenclawStatus() {
  try {
    const raw = execSync('openclaw status 2>/dev/null', { encoding: 'utf8', timeout: 10000 });
    // Parse table output - extract Sessions table
    const sessionLines = [];
    let inSessionTable = false;
    const lines = raw.split('\n');

    // Parse sessions from table
    const sessions = [];
    let inSessions = false;
    for (const line of lines) {
      if (line.includes('Sessions') && line.includes('│')) {
        inSessions = true;
        continue;
      }
      if (inSessions && line.includes('─') && sessions.length > 0) break;
      if (inSessions && line.includes('│') && !line.includes('Key') && !line.includes('─')) {
        const parts = line.split('│').map(s => s.trim()).filter(Boolean);
        if (parts.length >= 4) {
          sessions.push({
            key: parts[0],
            kind: parts[1],
            age: parts[2],
            model: parts[3],
            tokens: parts[4] || '',
          });
        }
      }
    }

    // Extract overview info
    const overview = {};
    let inOverview = false;
    for (const line of lines) {
      if (line.includes('Overview') || line.includes('Item') && line.includes('Value')) { inOverview = true; continue; }
      if (inOverview && line.includes('─') && Object.keys(overview).length > 0 && !line.includes('Item')) {
        inOverview = false;
      }
      if (inOverview && line.includes('│')) {
        const parts = line.split('│').map(s => s.trim()).filter(Boolean);
        if (parts.length >= 2 && parts[0] && parts[1]) {
          overview[parts[0]] = parts[1];
        }
      }
    }

    // Parse version from last line
    const versionMatch = raw.match(/OpenClaw ([\d.]+)/);
    const version = versionMatch ? versionMatch[1] : null;
    const updateMatch = raw.match(/Update available.*?([\d.]+-\d+)/);
    const updateAvailable = updateMatch ? updateMatch[1] : null;

    return { sessions, overview, version, updateAvailable, raw: null };
  } catch (e) {
    return { sessions: [], overview: {}, version: null, error: e.message };
  }
}

function getMemoryFiles() {
  try {
    if (!fs.existsSync(MEMORY_DIR)) return [];
    const files = fs.readdirSync(MEMORY_DIR)
      .filter(f => f.endsWith('.md') || f.endsWith('.json'))
      .map(f => {
        const stat = fs.statSync(path.join(MEMORY_DIR, f));
        return { name: f, size: stat.size, mtime: stat.mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    return files;
  } catch (_) {
    return [];
  }
}

function readMemoryFile(filename) {
  // Sanitize filename - no path traversal
  const safe = path.basename(filename);
  const filePath = path.join(MEMORY_DIR, safe);
  if (!filePath.startsWith(MEMORY_DIR)) throw new Error('Invalid path');
  if (!fs.existsSync(filePath)) throw new Error('File not found');
  const content = fs.readFileSync(filePath, 'utf8');
  return privacyMode ? '[Privacy mode: content hidden]' : content;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function formatAge(tsMs, future = false) {
  const now = Date.now();
  const diff = future ? tsMs - now : now - tsMs;
  if (diff < 0) return future ? 'overdue' : 'just now';
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return future ? `in ${secs}s` : `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return future ? `in ${mins}m` : `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return future ? `in ${hours}h` : `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return future ? `in ${days}d` : `${days}d ago`;
}

function maskString(s) {
  if (!s) return s;
  if (s.length <= 4) return '****';
  return s[0] + '***' + s[s.length - 1];
}

function getStatus() {
  const system = getSystemVitals();
  const cronJobs = getCronJobs();
  const costs = getCosts();
  const agentsConfig = getAgentsConfig();
  const sessions = getSessions();
  const ocStatus = getOpenclawStatus();

  return {
    timestamp: Date.now(),
    privacyMode,
    system,
    cronJobs,
    costs,
    agentsConfig,
    sessions,
    ocStatus,
  };
}

// ─── Request handler ─────────────────────────────────────────────────────────

function handleRequest(req, res) {
  const url = new URL(req.url, `http://localhost`);
  const pathname = url.pathname;

  // CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // SSE endpoint - check auth separately (token in query param)
  if (pathname === '/api/events') {
    if (!checkAuth(req, res)) return;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(':ok\n\n');

    // Send initial state
    try {
      const data = getStatus();
      res.write(`event: status\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (e) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: e.message })}\n\n`);
    }

    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // All other API routes require auth
  if (pathname.startsWith('/api/')) {
    if (!checkAuth(req, res)) return;
  }

  // API routes
  if (pathname === '/api/status' && req.method === 'GET') {
    try {
      const data = getStatus();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (pathname === '/api/memory' && req.method === 'GET') {
    try {
      const files = getMemoryFiles();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ files }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (pathname.startsWith('/api/memory/') && req.method === 'GET') {
    const filename = decodeURIComponent(pathname.slice('/api/memory/'.length));
    try {
      const content = readMemoryFile(filename);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ filename, content }));
    } catch (e) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (pathname === '/api/privacy' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const { enabled } = JSON.parse(body);
        privacyMode = Boolean(enabled);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ privacyMode }));
        broadcast('privacy', { privacyMode });
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // Serve static files
  let filePath;
  if (pathname === '/' || pathname === '') {
    filePath = path.join(PUBLIC_DIR, 'index.html');
  } else {
    filePath = path.join(PUBLIC_DIR, pathname);
    // Prevent path traversal
    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
  }

  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath);
    const contentTypes = {
      '.html': 'text/html',
      '.js': 'application/javascript',
      '.css': 'text/css',
      '.json': 'application/json',
      '.png': 'image/png',
      '.svg': 'image/svg+xml',
    };
    res.writeHead(200, { 'Content-Type': contentTypes[ext] || 'text/plain' });
    res.end(fs.readFileSync(filePath));
  } else {
    // Redirect everything else to index.html for SPA
    if (fs.existsSync(path.join(PUBLIC_DIR, 'index.html'))) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html')));
    } else {
      res.writeHead(404);
      res.end('Not found');
    }
  }
}

// ─── SSE push loop ──────────────────────────────────────────────────────────

let pushInterval = null;

function startPushLoop() {
  pushInterval = setInterval(() => {
    if (sseClients.size === 0) return;
    try {
      const data = getStatus();
      broadcast('status', data);
    } catch (e) {
      broadcast('error', { error: e.message });
    }
  }, 10000); // Push every 10 seconds
}

// ─── Main ───────────────────────────────────────────────────────────────────

const server = http.createServer(handleRequest);

server.listen(PORT, HOST, () => {
  const tokenNote = DASHBOARD_TOKEN ? ' (token auth enabled)' : ' (no auth — set DASHBOARD_TOKEN to enable)';
  console.log(`\n🦞 OpenClaw Command Center`);
  console.log(`   URL: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`   Auth: ${tokenNote}`);
  console.log(`   State dir: ${OPENCLAW_DIR}`);
  console.log(`   Press Ctrl+C to stop\n`);
  startPushLoop();
});

server.on('error', err => {
  console.error('Server error:', err.message);
  process.exit(1);
});

process.on('SIGTERM', () => {
  console.log('\nShutting down...');
  clearInterval(pushInterval);
  server.close(() => process.exit(0));
});
