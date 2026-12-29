import { Router, json } from "express";
import { z } from "zod";
import { categories, currencies, people, toPaise, validDate } from "../src/ledger.ts";
import { JAPAN_SET, ledgerParticipants, normalizeSetName } from "../src/expense-sets.ts";
import { LedgerConflict, LedgerForbidden } from "./store.mjs";

const person = z.enum(people);
const safeInt = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const date = z.string().refine(validDate);
const setIdSchema = z.union([z.literal(JAPAN_SET.id), z.string().uuid()]);
const fields = z.object({
  kind: z.enum(["expense", "settlement"]),
  description: z.string().trim().min(1).max(120),
  payer: z.string(),
  beneficiaries: z.array(z.string()).min(1).max(50),
  category: z.enum([...categories, "Settlement"]),
  amount: z.string().trim().max(16),
  currency: z.enum(currencies),
  rate: z.string().trim().max(24),
  note: z.string().trim().max(2000),
});
const uuid = z.string().uuid();
const setParticipants = z.array(z.string()).min(1).max(50).refine(items => new Set(items).size === items.length);
const entryRevision = z.number().int().positive().max(2147483646);
const transaction = fields.extend({
  id: z.string().uuid(),
  date,
  revision: entryRevision.optional(),
  requestId: uuid.optional(),
  setId: setIdSchema.optional(),
}).refine(item => !item.revision || Boolean(item.requestId));

const payment = z.object({ from: person, to: person, paise: safeInt.positive() })
  .refine(item => item.from !== item.to);
const allocation = z.object({ from: person, to: person, paise: safeInt.positive(), setId: setIdSchema })
  .refine(item => item.from !== item.to);
const sourceData = z.object({
  sets: z.array(z.object({
    id: z.string().uuid(), name: z.string().min(1).max(80), name_key: z.string().min(1),
  })),
  entries: z.array(z.object({
    id: z.string().uuid(), date, created: safeInt, revision: z.number().int().positive().max(2147483647),
    set_id: z.string().uuid().nullable(), details: fields.extend({ payer: person, beneficiaries: z.array(person).min(1).max(3), paise: safeInt.positive() }),
  })),
  runs: z.array(z.object({
    id: z.string().uuid(), date, created: safeInt,
    details: z.object({ payments: z.array(payment), allocations: z.array(allocation).min(1) }),
  })),
  revision: safeInt,
});

function respond(res, outcome) {
  res.status(outcome.status).json(outcome.value);
}

function ledgerActor(req) {
  return req.ledgerActor ?? { subject: req.session.googleSub, name: req.session.name || req.session.email };
}

export function ledgerRouter(store, sameOrigin) {
  const router = Router();
  const storeFor = req => req.ledgerStore ?? store;
  router.get("/", async (req, res) => res.json(await storeFor(req).read(ledgerActor(req))));
  router.use((req, res, next) => {
    if (!sameOrigin(req)) return res.status(403).json({ error: "Open LedgerKosh to update the ledger." });
    next();
  }, json({ limit: "24kb" }));
  router.post("/", async (req, res) => {
    const actor = ledgerActor(req);
    if (req.body?.action === "decide") {
      const parsed = z.object({ id: uuid, decision: z.enum(["approved", "declined", "withdrawn"]) }).parse(req.body);
      return respond(res, await storeFor(req).decide(parsed, actor));
    }
    if (req.body?.action === "createSet") {
      const { id, name, participants } = z.object({ id: z.string().uuid(), name: z.string().trim().min(1).max(80), participants: setParticipants }).parse(req.body);
      if (participants.some(id => !(actor.participants ?? people).includes(id))) return res.status(400).json({ error: "Choose available participants." });
      const nameKey = normalizeSetName(name);
      if (!nameKey || [normalizeSetName(JAPAN_SET.name), "general", "all sets"].includes(nameKey)) {
        return res.status(400).json({ error: "Choose a different set name." });
      }
      return respond(res, await storeFor(req).createSet({ id, name, nameKey, participants }));
    }
    if (req.body?.action === "updateSet") {
      const { id, name, participants } = z.object({ id: setIdSchema, name: z.string().trim().min(1).max(80), participants: setParticipants }).parse(req.body);
      if (participants.some(id => !(actor.participants ?? people).includes(id))) return res.status(400).json({ error: "Choose available participants." });
      const nameKey = normalizeSetName(name);
      if (!nameKey || nameKey === "all sets") return res.status(400).json({ error: "Choose a different set name." });
      return respond(res, await storeFor(req).updateSet({ id, name, nameKey, participants }));
    }
    if (req.body?.action === "deleteSet") {
      const { id } = z.object({ id: setIdSchema }).parse(req.body);
      return respond(res, await storeFor(req).removeSet({ id }));
    }
    if (req.body?.action === "recordCombined") {
      const parsed = z.object({ id: z.string().uuid(), revision: safeInt }).parse(req.body);
      return respond(res, await storeFor(req).recordCombined(parsed, actor));
    }
    const { id, date, revision, setId, requestId, ...details } = transaction.parse(req.body);
    const workspace = await storeFor(req).read(actor);
    const previous = revision ? workspace.entries.find(entry => entry.id === id) : undefined;
    const scope = setId ?? previous?.setId ?? JAPAN_SET.id;
    const active = workspace.sets.find(item => item.id === scope);
    if (!active) return res.status(400).json({ error: "Choose an existing expense set." });
    const eligibleHistory = details.kind === "settlement"
      ? workspace.entries.filter(entry => entry.setId === scope)
      : previous?.setId === scope ? [previous] : [];
    const participants = ledgerParticipants(eligibleHistory, active.participants, actor.participants ?? people);
    if (![details.payer, ...details.beneficiaries].every(person => participants.includes(person))) {
      return res.status(400).json({ error: "Choose participants configured for this expense set." });
    }
    details.beneficiaries = participants.filter(person => details.beneficiaries.includes(person));
    const settlement = details.kind === "settlement";
    if (settlement && (details.beneficiaries.length !== 1 || details.beneficiaries[0] === details.payer)) {
      return res.status(400).json({ error: "Choose a recipient other than the payer." });
    }
    if ((details.category === "Settlement") !== settlement) return res.status(400).json({ error: "Choose a valid category." });
    if (details.currency === "INR") details.rate = "1";
    const paise = toPaise(details.amount, details.rate);
    if (paise === null) return res.status(400).json({ error: "Enter a valid amount and exchange rate." });
    return respond(res, await storeFor(req).saveEntry({ id, date, revision, requestId, setId, details: { ...details, paise } }, actor));
  });
  router.delete("/", async (req, res) => respond(res, await storeFor(req).removeEntry(
    z.object({ id: uuid, revision: entryRevision, requestId: uuid }).parse(req.body), ledgerActor(req),
  )));
  return router;
}

export function importRouter(store, authorize) {
  const router = Router();
  router.post("/", authorize, json({ limit: "2mb" }), async (req, res) =>
    respond(res, await store.importOnce(sourceData.parse(req.body))),
  );
  return router;
}

export function apiError(error, _req, res, _next) {
  if (error instanceof LedgerForbidden) return res.status(403).json({ error: error.message });
  if (error instanceof LedgerConflict) return res.status(409).json({ error: error.message });
  if (error instanceof z.ZodError || ["entity.parse.failed", "entity.too.large"].includes(error.type)) {
    return res.status(400).json({ error: "Check the transaction or migration details." });
  }
  console.error("LedgerKosh request failed.");
  return res.status(500).json({ error: "Couldn’t complete this operation. Try again." });
}
