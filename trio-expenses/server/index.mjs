import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import express, { urlencoded } from "express";
import cookieSession from "cookie-session";
import { rateLimit } from "express-rate-limit";
import pg from "pg";
import { createStore } from "./store.mjs";
import { apiError, importRouter, ledgerRouter } from "./api.mjs";

const urlRoot = "/trio-expenses";
const ttl = 12 * 60 * 60 * 1000;
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

const { DATABASE_URL, TRIO_PASSWORD, TRIO_SESSION_KEY, TRIO_IMPORT_TOKEN, RENDER_EXTERNAL_HOSTNAME } = process.env;
const importExpiresAt = Date.parse(process.env.TRIO_IMPORT_EXPIRES_AT ?? "");
if (!DATABASE_URL || !TRIO_PASSWORD || !TRIO_SESSION_KEY) throw new Error("Trio Expenses is missing required environment settings.");
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 10_000 });
pool.on("error", () => console.error("Trio Expenses database connection failed."));
const store = createStore(pool);

const origins = new Set(["https://nzkosh.com", "https://www.nzkosh.com"]);
if (RENDER_EXTERNAL_HOSTNAME) origins.add("https://" + RENDER_EXTERNAL_HOSTNAME);
const sameOrigin = req => origins.has(req.get("origin"));
const digest = value => createHash("sha256").update(value).digest();
function matches(expected, candidate) {
  return Boolean(expected) && typeof candidate === "string" && timingSafeEqual(digest(expected), digest(candidate));
}

const profile = {
  owner: process.env.TRIO_OWNER_NAME || "Owner",
  member2: process.env.TRIO_MEMBER_2_NAME || "Member 2",
  member3: process.env.TRIO_MEMBER_3_NAME || "Member 3",
};
const build = new URL("../dist/", import.meta.url);
const html = readFileSync(new URL("index.html", build), "utf8");
const profileJson = JSON.stringify(profile).replaceAll("<", "\\u003c");
const ledgerHtml = html.replace("__TRIO_PROFILE__", () => profileJson);

function loginPage(message = "") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Trio Expenses</title><link rel="icon" href="${urlRoot}/favicon.svg"><style>body{min-height:100vh;margin:0;display:grid;place-items:center;background:#f4f7f4;color:#142824;font:16px system-ui}main{width:min(360px,calc(100% - 64px));box-sizing:border-box;padding:28px;background:white;border:1px solid #dce5df;border-radius:12px}h1{margin:0 0 8px}p{line-height:1.5}label,input,button{display:block;width:100%;box-sizing:border-box}input,button{font:inherit;border-radius:7px;padding:10px;margin-top:8px}input{border:1px solid #7d9187}button{background:#104e43;color:white;border:0;margin-top:14px;cursor:pointer}.error{color:#873735}</style></head><body><main><h1>Trio Expenses</h1><p>Sign in to open your private ledger.</p>${message ? `<p class="error" role="alert">${message}</p>` : ""}<form method="post" action="${urlRoot}/login"><label for="password">Password</label><input id="password" type="password" name="password" required maxlength="256" autocomplete="current-password"><button>Sign in</button></form></main></body></html>`;
}

app.get("/healthz", async (_req, res) => {
  await pool.query('SELECT 1 FROM "TE_ledger_state" WHERE id = 1');
  res.set("Cache-Control", "no-store").json({ status: "ok" });
});
app.get("/", (_req, res) => res.redirect(302, urlRoot + "/"));
app.use(urlRoot, (_req, res, next) => {
  res.set({
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
  });
  next();
});
app.use(urlRoot + "/internal/import", importRouter(store, (req, res, next) => {
  if (!(Date.now() < importExpiresAt) || !matches(TRIO_IMPORT_TOKEN, req.get("authorization")?.replace(/^Bearer /, ""))) {
    return res.status(404).end();
  }
  next();
}));
app.use(urlRoot, cookieSession({
  name: "__Secure-trio", keys: [TRIO_SESSION_KEY], secure: true, httpOnly: true, sameSite: "strict",
  path: urlRoot, maxAge: ttl,
}));

function signedIn(req) {
  return Boolean(req.session?.owner && req.session.expiresAt > Date.now());
}
app.post(urlRoot + "/login", rateLimit({ windowMs: 15 * 60 * 1000, limit: 12 }),
  urlencoded({ extended: false, limit: "4kb" }), (req, res) => {
    if (!sameOrigin(req)) return res.status(403).send(loginPage("Open the Trio Expenses sign-in page and try again."));
    if (!matches(TRIO_PASSWORD, req.body?.password)) return res.status(401).send(loginPage("That password didn't match."));
    req.session = { owner: true, expiresAt: Date.now() + ttl };
    res.redirect(303, urlRoot + "/");
  });
app.post(urlRoot + "/logout", (req, res) => {
  if (!sameOrigin(req)) return res.status(403).end();
  req.session = null;
  res.redirect(303, urlRoot + "/");
});
app.get([urlRoot, urlRoot + "/"], (req, res) =>
  res.type("html").send(signedIn(req) ? ledgerHtml : loginPage()),
);
app.use(urlRoot + "/api/ledger", (req, res, next) => signedIn(req) ? next() : res.status(401).json({ error: "Sign in to open the ledger." }),
  ledgerRouter(store, sameOrigin));
app.get(urlRoot + "/favicon.svg", (_req, res) => res.sendFile(fileURLToPath(new URL("favicon.svg", build))));
app.use(urlRoot, (req, res, next) => signedIn(req) ? next() : res.status(401).end(),
  express.static(fileURLToPath(build), { index: false }));
app.use(apiError);

await store.initialize();
app.listen(Number(process.env.PORT || 10000), "0.0.0.0", () => console.log("Trio Expenses is ready."));
