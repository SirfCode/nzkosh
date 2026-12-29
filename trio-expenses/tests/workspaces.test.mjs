import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import express from "express";
import { PGlite } from "@electric-sql/pglite";
import { apiError, ledgerRouter } from "../server/api.mjs";
import { createStore, LedgerForbidden } from "../server/store.mjs";
import { createWorkspaces } from "../server/workspaces.mjs";
import { moveTrioTables, useTrioSchema } from "../server/trio-schema.mjs";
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
  app.use("/ledger", async (req, _res, next) => {
    const { email } = req.session;
    const workspace = await workspaces.get(req.query.workspace, email);
    req.ledgerActor = { subject: email, name: email, participants: Object.keys(workspace.participants) };
    req.ledgerStore = workspaces.scopedStore(req.query.workspace, email, req.method, req.ledgerActor);
    next();
  }, ledgerRouter(null, () => true));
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
    const postLedger = body => fetch(new URL("/ledger?workspace=" + id, root), {
      method: "POST", headers: { "x-test-email": admin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const expense = { ...entry.details, id: entry.id, date: entry.date, setId: "japan-trip" };
    assert.equal((await postLedger(expense)).status, 400);
    const savedSet = await postLedger({ action: "updateSet", id: "japan-trip", name: "General", participants: ["owner", brother] });
    assert.equal(savedSet.status, 200);
    assert.deepEqual((await savedSet.json()).participants, ["owner", brother]);
    assert.equal((await postLedger(expense)).status, 201);
    const emptySet = randomUUID();
    assert.equal((await postLedger({ action: "createSet", id: emptySet, name: "Temporary", participants: [brother] })).status, 201);
    assert.equal((await postLedger({ action: "deleteSet", id: emptySet })).status, 200);
    assert.equal((await postLedger({ action: "deleteSet", id: "japan-trip" })).status, 409);
    assert.equal((await ledger(admin, "GET").read()).sets.some(set => set.id === emptySet), false);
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
    const privateBefore = await ledger(admin, "GET", owner).read(owner);
    const trioActor = actor(shishir);
    const trio = workspaces.scopedStore("trio", shishir, "POST", trioActor);
    const trioEntry = { ...entry, id: randomUUID(), details: { ...entry.details, beneficiaries: ["member2"] } };
    await trio.saveEntry(trioEntry, trioActor);
    const reviewer = actor(admin);
    const trioReviewer = workspaces.scopedStore("trio", admin, "POST", reviewer);
    await trioReviewer.decide({ id: trioEntry.id, decision: "approved" }, reviewer);
    await trio.saveEntry({ ...trioEntry, id: randomUUID() }, trioActor);
    const trioBefore = await trio.read(trioActor);
    assert.equal(trioBefore.entries.length, 1);
    assert.equal(trioBefore.requests.filter(request => !request.decision).length, 1);
    await moveTrioTables(pool);
    await moveTrioTables(pool);
    assert.deepEqual(await trio.read(trioActor), trioBefore);
    assert.deepEqual(await ledger(admin, "GET", owner).read(owner), privateBefore);
    const trioImportStore = createStore({ connect: () => pool.connect(), scope: useTrioSchema });
    assert.deepEqual((await trioImportStore.read()).entries, trioBefore.entries);
    const { rows: [locations] } = await client.query(`
      SELECT to_regclass('public."TE_ledger"') IS NULL AS public_ledger_removed,
             to_regclass('lk_trio."TE_ledger"') IS NOT NULL AS trio_ledger_present,
             to_regclass('public."LK_workspaces"') IS NOT NULL AS workspaces_still_public,
             to_regclass('public."LK_members"') IS NOT NULL AS members_still_public
    `);
    assert.deepEqual(locations, { public_ledger_removed: true, trio_ledger_present: true,
      workspaces_still_public: true, members_still_public: true });
    assert.equal((await post("/" + id, admin, { action: "member", email: viewer, role: "remove" })).status, 303);
    await assert.rejects(ledger(viewer, "GET").read(actor(viewer)), LedgerForbidden);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await db.close();
  }
});
