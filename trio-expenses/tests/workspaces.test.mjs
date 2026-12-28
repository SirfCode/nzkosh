import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import express from "express";
import { PGlite } from "@electric-sql/pglite";
import { apiError } from "../server/api.mjs";
import { createStore, LedgerForbidden } from "../server/store.mjs";
import { createWorkspaces } from "../server/workspaces.mjs";
import { summarize } from "../src/ledger.ts";

test("isolates workspaces, distinguishes viewers from participants, and preserves pending approvals", async () => {
  const db = new PGlite();
  const client = {
    release() {},
    async query(sql, values) {
      if (!values && /(?:CREATE TABLE|CREATE SCHEMA)/.test(sql)) return db.exec(sql);
      const result = await db.query(sql, values);
      return { rows: result.rows, rowCount: result.rows.length || result.affectedRows };
    },
  };
  const pool = { ...client, connect: async () => client };
  const platform = "glidekosh@gmail.com";
  const shishir = "sirfshishir@gmail.com";
  const admin = "sameer@gmail.com";
  const viewer = "reader@gmail.com";
  const editor = "editor@gmail.com";
  const workspaces = createWorkspaces(pool, { owner: "Shishir", member2: "Sameer", member3: "Rakesh" },
    new Set([shishir, admin, "rakesh@gmail.com"]));
  const app = express();
  const formToken = "a".repeat(64);
  app.use((req, _res, next) => { req.session = { email: req.get("x-test-email"), formToken }; next(); });
  app.use("/workspaces", workspaces.router("", "1.1.2"));
  app.use(apiError);
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const root = "http://127.0.0.1:" + server.address().port + "/workspaces";
  const post = (path, email, body, tokenFields = { formToken }) => fetch(root + path, {
    method: "POST", headers: { "x-test-email": email, origin: "null" },
    body: new URLSearchParams({ ...body, ...tokenFields }), redirect: "manual",
  });
  try {
    await createStore(pool).initialize();
    await workspaces.initialize();
    await workspaces.initialize();
    assert.equal((await workspaces.get("trio", shishir)).role, "admin");
    assert.equal((await workspaces.get("trio", shishir)).approval_required, true);
    assert.equal((await workspaces.get("trio", platform)).role, "admin");
    assert.equal((await post("", admin, { name: "Private", email: admin, participant: "Sameer" })).status, 403);
    const createForm = await fetch(root, { headers: { "x-test-email": platform } }).then(res => res.text());
    const renderedToken = createForm.match(/name="formToken" value="([a-f0-9]+)"/)?.[1];
    assert.equal(renderedToken, formToken);
    const create = { name: "Private", email: admin, participant: "Sameer" };
    assert.equal((await post("", platform, create, {})).status, 403);
    assert.equal((await post("", platform, create, { formToken: "b".repeat(64) })).status, 403);
    assert.equal((await post("", platform, create, { formToken: renderedToken })).status, 303);
    const { rows: [{ id }] } = await client.query('SELECT id FROM public."LK_workspaces" WHERE id <> $1', ["trio"]);
    assert.equal((await workspaces.get(id, platform)).role, "admin");
    assert.equal(await workspaces.get(id, shishir), null);
    const platformList = await fetch(root, { headers: { "x-test-email": platform } }).then(res => res.text());
    assert.match(platformList, /Trio Expenses/);
    assert.match(platformList, /Private/);
    assert.equal((await fetch(root + "/" + id, { headers: { "x-test-email": platform } })).status, 200);
    assert.equal((await post("/" + id, admin, { action: "participant", name: "Brother" })).status, 303);
    const settings = await workspaces.get(id, admin);
    const brother = Object.keys(settings.participants).find(key => key !== "owner");
    assert.equal(await workspaces.access("brother@gmail.com"), false);
    assert.equal((await post("/" + id, admin, { action: "member", email: viewer, role: "viewer" })).status, 303);
    assert.equal((await post("/" + id, admin, { action: "approval", required: "on" })).status, 409);

    const actor = email => ({ name: email, subject: email });
    const ledger = (email, method, identity = actor(email)) => workspaces.scopedStore(id, email, method, identity);
    const entry = {
      id: randomUUID(), date: "2026-12-27",
      details: { kind: "expense", description: "Property cost", payer: "owner", beneficiaries: [brother],
        category: "Other", amount: "12", currency: "INR", rate: "1", paise: 1200, note: "" },
    };
    const owner = actor(admin);
    assert.equal((await ledger(admin, "POST", owner).saveEntry(entry, owner)).status, 201);
    assert.equal((await ledger(admin, "POST", owner).saveEntry(entry, owner)).status, 200);
    const read = await ledger(viewer, "GET").read(actor(viewer));
    assert.equal(read.entries.length, 1);
    assert.equal(read.requests[0].postedDirectly, true);
    assert.deepEqual(summarize(read.entries, ["owner", brother]).balances, { owner: 1200, [brother]: -1200 });
    assert.equal((await createStore(pool).read()).entries.length, 0);
    await assert.rejects(ledger(viewer, "POST").saveEntry(entry, actor(viewer)), LedgerForbidden);
    await assert.rejects(ledger(shishir, "GET").read(actor(shishir)), LedgerForbidden);
    const platformActor = actor(platform);
    const platformEdit = { ...entry, revision: 1, requestId: randomUUID(),
      details: { ...entry.details, note: "Updated by platform admin" } };
    await ledger(platform, "POST", platformActor).saveEntry(platformEdit, platformActor);
    assert.equal((await ledger(platform, "GET").read(platformActor)).entries[0].note, platformEdit.details.note);

    assert.equal((await post("/" + id, admin, { action: "member", email: editor, role: "editor" })).status, 303);
    assert.equal((await post("/" + id, admin, { action: "approval", required: "on" })).status, 303);
    const pending = { ...entry, id: randomUUID() };
    await ledger(admin, "POST", owner).saveEntry(pending, owner);
    assert.equal((await ledger(viewer, "GET").read(actor(viewer))).entries.length, 1);
    const decision = { id: pending.id, decision: "approved" };
    await assert.rejects(ledger(admin, "POST", owner).decide(decision, owner), LedgerForbidden);
    await assert.rejects(ledger(viewer, "POST").decide(decision, actor(viewer)), LedgerForbidden);
    assert.equal((await post("/" + id, admin, { action: "approval" })).status, 303);
    assert.equal((await ledger(viewer, "GET").read(actor(viewer))).entries.length, 1);
    await ledger(editor, "POST").decide(decision, actor(editor));
    assert.equal((await ledger(viewer, "GET").read(actor(viewer))).entries.length, 2);
    assert.equal((await post("/" + id, admin, { action: "member", email: viewer, role: "remove" })).status, 303);
    await assert.rejects(ledger(viewer, "GET").read(actor(viewer)), LedgerForbidden);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await db.close();
  }
});
