import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { allocatedEntries, JAPAN_SET, normalizeSetName, planCombined } from "../src/expense-sets.ts";

export const schema = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const snapshot = `
  SELECT
    (SELECT coalesce(jsonb_agg(to_jsonb(s) - 'name_key' ORDER BY name_key, id), '[]') FROM "TE_expense_sets" s) AS sets,
    (SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY date DESC, created DESC, id DESC), '[]') FROM "TE_ledger" l) AS entries,
    (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY date DESC, created DESC, id DESC), '[]') FROM "TE_combined_settlements" c) AS runs,
    (SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY submitted_at DESC, id DESC), '[]') FROM "TE_transaction_requests" t) AS requests,
    revision, import_digest
  FROM "TE_ledger_state" WHERE id = 1
`;

export class LedgerConflict extends Error {}
export class LedgerForbidden extends Error {}

export async function transact(pool, fn) {
  const conn = await pool.connect();
  try {
    await conn.query("BEGIN");
    await conn.query("SELECT pg_advisory_xact_lock($1, $2)", [81290417, 12026]);
    if (pool.scope) await pool.scope(conn);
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

function asRequest(row, actor) {
  return {
    id: row.id, targetId: row.target_id, action: row.action,
    before: row.before_data, after: row.after_data,
    submittedAt: Number(row.submitted_at), submittedBy: row.submitted_by,
    decision: row.decision, decidedAt: row.decided_at === null ? null : Number(row.decided_at),
    decidedBy: row.decided_by, mine: row.submitted_subject === actor?.subject,
    ...(row.decided_subject === "system:direct-post" && { postedDirectly: true }),
    baseRevision: row.base_revision === null ? null : Number(row.base_revision),
  };
}

function toWorkspace(row, actor, defaultSet = JAPAN_SET) {
  const runs = row.runs.map(({ id, date, created, details }) => ({ ...details, id, date, created: Number(created) }));
  return {
    sets: row.sets,
    entries: [...row.entries.map(asEntry), ...runs.flatMap(allocatedEntries)],
    runs,
    requests: row.requests.map(request => asRequest(request, actor)),
    revision: Number(row.revision),
    ...(actor?.role && { role: actor.role, approvalRequired: actor.approvalRequired, names: actor.names }),
  };
}

async function sameSnapshot(client) {
  const { rows: [row] } = await client.query(snapshot);
  return row;
}

const stale = () => new LedgerConflict("Balances changed after this plan was opened. Review the refreshed settlement and submit it again.");
const editConflict = () => new LedgerConflict("This entry changed in another session. Refresh the ledger and try again.");

async function findRequest(conn, id) {
  const { rows: [row] } = await conn.query('SELECT * FROM "TE_transaction_requests" WHERE id = $1', [id]);
  return row;
}

async function findEntry(conn, id) {
  const { rows: [row] } = await conn.query('SELECT to_jsonb(l) AS entry FROM "TE_ledger" l WHERE id = $1', [id]);
  return row ? asEntry(row.entry) : null;
}

function retryRequest(prior, actor, action, targetId) {
  if (prior.submitted_subject !== actor.subject || prior.action !== action || prior.target_id !== targetId) {
    throw editConflict();
  }
  return { status: 200, value: { id: prior.id } };
}

async function submit(conn, actor, { id, targetId, action, baseRevision = null, before = null, after = null, created = Date.now() }) {
  const { rowCount } = await conn.query(`
    INSERT INTO "TE_transaction_requests"
      (id, target_id, action, base_revision, before_data, after_data, submitted_at, submitted_by, submitted_subject)
    VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9)
    ON CONFLICT DO NOTHING
  `, [id, targetId, action, baseRevision, before && JSON.stringify(before), after && JSON.stringify(after),
    created, actor.name, actor.subject]);
  if (!rowCount) throw new LedgerConflict("There is already a request awaiting approval for this transaction.");
  if (actor.approvalRequired === false) {
    await applyRequest(conn, await findRequest(conn, id));
    await conn.query(`
      UPDATE "TE_transaction_requests"
      SET decision = 'approved', decided_at = $2, decided_by = 'Posted without approval', decided_subject = 'system:direct-post'
      WHERE id = $1
    `, [id, created]);
  }
  return { status: 201, value: { id } };
}

async function applyRequest(conn, request) {
  const { action, before_data: before, after_data: after, base_revision: base } = request;
  if (action === "combined") {
    const { rows: [state] } = await conn.query('SELECT revision FROM "TE_ledger_state" WHERE id = 1');
    if (Number(state.revision) !== Number(base)) throw stale();
    const { id, date, created, payments, allocations } = after;
    await conn.query('INSERT INTO "TE_combined_settlements" (id, date, created, details) VALUES ($1, $2, $3, $4::jsonb)',
      [id, date, created, JSON.stringify({ payments, allocations })]);
  } else if (action === "delete") {
    const { rowCount } = await conn.query('DELETE FROM "TE_ledger" WHERE id = $1 AND revision = $2', [before.id, base]);
    if (!rowCount) throw editConflict();
  } else {
    const { id, date, created, revision, setId, ...details } = after;
    const data = JSON.stringify(details);
    if (action === "edit") {
      const { rowCount } = await conn.query(
        'UPDATE "TE_ledger" SET date = $2, details = $3::jsonb, revision = $4 WHERE id = $1 AND revision = $5',
        [id, date, data, revision, base],
      );
      if (!rowCount) throw editConflict();
    } else {
      const { rowCount } = await conn.query(`
        INSERT INTO "TE_ledger" (id, date, created, set_id, details) VALUES ($1, $2, $3, $4, $5::jsonb)
        ON CONFLICT (id) DO NOTHING
      `, [id, date, created, setId === JAPAN_SET.id ? null : setId, data]);
      if (!rowCount) throw editConflict();
    }
  }
  await bump(conn);
}

export async function initializeSets(conn, defaultSet, participants) {
  await conn.query('ALTER TABLE "TE_ledger_state" ADD COLUMN IF NOT EXISTS sets_initialized boolean NOT NULL DEFAULT false');
  const { rowCount } = await conn.query('UPDATE "TE_ledger_state" SET sets_initialized = true WHERE id = 1 AND NOT sets_initialized');
  if (!rowCount) return;
  await conn.query('UPDATE "TE_expense_sets" SET participants = $1::jsonb', [JSON.stringify(participants)]);
  await conn.query(`INSERT INTO "TE_expense_sets" (id, name, name_key, participants)
    VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT DO NOTHING`,
  [defaultSet.id, defaultSet.name, normalizeSetName(defaultSet.name), JSON.stringify(participants)]);
}

export function createStore(pool, defaultSet = JAPAN_SET) {
  return {
    initialize: () => transact(pool, async client => {
      await client.query(schema);
      await initializeSets(client, defaultSet, defaultSet.participants);
    }),
    read: actor => transact(pool, async conn => toWorkspace(await sameSnapshot(conn), actor, defaultSet)),
    createSet: ({ id, name, nameKey, participants }) => transact(pool, async conn => {
      const { rows: [created] } = await conn.query(
        'INSERT INTO "TE_expense_sets" (id, name, name_key, participants) VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT DO NOTHING RETURNING id, name, participants',
        [id, name, nameKey, JSON.stringify(participants)],
      );
      if (created) return { status: 201, value: created };
      const { rows: [previous] } = await conn.query('SELECT id, name, participants FROM "TE_expense_sets" WHERE id = $1', [id]);
      if (previous?.name === name) return { status: 200, value: previous };
      throw new LedgerConflict("A set with that name already exists.");
    }),
    updateSet: ({ id, name, nameKey, participants }) => transact(pool, async conn => {
      const { rowCount: duplicateName } = await conn.query('SELECT 1 FROM "TE_expense_sets" WHERE name_key = $1 AND id <> $2', [nameKey, id]);
      if (duplicateName) throw new LedgerConflict("A set with that name already exists.");
      const { rows: entries } = await conn.query(`SELECT details FROM "TE_ledger" WHERE coalesce(set_id, 'japan-trip') = $1`, [id]);
      const { rows: allocations } = await conn.query(`SELECT a AS details FROM "TE_combined_settlements" c,
        jsonb_array_elements(coalesce(c.details->'allocations', '[]'::jsonb)) a WHERE a->>'setId' = $1`, [id]);
      const { rows: requests } = await conn.query(`SELECT coalesce(after_data, before_data) AS details FROM "TE_transaction_requests"
        WHERE decision IS NULL AND coalesce(after_data->>'setId', before_data->>'setId') = $1`, [id]);
      const used = new Set([
        ...entries.flatMap(row => [row.details.payer, ...(row.details.beneficiaries ?? [])]),
        ...allocations.flatMap(row => [row.details.from, row.details.to]),
        ...requests.flatMap(row => [row.details.payer, ...(row.details.beneficiaries ?? [])]),
      ]);
      if ([...used].some(person => !participants.includes(person))) {
        throw new LedgerConflict("A participant used by this set’s transactions cannot be removed.");
      }
      const { rows: [updated] } = await conn.query(
        'UPDATE "TE_expense_sets" SET name = $2, name_key = $3, participants = $4::jsonb WHERE id = $1 RETURNING id, name, participants',
        [id, name, nameKey, JSON.stringify(participants)],
      );
      if (!updated) throw new LedgerConflict("This expense set no longer exists.");
      return { status: 200, value: updated };
    }),
    removeSet: ({ id }) => transact(pool, async conn => {
      const { rows: [{ count }] } = await conn.query(`SELECT
        (SELECT count(*) FROM "TE_ledger" WHERE coalesce(set_id, 'japan-trip') = $1)
        + (SELECT count(*) FROM "TE_combined_settlements" WHERE EXISTS
          (SELECT 1 FROM jsonb_array_elements(coalesce(details->'allocations', '[]'::jsonb)) a WHERE a->>'setId' = $1))
        + (SELECT count(*) FROM "TE_transaction_requests" WHERE coalesce(after_data->>'setId', before_data->>'setId') = $1
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(after_data->'allocations', '[]'::jsonb)) a WHERE a->>'setId' = $1)) AS count`, [id]);
      if (Number(count)) throw new LedgerConflict("Remove this set’s transactions and approval history before deleting it.");
      const { rowCount } = await conn.query('DELETE FROM "TE_expense_sets" WHERE id = $1', [id]);
      if (!rowCount) throw new LedgerConflict("This expense set no longer exists.");
      return { status: 200, value: { id } };
    }),
    saveEntry: ({ id, date, revision, setId, details, requestId }, actor) => transact(pool, async conn => {
      const action = revision ? "edit" : "create";
      const proposalId = revision ? requestId : id;
      const prior = await findRequest(conn, proposalId);
      if (prior) {
        const requested = {
          ...prior.after_data, ...details, date,
          setId: setId ?? prior.after_data?.setId,
        };
        if ((revision && Number(prior.base_revision) !== revision) || !isDeepStrictEqual(prior.after_data, requested)) {
          throw editConflict();
        }
        return retryRequest(prior, actor, action, id);
      }
      const before = await findEntry(conn, id);
      const created = Date.now();
      if (revision) {
        if (!before || before.revision !== revision || (setId && setId !== before.setId)) throw editConflict();
        return submit(conn, actor, {
          id: proposalId, targetId: id, action, baseRevision: revision, before, created,
          after: { ...before, ...details, date, revision: revision + 1 },
        });
      }
      if (before) throw editConflict();
      if (setId) {
        const { rowCount } = await conn.query('SELECT 1 FROM "TE_expense_sets" WHERE id = $1', [setId]);
        if (!rowCount) throw new LedgerConflict("Choose an existing expense set.");
      }
      return submit(conn, actor, {
        id: proposalId, targetId: id, action, created,
        after: { ...details, id, date, created, revision: 1, setId: setId ?? JAPAN_SET.id },
      });
    }),
    removeEntry: ({ id, revision, requestId }, actor) => transact(pool, async conn => {
      const prior = await findRequest(conn, requestId);
      if (prior) {
        if (Number(prior.base_revision) !== revision) throw editConflict();
        return retryRequest(prior, actor, "delete", id);
      }
      const before = await findEntry(conn, id);
      if (!before || before.revision !== revision) throw editConflict();
      return submit(conn, actor, { id: requestId, targetId: id, action: "delete", baseRevision: revision, before });
    }),
    recordCombined: ({ id, revision }, actor) => transact(pool, async conn => {
      const prior = await findRequest(conn, id);
      if (prior) {
        if (Number(prior.base_revision) !== revision) throw stale();
        return retryRequest(prior, actor, "combined", id);
      }
      const workspace = toWorkspace(await sameSnapshot(conn), actor, defaultSet);
      if (workspace.revision !== revision) throw stale();
      if (workspace.runs.some(run => run.id === id)) throw editConflict();
      if (workspace.requests.some(request => request.action === "combined" && !request.decision)) {
        throw new LedgerConflict("There is already a combined settlement awaiting approval.");
      }
      const plan = planCombined(workspace.entries, workspace.sets, actor.participants);
      if (!plan.allocations.length) throw new LedgerConflict("There are no open balances to settle.");
      const created = Date.now();
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Auckland" }).format(new Date(created));
      const date = workspace.entries.reduce((latest, item) => item.date > latest ? item.date : latest, today);
      return submit(conn, actor, {
        id, targetId: id, action: "combined", baseRevision: revision, created, after: { ...plan, id, date, created },
      });
    }),
    decide: ({ id, decision }, actor) => transact(pool, async conn => {
      const request = await findRequest(conn, id);
      if (!request) throw new LedgerConflict("This request is unavailable. Refresh the ledger.");
      const mine = request.submitted_subject === actor.subject;
      if (mine && decision !== "withdrawn") throw new LedgerForbidden("Another participant must review your request.");
      if (!mine && decision === "withdrawn") throw new LedgerForbidden("Only the submitter can withdraw this request.");
      if (request.decision) {
        if (request.decision === decision && request.decided_subject === actor.subject) return { status: 200, value: { id } };
        throw new LedgerConflict("This request has already been reviewed. Refresh the ledger.");
      }
      if (decision === "approved") await applyRequest(conn, request);
      await conn.query(`
        UPDATE "TE_transaction_requests" SET decision = $2, decided_at = $3, decided_by = $4, decided_subject = $5 WHERE id = $1
      `, [id, decision, Date.now(), actor.name, actor.subject]);
      return { status: 200, value: { id } };
    }),
    importOnce: payload => transact(pool, async conn => {
      const target = await sameSnapshot(conn);
      const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
      const totals = { sets: payload.sets.length, entries: payload.entries.length, combinedSettlements: payload.runs.length };
      if (target.import_digest === digest) return { status: 200, value: totals };
      if (target.import_digest || target.sets.some(set => set.id !== defaultSet.id) || target.entries.length || target.runs.length || target.requests.length) {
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
