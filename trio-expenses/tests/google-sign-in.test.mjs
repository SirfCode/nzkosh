import assert from "node:assert/strict";
import test from "node:test";
import { googleLoginPage, hasGoogleSession, newGoogleChallenge, readGoogleSettings, verifyGoogleSignIn } from "../server/google-sign-in.mjs";

const clientId = "1234567890-testweb.apps.googleusercontent.com";
const approved = ["ownerfixture@gmail.com", "membertwofixture@gmail.com", "memberthreefixture@gmail.com"];
const settings = readGoogleSettings({
  TRIO_GOOGLE_CLIENT_ID: clientId,
  TRIO_ALLOWED_EMAILS: approved.join(", "),
});
const now = 1_790_000_000_000;
const challenge = newGoogleChallenge(now);

test("keeps a valid workspace when signing in through the canonical route", () => {
  const options = { urlRoot: "/ledgerkosh", clientId, nonce: challenge.nonce };
  const workspace = "a".repeat(32);
  assert.ok(googleLoginPage({ ...options, workspace }).includes(
    'data-home-url="/ledgerkosh/?workspace=' + workspace + '"',
  ));
  assert.ok(googleLoginPage({ ...options, workspace: '" unsafe="' }).includes('data-home-url="/ledgerkosh/"'));
});

function signIn(overrides, options = {}) {
  return verifyGoogleSignIn({
    credential: "synthetic-google-token",
    challenge,
    settings,
    now,
    verifyIdToken: async input => {
      assert.equal(input.audience, clientId);
      assert.equal(input.idToken, "synthetic-google-token");
      return { getPayload: () => ({
        sub: "fixture-google-user",
        email: approved[0],
        email_verified: true,
        nonce: challenge.nonce,
        ...overrides,
      }) };
    },
    ...options,
  });
}

test("allows the three exact verified Gmail addresses and uses the configured token audience", async () => {
  for (const email of approved) {
    assert.deepEqual(await signIn({ email: email.toUpperCase(), name: " Fixture Participant " }), {
      status: 200, email, sub: "fixture-google-user", name: "Fixture Participant",
    });
  }
});

test("rejects other Gmail addresses, aliases, other domains, and unverified accounts", async () => {
  for (const email of ["anotherfixture@gmail.com", "ownerfixture+alias@gmail.com", "ownerfixture@example.com"]) {
    const result = await signIn({ email });
    assert.equal(result.status, 403);
    assert.equal("email" in result, false);
  }
  assert.equal((await signIn({ email_verified: false })).status, 403);
});

test("rejects an invalid token, a reused challenge, and an expired sign-in", async () => {
  assert.equal((await signIn({}, { verifyIdToken: async () => { throw new Error("invalid token"); } })).status, 401);
  assert.equal((await signIn({ nonce: "not-the-browser-nonce" })).status, 401);
  assert.equal((await signIn({}, { challenge: undefined })).status, 401);
  assert.equal((await signIn({}, { now: challenge.expiresAt })).status, 401);
});

test("invalidates password sessions and rechecks current allowlist membership on every request", () => {
  assert.equal(hasGoogleSession({ owner: true, expiresAt: now + 100 }, settings.allowedEmails, now), false);
  const session = { googleSub: "fixture-google-user", email: approved[1], expiresAt: now + 100 };
  assert.equal(hasGoogleSession(session, settings.allowedEmails, now), true);
  assert.equal(hasGoogleSession(session, new Set([approved[0], approved[2]]), now), false);
  assert.equal(hasGoogleSession(session, settings.allowedEmails, now + 100), false);
});

test("requires a Web client ID and exactly three distinct Gmail addresses", () => {
  assert.throws(() => readGoogleSettings({}));
  assert.throws(() => readGoogleSettings({ TRIO_GOOGLE_CLIENT_ID: clientId, TRIO_ALLOWED_EMAILS: approved.slice(1).join(",") }));
  assert.throws(() => readGoogleSettings({ TRIO_GOOGLE_CLIENT_ID: clientId, TRIO_ALLOWED_EMAILS: [approved[0], approved[0], approved[1]].join(",") }));
  assert.throws(() => readGoogleSettings({ TRIO_GOOGLE_CLIENT_ID: clientId, TRIO_ALLOWED_EMAILS: [approved[0], "owner.fixture@gmail.com", approved[1]].join(",") }));
  assert.throws(() => readGoogleSettings({ TRIO_GOOGLE_CLIENT_ID: clientId, TRIO_ALLOWED_EMAILS: [approved[0], approved[1], "memberthree@example.com"].join(",") }));
});
