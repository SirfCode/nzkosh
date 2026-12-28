import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import express, { json, urlencoded } from "express";
import cookieSession from "cookie-session";
import { rateLimit } from "express-rate-limit";
import pg from "pg";
import { OAuth2Client } from "google-auth-library";
import { createStore, transact } from "./store.mjs";
import { moveTrioTables, useTrioSchema } from "./trio-schema.mjs";
import { apiError, importRouter, ledgerRouter } from "./api.mjs";
import { googleLoginPage, newGoogleChallenge, readGoogleSettings, verifyGoogleSignIn } from "./google-sign-in.mjs";
import { createWorkspaces, validFormToken } from "./workspaces.mjs";
import { participantOrder } from "../src/ledger.ts";

const urlRoot = "/ledgerkosh";
const ttl = 12 * 60 * 60 * 1000;
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

const { DATABASE_URL, TRIO_SESSION_KEY, TRIO_IMPORT_TOKEN, RENDER_EXTERNAL_HOSTNAME } = process.env;
const importExpiresAt = Date.parse(process.env.TRIO_IMPORT_EXPIRES_AT ?? "");
if (!DATABASE_URL || !TRIO_SESSION_KEY) throw new Error("LedgerKosh is missing required environment settings.");
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 10_000 });
pool.on("error", () => console.error("LedgerKosh database connection failed."));
const store = createStore({ connect: () => pool.connect(), scope: useTrioSchema });
const googleSettings = readGoogleSettings(process.env);
const google = new OAuth2Client(googleSettings.clientId);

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
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const workspaces = createWorkspaces(pool, profile, googleSettings.allowedEmails);
const build = new URL("../dist/", import.meta.url);
const html = readFileSync(new URL("index.html", build), "utf8");

app.get("/healthz", async (_req, res) => {
  const trioSchema = await transact(pool, async conn => {
    const schema = await useTrioSchema(conn);
    const result = await conn.query('SELECT 1 FROM "TE_ledger_state" WHERE id = 1');
    if (result.rowCount !== 1) throw new Error("Trio ledger state is missing.");
    return schema;
  });
  res.set("Cache-Control", "no-store").json({ status: "ok", version, trioSchema });
});
app.get("/", (_req, res) => res.redirect(302, urlRoot + "/"));
app.get(/^\/trio-expenses(?:\/|$)/, (req, res) => {
  const suffix = req.originalUrl.slice("/trio-expenses".length);
  res.redirect(308, urlRoot + (suffix.startsWith("/") ? suffix : "/" + suffix));
});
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
  name: "__Secure-trio-google", keys: [TRIO_SESSION_KEY], secure: true, httpOnly: true, sameSite: "strict",
  path: urlRoot, maxAge: ttl,
}));

function signedIn(req) {
  return Boolean(req.session?.googleSub && req.session.expiresAt > Date.now());
}
app.use(urlRoot, (req, _res, next) => {
  if (req.method === "GET" && signedIn(req) && !req.session.formToken &&
      ["/", "/workspaces"].some(path => req.path === path || req.path.startsWith(path + "/"))) {
    req.session.formToken = randomBytes(32).toString("hex");
  }
  next();
});
const requireSignIn = (req, res, next) => signedIn(req) ? next() : res.status(401).json({ error: "Sign in to open the ledger." });
app.post(urlRoot + "/login", rateLimit({ windowMs: 15 * 60 * 1000, limit: 12 }),
  json({ limit: "16kb" }), async (req, res) => {
    if (!sameOrigin(req)) return res.status(403).json({ error: "Open LedgerKosh to sign in." });
    const result = await verifyGoogleSignIn({
      credential: req.body?.credential,
      challenge: req.session?.challenge,
      settings: googleSettings,
      allowEmail: workspaces.access,
      verifyIdToken: input => google.verifyIdToken(input),
    });
    if (result.status !== 200) return res.status(result.status).json({ error: result.error });
    req.session = { googleSub: result.sub, email: result.email, name: result.name,
      expiresAt: Date.now() + ttl, formToken: randomBytes(32).toString("hex") };
    return res.status(200).json({ signedIn: true });
  });
app.post(urlRoot + "/logout", requireSignIn, urlencoded({ extended: false, limit: "1kb" }), (req, res) => {
  if (!validFormToken(req)) return res.status(403).send("Refresh LedgerKosh before signing out.");
  req.session = null;
  res.redirect(303, urlRoot + "/");
});
app.get([urlRoot, urlRoot + "/"], async (req, res) => {
  if (signedIn(req)) {
    const id = typeof req.query.workspace === "string" ? req.query.workspace : "trio";
    const workspace = await workspaces.get(id, req.session.email);
    if (!workspace) return res.redirect(303, urlRoot + "/workspaces");
    const data = JSON.stringify({
      id, version, name: workspace.name, names: workspace.participants, formToken: req.session.formToken,
      role: workspace.role, approvalRequired: workspace.approval_required,
    }).replaceAll("<", "\\u003c");
    return res.type("html").send(html.replace("__TRIO_PROFILE__", () => data));
  }
  const challenge = newGoogleChallenge();
  req.session = { challenge };
  res.set({
    "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'; script-src 'self' https://accounts.google.com/gsi/client; frame-src https://accounts.google.com/gsi/; connect-src 'self' https://accounts.google.com/gsi/; style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style; img-src 'self' data:",
  });
  return res.type("html").send(googleLoginPage({
    urlRoot, clientId: googleSettings.clientId, nonce: challenge.nonce, version, workspace: req.query.workspace,
  }));
});
app.use(urlRoot + "/workspaces", (req, res, next) => {
  if (!signedIn(req) && req.method === "GET") return res.redirect(303, urlRoot + "/");
  return requireSignIn(req, res, next);
}, workspaces.router(urlRoot, version));
app.use(urlRoot + "/api/ledger", requireSignIn, async (req, res, next) => {
  const id = typeof req.query.workspace === "string" ? req.query.workspace : "trio";
  const workspace = await workspaces.get(id, req.session.email);
  if (!workspace || (req.method !== "GET" && workspace.role === "viewer")) {
    return res.status(403).json({ error: "You don’t have permission to perform this action." });
  }
  req.ledgerActor = {
    subject: req.session.googleSub, name: req.session.name || req.session.email,
    participants: participantOrder(workspace.participants),
  };
  req.ledgerStore = workspaces.scopedStore(id, req.session.email, req.method, req.ledgerActor);
  next();
},
  ledgerRouter(store, sameOrigin));
app.get(urlRoot + "/favicon.svg", (_req, res) => res.sendFile(fileURLToPath(new URL("favicon.svg", build))));
app.get(urlRoot + "/workspace-settings.css", (_req, res) => res.sendFile(fileURLToPath(new URL("workspace-settings.css", build))));
app.get(urlRoot + "/google-login.js", (_req, res) => res.sendFile(fileURLToPath(new URL("google-login.js", build))));
app.use(urlRoot, (req, res, next) => signedIn(req) ? next() : res.status(401).end(),
  express.static(fileURLToPath(build), { index: false }));
app.use(apiError);

await moveTrioTables(pool);
await workspaces.initialize();
app.listen(Number(process.env.PORT || 10000), "0.0.0.0", () => console.log("LedgerKosh is ready."));
