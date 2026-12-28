import { schema as ledgerSchemaSql, transact } from "./store.mjs";

const tables = [
  "TE_expense_sets",
  "TE_ledger",
  "TE_combined_settlements",
  "TE_ledger_state",
  "TE_transaction_requests",
];

export async function useTrioSchema(conn) {
  const { rows: [row] } = await conn.query(`
    SELECT to_regclass('lk_trio."TE_ledger_state"') IS NOT NULL AS moved
  `);
  const schema = row.moved ? "lk_trio" : "public";
  await conn.query(`SET LOCAL search_path TO ${schema}, pg_catalog`);
  return schema;
}

async function ledgerTables(conn) {
  const { rows } = await conn.query(`
    SELECT n.nspname AS schema_name, c.relname AS table_name, c.oid::text AS oid
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'lk_trio') AND c.relname = ANY($1::text[]) AND c.relkind = 'r'
  `, [tables]);
  return rows;
}

export async function moveTrioTables(pool) {
  await transact(pool, async conn => {
    const before = await ledgerTables(conn);
    if (before.length === tables.length && before.every(row => row.schema_name === "lk_trio")) return;
    if (before.length === 0) {
      const { rows: [row] } = await conn.query(`
        SELECT to_regclass('public."LK_workspaces"') IS NOT NULL AS existing_install
      `);
      if (!row.existing_install) {
        await conn.query("CREATE SCHEMA IF NOT EXISTS lk_trio");
        await conn.query("SET LOCAL search_path TO lk_trio, pg_catalog");
        await conn.query(ledgerSchemaSql);
        return;
      }
    }
    if (before.length !== tables.length || before.some(row => row.schema_name !== "public")) {
      throw new Error("Trio migration stopped because the source and destination tables are incomplete or overlap.");
    }
    await conn.query("SET LOCAL lock_timeout = '4s'");
    await conn.query("CREATE SCHEMA IF NOT EXISTS lk_trio");
    for (const table of tables) await conn.query(`ALTER TABLE public."${table}" SET SCHEMA lk_trio`);
    const after = await ledgerTables(conn);
    const moved = new Map(after.map(row => [row.table_name, row.oid]));
    if (after.length !== tables.length || after.some(row => row.schema_name !== "lk_trio") ||
        before.some(row => moved.get(row.table_name) !== row.oid)) {
      throw new Error("Trio migration stopped because the destination tables could not be verified.");
    }
  });
}
