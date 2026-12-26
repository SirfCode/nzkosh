import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { allocatedEntries, JAPAN_SET, planCombined } from "../src/expense-sets.ts";

const schema = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const snapshot = `
  SELECT
    (SELECT coalesce(jsonb_agg(to_jsonb(s) - 'name_key' ORDER BY name_key, id), '[]') FROM "TE_expense_sets" s) AS sets,
    (SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY date DESC, created DESC, id DESC), '[]') FROM "TE_ledger" l) AS entries,
    (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY date DESC, created DESC, id DESC), '[]') FROM "TE_combined_settlements" c) AS runs,
    revision, import_digest
  FROM "TE_ledger_state" WHERE id = 1
`;

export class LedgerConflict extends Error {}

async function transact(pool, fn) {
  const conn = await pool.connect();
  try {
    await conn.query("BEGIN");
    await conn.query("SELECT pg_advisory_xact_lock($1, $2)", [81290417, 12026]);
    const result = await fn(conn);
    await conn.query("COMMIT");
    return result;
  } catch (error) {
    await conn.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
}

async function bump(conn) {
  await conn.query('UPDATE "TE_ledger_state" SET revision = revision + 1 WHERE id = 1');
}

function asEntry(row) {
  return {
    ...row.details, id: row.id, date: row.date, created: Number(row.created), revision: row.revision,
    setId: row.set_id ?? JAPAN_SET.id,
  };
}

function toWorkspace(row) {
  const runs = row.runs.map(({ id, date, created, details }) => ({ ...details, id, date, created: Number(created) }));
  return {
    sets: [JAPAN_SET, ...row.sets],
    entries: [...row.entries.map(asEntry), ...runs.flatMap(allocatedEntries)],
    runs,
    revision: Number(row.revision),
  };
}

async function sameSnapshot(client) {
  const { rows: [row] } = await client.query(snapshot);
  return row;
}

const stale = () => new LedgerConflict("Balances changed after this plan was opened. Review the refreshed settlement before recording it.");
const editConflict = () => new LedgerConflict("This entry changed in another session. Refresh the ledger and try again.");

export function createStore(pool) {
  return {
    initialize: () => transact(pool, client => client.query(schema)),
    read: async () => toWorkspace(await sameSnapshot(pool)),
    createSet: ({ id, name, nameKey }) => transact(pool, async conn => {
      const { rows: [created] } = await conn.query(
        'INSERT INTO "TE_expense_sets" (id, name, name_key) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id, name',
        [id, name, nameKey],
      );
      if (created) return { status: 201, value: created };
      const { rows: [previous] } = await conn.query('SELECT id, name FROM "TE_expense_sets" WHERE id = $1', [id]);
      if (previous?.name === name) return { status: 200, value: previous };
      throw new LedgerConflict("A set with that name already exists.");
    }),
    saveEntry: ({ id, date, revision, setId, details }) => transact(pool, async conn => {
      if (revision) {
        const { rows: [updated] } = await conn.query(`
          UPDATE "TE_ledger" SET date = $2, details = $3::jsonb, revision = revision + 1
          WHERE id = $1 AND revision = $4 AND ($5::text IS NULL OR coalesce(set_id, $6) = $5)
          RETURNING to_jsonb("TE_ledger") AS entry
        `, [id, date, JSON.stringify(details), revision, setId ?? null, JAPAN_SET.id]);
        if (!updated) throw editConflict();
        await bump(conn);
        return { status: 200, value: asEntry(updated.entry) };
      }

      const storedSet = setId === JAPAN_SET.id ? null : setId ?? null;
      if (storedSet) {
        const { rowCount } = await conn.query('SELECT 1 FROM "TE_expense_sets" WHERE id = $1', [storedSet]);
        if (!rowCount) throw new LedgerConflict("Choose an existing expense set.");
      }
      const data = JSON.stringify(details);
      const { rows: [created] } = await conn.query(`
        INSERT INTO "TE_ledger" (id, date, created, set_id, details) VALUES ($1, $2, $3, $4, $5::jsonb)
        ON CONFLICT (id) DO NOTHING RETURNING to_jsonb("TE_ledger") AS entry
      `, [id, date, Date.now(), storedSet, data]);
      if (created) {
        await bump(conn);
        return { status: 201, value: asEntry(created.entry) };
      }
      const { rows: [retry] } = await conn.query(`
        SELECT to_jsonb(l) AS entry FROM "TE_ledger" l
        WHERE id = $1 AND date = $2 AND details = $3::jsonb AND set_id IS NOT DISTINCT FROM $4::text
      `, [id, date, data, storedSet]);
      if (!retry) throw editConflict();
      return { status: 200, value: asEntry(retry.entry) };
    }),
    removeEntry: ({ id, revision }) => transact(pool, async conn => {
      const { rowCount } = await conn.query('DELETE FROM "TE_ledger" WHERE id = $1 AND revision = $2', [id, revision]);
      if (!rowCount) throw editConflict();
      await bump(conn);
      return { status: 200, value: { id } };
    }),
    recordCombined: ({ id, revision }) => transact(pool, async conn => {
      const workspace = toWorkspace(await sameSnapshot(conn));
      const previous = workspace.runs.find(run => run.id === id);
      if (previous) return { status: 200, value: previous };
      if (workspace.revision !== revision) throw stale();
      const plan = planCombined(workspace.entries, workspace.sets);
      if (!plan.allocations.length) throw new LedgerConflict("There are no open balances to settle.");
      const created = Date.now();
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Auckland" }).format(new Date(created));
      const date = workspace.entries.reduce((latest, item) => item.date > latest ? item.date : latest, today);
      await conn.query('INSERT INTO "TE_combined_settlements" (id, date, created, details) VALUES ($1, $2, $3, $4::jsonb)',
        [id, date, created, JSON.stringify(plan)]);
      await bump(conn);
      return { status: 201, value: { ...plan, id, date, created } };
    }),
    importOnce: payload => transact(pool, async conn => {
      const target = await sameSnapshot(conn);
      const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
      const totals = { sets: payload.sets.length, entries: payload.entries.length, combinedSettlements: payload.runs.length };
      if (target.import_digest === digest) return { status: 200, value: totals };
      if (target.import_digest || target.sets.length || target.entries.length || target.runs.length) {
        throw new LedgerConflict("Trio Expenses already contains data.");
      }
      for (const row of payload.sets) {
        await conn.query('INSERT INTO "TE_expense_sets" (id, name, name_key) VALUES ($1, $2, $3)', [row.id, row.name, row.name_key]);
      }
      for (const row of payload.entries) {
        await conn.query('INSERT INTO "TE_ledger" (id, date, created, revision, details, set_id) VALUES ($1, $2, $3, $4, $5::jsonb, $6)',
          [row.id, row.date, row.created, row.revision, JSON.stringify(row.details), row.set_id]);
      }
      for (const row of payload.runs) {
        await conn.query('INSERT INTO "TE_combined_settlements" (id, date, created, details) VALUES ($1, $2, $3, $4::jsonb)',
          [row.id, row.date, row.created, JSON.stringify(row.details)]);
      }
      await conn.query('UPDATE "TE_ledger_state" SET revision = $1, import_digest = $2 WHERE id = 1',
        [payload.revision, digest]);
      return { status: 201, value: totals };
    }),
  };
}
