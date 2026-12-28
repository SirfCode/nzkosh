import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { createStore, LedgerConflict, LedgerForbidden } from "../server/store.mjs";
import { JAPAN_SET } from "../src/expense-sets.ts";
import { summarize } from "../src/ledger.ts";

const submitter = { subject: "google-user-1", name: "First participant" };
const reviewer = { subject: "google-user-2", name: "Second participant" };
const otherReviewer = { subject: "google-user-3", name: "Third participant" };
const approve = (store, id, actor = reviewer) => store.decide({ id, decision: "approved" }, actor);

test("migrates existing records to the TE tables and preserves isolated and combined balances", async () => {
  const db = new PGlite();
  const client = {
    release() {},
    async query(sql, values) {
      if (!values && sql.startsWith('CREATE TABLE IF NOT EXISTS "TE_expense_sets"')) return db.exec(sql);
      const result = await db.query(sql, values);
      return { rows: result.rows, rowCount: result.rows.length || result.affectedRows };
    },
  };
  const store = createStore({ ...client, connect: async () => client });
  const property = randomUUID();
  const japan = JAPAN_SET.id;
  const zero = { owner: 0, member2: 0, member3: 0 };
  const date = "2026-12-26";
  const detail = (payer, beneficiary, paise, kind = "expense") => ({
    kind, payer, beneficiaries: [beneficiary], description: "Synthetic fixture", category: kind === "expense" ? "Other" : "Settlement",
    amount: (paise / 100).toFixed(2), currency: "INR", rate: "1", paise, note: "Receipt reference",
  });
  const record = (set_id, details, created) => ({
    id: randomUUID(), date, created, revision: 2, set_id, details,
  });
  const old = record(null, detail("member2", "owner", 10001), 1);
  const olderPaid = record(null, detail("owner", "member2", 1000, "settlement"), 2);
  const propertyExpense = record(property, detail("owner", "member2", 7000), 3);
  const payload = {
    sets: [{ id: property, name: "Real estate", name_key: "real estate" }],
    entries: [old, olderPaid, propertyExpense],
    runs: [],
    revision: 4,
  };
  const summary = (workspace, scope) => summarize(workspace.entries.filter(row => row.setId === scope)).balances;
  try {
    await db.exec("CREATE TABLE existing_application_data (id integer); INSERT INTO existing_application_data VALUES (1);");
    await store.initialize();
    await store.initialize();
    assert.deepEqual((await store.importOnce(payload)).value, { sets: 1, entries: 3, combinedSettlements: 0 });
    assert.equal((await store.importOnce(payload)).status, 200);
    await assert.rejects(store.importOnce({ ...payload, revision: 5 }), LedgerConflict);
    await store.initialize();
    const initial = await store.read();
    assert.deepEqual(initial.entries.find(x => x.id === old.id), {
      ...old.details, id: old.id, created: 1, date, revision: 2, setId: japan,
    });
    assert.deepEqual(summary(initial, japan), { owner: -9001, member2: 9001, member3: 0 });
    assert.deepEqual(summary(initial, property), { owner: 7000, member2: -7000, member3: 0 });

    const manual = { id: randomUUID(), setId: japan, date, details: detail("owner", "member2", 2000, "settlement") };
    assert.equal((await store.saveEntry(manual, submitter)).status, 201);
    assert.equal((await store.saveEntry(manual, submitter)).status, 200);
    await assert.rejects(store.saveEntry({ ...manual, details: { ...manual.details, note: "Changed" } }, submitter), LedgerConflict);
    let afterManual = await store.read(submitter);
    assert.deepEqual(afterManual.entries, initial.entries);
    assert.equal(afterManual.revision, initial.revision);
    assert.equal(afterManual.requests[0].mine, true);
    assert.equal((await store.read(reviewer)).requests[0].mine, false);
    assert.equal(afterManual.requests[0].submittedBy, submitter.name);
    assert.equal(typeof afterManual.requests[0].submittedAt, "number");
    assert.equal(afterManual.requests[0].decision, null);
    assert.ok(!JSON.stringify(afterManual).includes(submitter.subject));
    await assert.rejects(approve(store, manual.id, { ...submitter, name: "Renamed" }), LedgerForbidden);
    assert.equal((await approve(store, manual.id)).status, 200);
    assert.equal((await approve(store, manual.id)).status, 200);
    await assert.rejects(approve(store, manual.id, otherReviewer), LedgerConflict);
    afterManual = await store.read();
    assert.deepEqual(summary(afterManual, japan), { owner: -7001, member2: 7001, member3: 0 });
    assert.deepEqual(summary(afterManual, property), summary(initial, property));
    assert.equal(afterManual.requests[0].decidedBy, reviewer.name);
    assert.ok(afterManual.requests[0].decidedAt >= afterManual.requests[0].submittedAt);

    const edit = {
      id: manual.id, requestId: randomUUID(), date, revision: 1, setId: japan,
      details: detail("owner", "member2", 3000, "settlement"),
    };
    await store.saveEntry(edit, reviewer);
    await assert.rejects(store.removeEntry({ id: manual.id, requestId: randomUUID(), revision: 1 }, submitter), LedgerConflict);
    assert.deepEqual(summary(await store.read(), japan), summary(afterManual, japan));
    await approve(store, edit.requestId, submitter);
    const afterEdit = await store.read();
    assert.equal(afterEdit.entries.find(entry => entry.id === manual.id).revision, 2);
    const editAudit = afterEdit.requests.find(request => request.id === edit.requestId);
    assert.equal(editAudit.before.paise, 2000);
    assert.equal(editAudit.after.paise, 3000);
    assert.equal(editAudit.submittedBy, reviewer.name);

    const deletion = { id: manual.id, requestId: randomUUID(), revision: 2 };
    await store.removeEntry(deletion, submitter);
    assert.equal((await store.read()).entries.length, 4);
    await approve(store, deletion.requestId);
    const afterDelete = await store.read();
    assert.equal(afterDelete.entries.length, 3);
    assert.equal(afterDelete.requests.find(request => request.id === deletion.requestId).before.paise, 3000);
    assert.equal(afterDelete.requests.filter(request => request.targetId === manual.id).length, 3);
    assert.deepEqual(summary(afterDelete, japan), summary(initial, japan));

    const discarded = { ...manual, id: randomUUID() };
    await store.saveEntry(discarded, submitter);
    await assert.rejects(store.decide({ id: discarded.id, decision: "withdrawn" }, reviewer), LedgerForbidden);
    await store.decide({ id: discarded.id, decision: "withdrawn" }, submitter);
    await assert.rejects(approve(store, discarded.id), LedgerConflict);

    await assert.rejects(store.recordCombined({ id: randomUUID(), revision: initial.revision }, submitter), LedgerConflict);
    const staleId = randomUUID();
    await store.recordCombined({ id: staleId, revision: afterDelete.revision }, submitter);
    const followup = { ...manual, id: randomUUID() };
    await store.saveEntry(followup, submitter);
    await approve(store, followup.id);
    await assert.rejects(approve(store, staleId), LedgerConflict);
    assert.equal((await store.read()).runs.length, 0);
    await store.decide({ id: staleId, decision: "declined" }, reviewer);

    const id = randomUUID();
    const revision = (await store.read()).revision;
    await store.recordCombined({ id, revision }, submitter);
    const proposed = (await store.read()).requests.find(request => request.id === id);
    assert.deepEqual(proposed.after.payments, [{ from: "owner", to: "member2", paise: 1 }]);
    assert.deepEqual(proposed.after.allocations.map(x => [x.setId, x.from, x.to, x.paise]), [
      [japan, "owner", "member2", 7001], [property, "member2", "owner", 7000],
    ]);
    assert.equal((await store.read()).runs.length, 0);
    await approve(store, id);
    let end = await store.read();
    assert.deepEqual(summary(end, japan), zero);
    assert.deepEqual(summary(end, property), zero);
    assert.equal(end.entries.filter(row => row.combinedId === id).length, 2);

    for (const setId of [japan, property]) {
      const expenseId = randomUUID();
      await store.saveEntry({
        id: expenseId, setId, date,
        details: setId === japan ? detail("member2", "owner", 42) : detail("owner", "member2", 42),
      }, submitter);
      await approve(store, expenseId);
    }
    const zeroNetId = randomUUID();
    await store.recordCombined({ id: zeroNetId, revision: (await store.read()).revision }, submitter);
    await approve(store, zeroNetId);
    end = await store.read();
    assert.deepEqual(end.runs.find(run => run.id === zeroNetId).payments, []);
    assert.deepEqual(summary(end, japan), zero);
    assert.deepEqual(summary(end, property), zero);
    assert.deepEqual((await db.query("SELECT id FROM existing_application_data")).rows, [{ id: 1 }]);
  } finally {
    await db.close();
  }
});

test("migration rolls back all inserted records if a later record cannot be added", async () => {
  const db = new PGlite();
  const client = {
    release() {},
    async query(sql, values) {
      if (!values && sql.startsWith('CREATE TABLE IF NOT EXISTS "TE_expense_sets"')) return db.exec(sql);
      const result = await db.query(sql, values);
      return { rows: result.rows, rowCount: result.rows.length || result.affectedRows };
    },
  };
  const store = createStore({ ...client, connect: async () => client });
  try {
    await store.initialize();
    const set = { id: randomUUID(), name: "Fixture", name_key: "fixture" };
    const bad = { id: randomUUID(), date: "2026-12-26", created: 1, revision: 1, set_id: randomUUID(), details: {} };
    await assert.rejects(store.importOnce({ sets: [set], entries: [bad], runs: [], revision: 1 }));
    assert.deepEqual(await store.read(), { sets: [JAPAN_SET], entries: [], runs: [], requests: [], revision: 0 });
  } finally {
    await db.close();
  }
});
