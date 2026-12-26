// Renvossa early access waitlist backend.
// Free Render web service. Every signup is committed to the private GitHub repo
// d3lynch26-stack/renvossa-waitlist-data (branch waitlist-data), so entries survive
// restarts and redeploys of the free instance, whose local disk is not kept.
"use strict";
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const PORT = process.env.PORT || 10000;
const REPO = process.env.WAITLIST_REPO || "git@github.com:d3lynch26-stack/renvossa-waitlist-data.git";
const BRANCH = process.env.WAITLIST_BRANCH || "waitlist-data";
const DATA_DIR = process.env.WAITLIST_DATA_DIR || path.join(os.tmpdir(), "renvossa-waitlist-data");
const DATA_FILE = "waitlist entries.jsonl";
const ALLOWED = new Set([
  "https://renvossa.com",
  "https://www.renvossa.com",
  "https://renvossa.app",
  "https://www.renvossa.app",
  "https://renvossa-preview.onrender.com",
]);
const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

// SSH key for the private storage repo, supplied as an environment secret.
let sshEnv = {};
if (process.env.WAITLIST_DEPLOY_KEY) {
  const keyPath = path.join(os.tmpdir(), "renvossa-waitlist-deploy-key");
  fs.writeFileSync(keyPath, process.env.WAITLIST_DEPLOY_KEY.replace(/\\n/g, "\n").trim() + "\n", { mode: 0o600 });
  sshEnv = { GIT_SSH_COMMAND: "ssh -i " + keyPath + " -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new" };
}

function git(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, env: { ...process.env, ...sshEnv, GIT_TERMINAL_PROMPT: "0" }, timeout: 60000 }, (err, stdout, stderr) => {
      if (err) reject(new Error("git " + args[0] + " failed: " + String(stderr).slice(0, 300)));
      else resolve(String(stdout));
    });
  });
}

let ready = null;
async function ensureRepo() {
  if (fs.existsSync(path.join(DATA_DIR, ".git"))) return;
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  try {
    await git(["clone", "--branch", BRANCH, "--single-branch", REPO, DATA_DIR]);
  } catch (e) {
    // First run: the data branch does not exist yet.
    await git(["clone", REPO, DATA_DIR]);
    await git(["checkout", "-B", BRANCH], DATA_DIR);
  }
  await git(["config", "user.name", "Renvossa waitlist"], DATA_DIR);
  await git(["config", "user.email", "waitlist@renvossa.com"], DATA_DIR);
}

function readEntries() {
  const file = path.join(DATA_DIR, DATA_FILE);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

// Serialize writes so two signups at once cannot race.
let chain = Promise.resolve();
function enqueue(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

async function store(entry) {
  return enqueue(async () => {
    await ensureRepo();
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        try { await git(["fetch", "origin", BRANCH], DATA_DIR); await git(["reset", "--hard", "origin/" + BRANCH], DATA_DIR); } catch {}
        const existing = readEntries();
        if (existing.some((e) => e.email === entry.email)) return { duplicate: true, total: existing.length };
        fs.appendFileSync(path.join(DATA_DIR, DATA_FILE), JSON.stringify(entry) + "\n");
        await git(["add", DATA_FILE], DATA_DIR);
        await git(["commit", "-m", "Add waitlist signup"], DATA_DIR);
        await git(["push", "origin", "HEAD:" + BRANCH], DATA_DIR);
        return { duplicate: false, total: existing.length + 1 };
      } catch (e) { lastErr = e; }
    }
    throw lastErr;
  });
}

// Simple per-IP rate limit: 8 submissions per 10 minutes.
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  list.push(now);
  hits.set(ip, list);
  return list.length > 8;
}

function cors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "600");
}

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > 4096) { reject(new Error("too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

http.createServer(async (req, res) => {
  cors(req, res);
  const url = new URL(req.url, "http://x");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  if (req.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/")) {
    return json(res, 200, { ok: true, service: "renvossa-waitlist" });
  }
  if (req.method === "GET" && url.pathname === "/api/waitlist/count") {
    // Counts only, never email addresses.
    try {
      await enqueue(async () => { await ensureRepo(); try { await git(["fetch", "origin", BRANCH], DATA_DIR); await git(["reset", "--hard", "origin/" + BRANCH], DATA_DIR); } catch {} });
      const all = readEntries();
      return json(res, 200, { ok: true, total: all.length, real: all.filter((e) => !e.test).length, test: all.filter((e) => e.test).length });
    } catch (e) { return json(res, 503, { ok: false, error: "storage unavailable" }); }
  }
  if (req.method === "POST" && url.pathname === "/api/waitlist") {
    const origin = req.headers.origin;
    if (origin && !ALLOWED.has(origin)) return json(res, 403, { ok: false, error: "origin not allowed" });
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    if (limited(ip)) return json(res, 429, { ok: false, error: "Too many tries. Please wait a few minutes and try again." });
    let data;
    try {
      const raw = await readBody(req);
      const type = String(req.headers["content-type"] || "");
      if (type.includes("application/json")) data = JSON.parse(raw || "{}");
      else data = Object.fromEntries(new URLSearchParams(raw));
    } catch { return json(res, 400, { ok: false, error: "Could not read the form." }); }
    // Honeypot: real visitors never fill this hidden field.
    if (data.company) return json(res, 200, { ok: true, status: "joined" });
    const email = String(data.email || "").trim().toLowerCase();
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) return json(res, 400, { ok: false, error: "Enter a valid email address." });
    if (data.consent !== true && data.consent !== "true" && data.consent !== "on" && data.consent !== "yes") {
      return json(res, 400, { ok: false, error: "Please agree to receive the launch email." });
    }
    const source = String(data.source || "renvossa.com").slice(0, 80);
    const isTest = data.test === true || data.test === "true" || /^renvossa-waitlist-test/.test(email);
    const entry = {
      id: crypto.randomUUID(),
      email,
      consent: true,
      source,
      test: isTest,
      note: isTest ? "TEST ENTRY from backend verification" : undefined,
      createdAt: new Date().toISOString(),
    };
    try {
      const result = await store(entry);
      return json(res, 200, { ok: true, status: result.duplicate ? "already_joined" : "joined" });
    } catch (e) {
      console.error("store failed:", e.message);
      return json(res, 503, { ok: false, error: "We could not save your email right now. Please try again in a minute." });
    }
  }
  json(res, 404, { ok: false, error: "not found" });
}).listen(PORT, "0.0.0.0", () => console.log("renvossa waitlist listening on " + PORT));
