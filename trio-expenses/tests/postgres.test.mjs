import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { createStore, LedgerConflict } from "../server/store.mjs";
import { JAPAN_SET } from "../src/expense-sets.ts";
import { summarize } from "../src/ledger.ts";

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
    const initial = await store.read();
    assert.deepEqual(initial.entries.find(x => x.id === old.id), {
      ...old.details, id: old.id, created: 1, date, revision: 2, setId: japan,
    });
    assert.deepEqual(summary(initial, japan), { owner: -9001, member2: 9001, member3: 0 });
    assert.deepEqual(summary(initial, property), { owner: 7000, member2: -7000, member3: 0 });

    const manual = await store.saveEntry({ id: randomUUID(), setId: japan, date, details: detail("owner", "member2", 2000, "settlement") });
    assert.equal(manual.status, 201);
    const afterManual = await store.read();
    assert.deepEqual(summary(afterManual, property), summary(initial, property));
    await assert.rejects(store.recordCombined({ id: randomUUID(), revision: initial.revision }), LedgerConflict);
    const id = randomUUID();
    const run = await store.recordCombined({ id, revision: afterManual.revision });
    assert.deepEqual(run.value.payments, [{ from: "owner", to: "member2", paise: 1 }]);
    assert.deepEqual(run.value.allocations.map(x => [x.setId, x.from, x.to, x.paise]), [
      [japan, "owner", "member2", 7001], [property, "member2", "owner", 7000],
    ]);
    assert.equal((await store.recordCombined({ id, revision: afterManual.revision })).status, 200);
    let end = await store.read();
    assert.deepEqual(summary(end, japan), zero);
    assert.deepEqual(summary(end, property), zero);
    assert.equal(end.entries.filter(row => row.combinedId === id).length, 2);

    await store.saveEntry({ id: randomUUID(), setId: japan, date, details: detail("member2", "owner", 42) });
    await store.saveEntry({ id: randomUUID(), setId: property, date, details: detail("owner", "member2", 42) });
    const zeroNet = await store.recordCombined({ id: randomUUID(), revision: (await store.read()).revision });
    assert.deepEqual(zeroNet.value.payments, []);
    end = await store.read();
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
    assert.deepEqual(await store.read(), { sets: [JAPAN_SET], entries: [], runs: [], revision: 0 });
  } finally {
    await db.close();
  }
});
