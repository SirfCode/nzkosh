import { randomBytes, timingSafeEqual } from "node:crypto";

const clientIdPattern = /^[a-zA-Z0-9_-]{12,150}\.apps\.googleusercontent\.com$/;
const gmailPattern = /^[a-z0-9](?:[a-z0-9.]*[a-z0-9])?@gmail\.com$/;
const challengeTtl = 10 * 60 * 1000;
const normalize = value => typeof value === "string" ? value.trim().toLowerCase() : "";
const invalidLogin = { status: 401, error: "Google sign-in could not be verified. Refresh the page and try again." };
const deniedLogin = { status: 403, error: "This Google account has not been given access to LedgerKosh." };

export function readGoogleSettings(env) {
  const clientId = env.TRIO_GOOGLE_CLIENT_ID?.trim();
  const addresses = env.TRIO_ALLOWED_EMAILS?.split(",").map(normalize) ?? [];
  if (!clientIdPattern.test(clientId ?? "") || addresses.length !== 3
      || new Set(addresses.map(email => email.replaceAll(".", ""))).size !== addresses.length || !addresses.every(email => gmailPattern.test(email))) {
    throw new Error("LedgerKosh requires a Google Web client ID and three distinct Gmail addresses.");
  }
  return { clientId, allowedEmails: new Set(addresses) };
}

export function newGoogleChallenge(now = Date.now()) {
  return { nonce: randomBytes(24).toString("base64url"), expiresAt: now + challengeTtl };
}

function matchesNonce(expected, presented) {
  if (typeof presented !== "string" || typeof expected !== "string") return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(presented);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function verifyGoogleSignIn({ credential, challenge, settings, verifyIdToken, now = Date.now(), allowEmail = email => settings.allowedEmails.has(email) }) {
  if (!challenge || !(challenge.expiresAt > now) || typeof credential !== "string" || !credential || credential.length > 12000) {
    return invalidLogin;
  }
  let claims;
  try {
    const ticket = await verifyIdToken({ idToken: credential, audience: settings.clientId });
    claims = ticket.getPayload();
  } catch {
    return invalidLogin;
  }
  if (!claims?.sub || !matchesNonce(challenge.nonce, claims.nonce)) return invalidLogin;
  const email = normalize(claims.email);
  if (claims.email_verified !== true || !gmailPattern.test(email) || !await allowEmail(email)) return deniedLogin;
  const name = typeof claims.name === "string" ? claims.name.trim().slice(0, 120) : "";
  return { status: 200, email, sub: claims.sub, ...(name && { name }) };
}

export function hasGoogleSession(session, allowedEmails, now = Date.now()) {
  return Boolean(session?.googleSub && allowedEmails.has(session.email) && session.expiresAt > now);
}

export function googleLoginPage({ urlRoot, clientId, nonce, version = "", workspace }) {
  const homeUrl = urlRoot + "/" + (typeof workspace === "string" && /^(?:trio|[a-f0-9]{32})$/.test(workspace)
    ? "?workspace=" + workspace : "");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>LedgerKosh</title>
  <link rel="icon" href="${urlRoot}/favicon.svg">
  <script defer src="https://accounts.google.com/gsi/client"></script>
  <script defer src="${urlRoot}/google-login.js"></script>
  <style>
    body{min-height:100vh;margin:0;display:grid;place-items:center;background:#f4f7f4;color:#142824;font:16px system-ui}
    main{width:min(360px,calc(100% - 32px));box-sizing:border-box;padding:28px;background:white;border:1px solid #dce5df;border-radius:12px}
    h1{margin:0 0 8px}p{line-height:1.5}.error{color:#873735}
  </style>
</head>
<body>
  <main>
    <h1>LedgerKosh</h1>
    <small>v${version}</small>
    <p>Sign in with an approved Gmail account.</p>
    <div id="google-button" data-client-id="${clientId}" data-nonce="${nonce}" data-login-url="${urlRoot}/login" data-home-url="${homeUrl}"></div>
    <p class="error" id="login-status" role="status"></p>
  </main>
</body>
</html>`;
}
