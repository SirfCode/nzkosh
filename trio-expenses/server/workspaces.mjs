import { randomUUID, timingSafeEqual } from "node:crypto";
import { Router, urlencoded } from "express";
import { z } from "zod";
import { createStore, initializeSets, LedgerConflict, LedgerForbidden, schema, transact } from "./store.mjs";
import { JAPAN_SET } from "../src/expense-sets.ts";
import { participantOrder } from "../src/ledger.ts";
import { useTrioSchema } from "./trio-schema.mjs";

const SUPER_ADMIN = "glidekosh@gmail.com";
const TRIO_ADMIN = "sirfshishir@gmail.com";
const TRIO = "trio";
const emailField = z.string().trim().toLowerCase().email().max(254).regex(/^[a-z0-9](?:[a-z0-9.]*[a-z0-9])?@gmail\.com$/);
const label = z.string().trim().min(1).max(80);
const settingsTable = 'public."LK_workspaces"';
const memberTable = 'public."LK_members"';
const workspaceId = /^(?:trio|[a-f0-9]{32})$/;
const writable = role => role === "admin" || role === "editor";
const escape = value => String(value).replace(/[&<>"']/g, char =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

export function validFormToken(req) {
  const expected = req.session?.formToken;
  const submitted = req.body?.formToken;
  const tokenPattern = /^[a-f0-9]{64}$/;
  if (typeof expected !== "string" || typeof submitted !== "string" ||
      !tokenPattern.test(expected) || !tokenPattern.test(submitted)) return false;
  return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(submitted, "hex"));
}

const formTokenInput = req => `<input type="hidden" name="formToken" value="${escape(req.session.formToken)}">`;

export function createWorkspaces(pool, profile, existingEmails) {
  async function get(id, email, client = pool) {
    if (!workspaceId.test(id)) return null;
    const { rows: [row] } = await client.query(`
      SELECT w.*, CASE WHEN $3 THEN 'admin' ELSE m.role END AS role FROM ${settingsTable} w
      LEFT JOIN ${memberTable} m ON m.workspace_id = w.id AND m.email = $2
      WHERE w.id = $1 AND ($3 OR m.email IS NOT NULL)
    `, [id, email, email === SUPER_ADMIN]);
    return row ?? null;
  }

  async function access(email) {
    if (email === SUPER_ADMIN) return true;
    const { rowCount } = await pool.query(`SELECT 1 FROM ${memberTable} WHERE email = $1 LIMIT 1`, [email]);
    return Boolean(rowCount);
  }

  async function initialize() {
    await transact(pool, async conn => {
      await conn.query(`
        CREATE TABLE IF NOT EXISTS ${settingsTable} (
          id text PRIMARY KEY, name text NOT NULL, approval_required boolean NOT NULL DEFAULT false,
          participants jsonb NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ${memberTable} (
          workspace_id text REFERENCES ${settingsTable}(id), email text NOT NULL,
          role text NOT NULL CHECK (role IN ('admin', 'editor', 'viewer')), PRIMARY KEY (workspace_id, email)
        );
      `);
      const inserted = await conn.query(`
        INSERT INTO ${settingsTable} (id, name, approval_required, participants)
        VALUES ('trio', 'Trio Expenses', true, $1::jsonb) ON CONFLICT DO NOTHING
      `, [JSON.stringify(profile)]);
      if (inserted.rowCount) for (const email of new Set([...existingEmails, TRIO_ADMIN])) {
        await conn.query(`INSERT INTO ${memberTable} VALUES ('trio', $1, $2)`,
          [email, email === TRIO_ADMIN ? "admin" : "editor"]);
      }
      const { rows } = await conn.query(`SELECT id, participants FROM ${settingsTable}`);
      for (const row of rows) {
        if (row.id === TRIO) await useTrioSchema(conn);
        else {
          if (!workspaceId.test(row.id)) throw new Error("Invalid workspace ID.");
          await conn.query(`SET LOCAL search_path TO "lk_${row.id}", pg_catalog`);
        }
        await conn.query(schema);
        await initializeSets(conn, row.id === TRIO ? JAPAN_SET : { ...JAPAN_SET, name: "General" },
          participantOrder(row.participants));
      }
    });
  }

  function scopedStore(id, email, method, actor) {
    return createStore({
      connect: () => pool.connect(),
      async scope(conn) {
        const current = await get(id, email, conn);
        if (!current || (method !== "GET" && !writable(current.role))) {
          throw new LedgerForbidden("You don’t have permission to perform this action.");
        }
        actor.approvalRequired = current.approval_required;
        actor.participants = participantOrder(current.participants);
        actor.role = current.role;
        actor.names = current.participants;
        if (id === TRIO) await useTrioSchema(conn);
        else await conn.query(`SET LOCAL search_path TO "lk_${id}", pg_catalog`);
      },
    }, id === TRIO ? JAPAN_SET : { id: JAPAN_SET.id, name: "General" });
  }

  function router(root, version) {
    const routes = Router();
    const page = (res, title, content, action = "") => res.type("html").send(`<!doctype html><html lang="en"><head>
      <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>${escape(title)} · LedgerKosh</title>
      <link rel="stylesheet" href="${root}/workspace-settings.css"></head><body>
      <header class="topbar"><div class="frame topbar-inner">
        <a class="brand" href="${root}/workspaces"><span aria-hidden="true">¥</span>LedgerKosh</a>
        <small class="version">v${escape(version)}</small>
      </div></header>
      <main class="frame"><div class="page-title"><h1>${escape(title)}</h1>${action}</div>${content}</main></body></html>`);
    routes.get("/", async (req, res) => {
      const isPlatformAdmin = req.session.email === SUPER_ADMIN;
      const { rows } = await pool.query(`
        SELECT w.id, w.name, CASE WHEN $2 THEN 'admin' ELSE m.role END AS role FROM ${settingsTable} w
        LEFT JOIN ${memberTable} m ON m.workspace_id = w.id AND m.email = $1
        WHERE $2 OR m.email IS NOT NULL ORDER BY w.name, w.id
      `, [req.session.email, isPlatformAdmin]);
      const links = rows.map(row => `<li><a href="${root}/?workspace=${row.id}">${escape(row.name)}</a>
        <span class="role role-${row.role}">${row.role}</span>
        ${row.role === "admin" ? `<a class="settings-link" href="${root}/workspaces/${row.id}">Settings</a>` : ""}</li>`).join("");
      const create = isPlatformAdmin ? `<section class="card"><h2>Create workspace</h2><form method="post" action="${root}/workspaces">
        ${formTokenInput(req)}
        <label>Workspace name <input name="name" required maxlength="80"></label>
        <label>Admin Gmail address <input name="email" type="email" required></label>
        <label>First participant name <input name="participant" required maxlength="80"></label>
        <button>Create workspace</button></form></section>` : "";
      page(res, "Workspaces", (links ? `<ul class="directory card">${links}</ul>` : "<p>You don’t have any workspace memberships.</p>")
        + create, `<form method="post" action="${root}/logout">${formTokenInput(req)}<button class="secondary">Sign out</button></form>`);
    });
    routes.use(urlencoded({ extended: false, limit: "8kb" }));
    routes.use((req, res, next) => {
      if (req.method === "POST" && !validFormToken(req)) {
        return page(res.status(403), "Refresh the workspace form",
          `<p>This form has expired. <a href="${root}/workspaces">Return to Workspaces</a> and try again.</p>`);
      }
      next();
    });
    routes.post("/", async (req, res) => {
      if (req.session.email !== SUPER_ADMIN) throw new LedgerForbidden("Only the platform admin can create workspaces.");
      const { name, email, participant } = z.object({ name: label, email: emailField, participant: label }).parse(req.body);
      const id = randomUUID().replaceAll("-", "");
      await transact(pool, async conn => {
        await conn.query(`INSERT INTO ${settingsTable} (id, name, participants) VALUES ($1, $2, $3::jsonb)`,
          [id, name, JSON.stringify({ owner: participant })]);
        await conn.query(`INSERT INTO ${memberTable} VALUES ($1, $2, 'admin')`, [id, email]);
        await conn.query(`CREATE SCHEMA "lk_${id}"; SET LOCAL search_path TO "lk_${id}", pg_catalog;`);
        await conn.query(schema);
        await initializeSets(conn, { ...JAPAN_SET, name: "General" }, ["owner"]);
      });
      res.redirect(303, root + "/workspaces");
    });
    routes.get("/:id", async (req, res) => {
      const row = await get(req.params.id, req.session.email);
      if (row?.role !== "admin") return res.sendStatus(403);
      const { rows } = await pool.query(`SELECT email, role FROM ${memberTable} WHERE workspace_id = $1 ORDER BY email`, [row.id]);
      const accounts = rows.map(member => `<li><span class="email">${escape(member.email)}</span>
        <span class="role role-${member.role}">${member.role}</span></li>`).join("");
      const participants = Object.values(row.participants).map(name =>
        `<li><span class="avatar" aria-hidden="true">${escape(Array.from(name)[0]?.toUpperCase() ?? "")}</span>${escape(name)}</li>`).join("");
      page(res, row.name + " settings", `
        <section class="card approval" aria-labelledby="approval-heading">
          <div><h2 id="approval-heading">Transaction approval</h2>
          <p>${row.approval_required ? "New transactions, edits, and deletions need approval from another editor." : "New transactions, edits, and deletions post immediately."}</p></div>
          <form method="post">${formTokenInput(req)}<input type="hidden" name="action" value="approval">
            <label class="check"><input type="checkbox" name="required" ${row.approval_required ? "checked" : ""}> Require approval</label>
            <button class="secondary">Save setting</button>
          </form>
        </section>
        <div class="settings-grid">
          <section class="card" aria-labelledby="participants-heading">
            <h2 id="participants-heading">Participants</h2><p>Names you can use in transactions.</p>
            <ul class="rows">${participants}</ul>
            <form class="card-form" method="post">${formTokenInput(req)}<input type="hidden" name="action" value="participant">
              <label>Participant name <input name="name" required maxlength="80" autocomplete="off"></label>
              <button>Add participant</button>
            </form>
          </section>
          <section class="card" aria-labelledby="access-heading">
            <h2 id="access-heading">Sign-in access</h2><p>People who can open this workspace.</p>
            <ul class="rows">${accounts}</ul>
            <form class="card-form" method="post">${formTokenInput(req)}<input type="hidden" name="action" value="member">
              <div class="access-fields"><label>Gmail address <input name="email" type="email" required autocomplete="off"></label>
              <label>Access <select name="role"><option value="viewer">Viewer</option><option value="editor">Editor</option><option value="remove">Remove access</option></select></label></div>
              <button>Update access</button>
            </form>
          </section>
        </div>`, `<a class="button secondary" href="${root}/?workspace=${row.id}">Open ledger <span aria-hidden="true">↗</span></a>`);
    });
    routes.post("/:id", async (req, res) => {
      const id = req.params.id;
      await transact(pool, async conn => {
        const row = await get(id, req.session.email, conn);
        if (row?.role !== "admin") throw new LedgerForbidden("Only a workspace admin can change its settings.");
        const action = z.enum(["approval", "participant", "member"]).parse(req.body.action);
        if (action === "participant") {
          const name = label.parse(req.body.name);
          if (Object.keys(row.participants).length >= 50) throw new LedgerConflict("A workspace can have up to 50 participants.");
          if (Object.values(row.participants).some(existing => existing.toLowerCase() === name.toLowerCase())) {
            throw new LedgerConflict("A participant with that name already exists.");
          }
          row.participants["p_" + randomUUID()] = name;
          await conn.query(`UPDATE ${settingsTable} SET participants = $2::jsonb WHERE id = $1`, [id, JSON.stringify(row.participants)]);
          return;
        }
        if (action === "member") {
          const { email, role } = z.object({ email: emailField, role: z.enum(["viewer", "editor", "remove"]) }).parse(req.body);
          const current = await get(id, email, conn);
          if (current?.role === "admin") throw new LedgerConflict("The workspace admin’s access cannot be changed here.");
          if (role === "remove") await conn.query(`DELETE FROM ${memberTable} WHERE workspace_id = $1 AND email = $2`, [id, email]);
          else await conn.query(`
            INSERT INTO ${memberTable} VALUES ($1, $2, $3)
            ON CONFLICT (workspace_id, email) DO UPDATE SET role = excluded.role
          `, [id, email, role]);
        }
        const required = action === "approval" ? req.body.required === "on" : row.approval_required;
        const { rowCount } = await conn.query(`SELECT 1 FROM ${memberTable} WHERE workspace_id = $1 AND role IN ('admin', 'editor') LIMIT 2`, [id]);
        if (required && rowCount < 2) throw new LedgerConflict("Approval requires at least two admins or editors.");
        if (action === "approval") await conn.query(`UPDATE ${settingsTable} SET approval_required = $2 WHERE id = $1`, [id, required]);
      });
      res.redirect(303, root + "/workspaces/" + id);
    });
    return routes;
  }
  return { access, get, initialize, router, scopedStore };
}
