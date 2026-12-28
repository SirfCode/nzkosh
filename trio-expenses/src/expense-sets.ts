import { people, settlements, summarize, zeros, type Entry, type Transfer } from "./ledger.ts";

export const JAPAN_SET = { id: "japan-trip", name: "Japan trip", participants: [...people] };
export const ALL_SETS = "all";
export type ExpenseSet = { id: string; name: string; participants: string[] };
export type SetEntry = Entry & { setId: string; combinedId?: string };
export type Allocation = Transfer & { setId: string };
export type CombinedPlan = { payments: Transfer[]; allocations: Allocation[] };
export type CombinedRun = CombinedPlan & { id: string; date: string; created: number };
export type RequestDecision = "approved" | "declined" | "withdrawn";
type RequestMetadata = {
  id: string; targetId: string; submittedAt: number; submittedBy: string; mine: boolean;
  decision: RequestDecision | null; decidedAt: number | null; decidedBy: string | null;
  postedDirectly?: boolean;
};
export type TransactionRequest = RequestMetadata & (
  | { action: "create"; before: null; after: SetEntry; baseRevision: null }
  | { action: "edit"; before: SetEntry; after: SetEntry; baseRevision: number }
  | { action: "delete"; before: SetEntry; after: null; baseRevision: number }
  | { action: "combined"; before: null; after: CombinedRun; baseRevision: number }
);
export type Workspace = { sets: ExpenseSet[]; entries: SetEntry[]; runs: CombinedRun[]; requests: TransactionRequest[]; revision: number;
  role?: "admin" | "editor" | "viewer"; approvalRequired?: boolean; names?: Record<string, string> };

export function normalizeSetName(name: string) {
  return name.trim().normalize("NFKC").replace(/\s+/g, " ").toLowerCase();
}

export function setIdFor(entry: { setId?: string | null }) {
  return entry.setId ?? JAPAN_SET.id;
}

export function summarizeSet(entries: SetEntry[], setId: string) {
  return summarize(entries.filter(entry => entry.setId === setId));
}

export function ledgerParticipants(entries: SetEntry[], active: readonly string[], workspace: readonly string[]) {
  const included = new Set(active);
  for (const entry of entries) {
    included.add(entry.payer);
    for (const person of entry.beneficiaries) included.add(person);
  }
  return workspace.filter(person => included.has(person));
}

export function planCombined(entries: SetEntry[], sets: ExpenseSet[], participants: readonly string[] = people): CombinedPlan {
  const bySet = new Map<string, SetEntry[]>();
  for (const entry of entries) {
    const bucket = bySet.get(entry.setId);
    if (bucket) bucket.push(entry);
    else bySet.set(entry.setId, [entry]);
  }

  const total = zeros(participants);
  const allocations: Allocation[] = [];
  for (const set of sets) {
    const setEntries = bySet.get(set.id) ?? [];
    const setParticipants = ledgerParticipants(setEntries, set.participants, participants);
    const { balances } = summarize(setEntries, setParticipants);
    for (const person of setParticipants) total[person] += balances[person];
    allocations.push(...settlements(balances).map(payment => ({ ...payment, setId: set.id })));
  }
  return { payments: settlements(total), allocations };
}

export function allocatedEntries(run: CombinedRun): SetEntry[] {
  return run.allocations.map((payment, index) => ({
    id: run.id + ":" + index,
    combinedId: run.id,
    setId: payment.setId,
    date: run.date,
    created: run.created,
    revision: 1,
    kind: "settlement",
    description: "Combined settlement allocation",
    payer: payment.from,
    beneficiaries: [payment.to],
    category: "Settlement",
    amount: (payment.paise / 100).toFixed(2),
    currency: "INR",
    rate: "1",
    paise: payment.paise,
    note: "",
  }));
}
