import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  ArrowDownUp, ArrowRight, Banknote, ChartNoAxesColumn, Check, ChevronDown, CircleHelp, Download, FolderOpen,
  LayoutDashboard, ListFilter, MapPin, NotebookPen, Plus, ReceiptText, RefreshCw, Repeat2, Search, Settings, Trash2, Users, Wallet, X,
} from "lucide-react";
import {
  categories, currencies, inr, participantOrder, settlements, splitShares, summarize, toPaise,
  type Category, type Currency, type Person, type Transfer,
} from "./ledger";
import { ALL_SETS, JAPAN_SET, ledgerParticipants, planCombined, type Allocation, type CombinedPlan, type CombinedRun, type ExpenseSet, type RequestDecision, type SetEntry, type TransactionRequest, type Workspace } from "./expense-sets";

type View = "Overview" | "Transactions" | "Settlements";
type Draft = {
  id: string; requestId?: string; revision?: number; kind: SetEntry["kind"]; date: string; description: string; setId: string;
  payer: Person; beneficiaries: Person[]; category: Category; amount: string; currency: Currency; rate: string; note: string;
};
type Review = {
  id: string; revision: number; plan: CombinedPlan; acknowledged: boolean; saved?: CombinedRun;
};

const navigation = [
  { name: "Overview", icon: LayoutDashboard },
  { name: "Transactions", icon: ReceiptText },
  { name: "Settlements", icon: Repeat2 },
] as const;
const profile = JSON.parse(document.getElementById("trio-profile")?.textContent ?? "{}") as {
  id: string; version: string; name: string; names: Record<Person, string>; role: "admin" | "editor" | "viewer"; approvalRequired: boolean; formToken: string;
};
let names = profile.names;
let people = participantOrder(names);
const isTrio = profile.id === "trio";
const avatarColors: Record<Person, string> = { owner: "y", member2: "r", member3: "s" };
const workspaceList = import.meta.env.BASE_URL + "workspaces";
const api = import.meta.env.BASE_URL + "api/ledger?workspace=" + encodeURIComponent(profile.id);
const dateFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const auditTime = new Intl.DateTimeFormat("en-NZ", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Pacific/Auckland",
});
const auditLabels = { create: "New transaction", edit: "Edit transaction", delete: "Delete transaction", combined: "Combined settlement" };
const decisionLabels = { approved: "Approved", declined: "Declined", withdrawn: "Withdrawn" };
const numberFormat = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 3 });
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Auckland" }).format(new Date());
const displayDate = (date: string) => dateFormat.format(new Date(date + "T00:00:00Z"));
const fixed = (paise: number) => (paise / 100).toFixed(2);
const countLabel = (count: number, label: string) => count + " " + label + (count === 1 ? "" : "s");
const netLabel = (balance: number) => balance > 0 ? "To receive" : balance < 0 ? "To pay" : "Settled";
const signed = (balance: number) => balance > 0 ? "+" + inr(balance) : inr(balance);
const empty: Workspace = { sets: [isTrio ? JAPAN_SET : { ...JAPAN_SET, name: "General" }], entries: [], runs: [], requests: [], revision: 0 };

function fresh(setId: string, participants: Person[], transfer?: Transfer): Draft {
  const currency = transfer || !isTrio || setId !== JAPAN_SET.id ? "INR" : "JPY";
  return {
    id: crypto.randomUUID(), kind: transfer ? "settlement" : "expense", date: today(), setId,
    description: transfer ? "Settlement payment" : "", payer: transfer?.from ?? participants[0],
    beneficiaries: transfer ? [transfer.to] : [...participants], category: transfer ? "Settlement" : "Transport",
    amount: transfer?.paise ? fixed(transfer.paise) : "", currency,
    rate: currency === "INR" ? "1" : "", note: "",
  };
}

function Avatar({ person, small = false }: { person: Person; small?: boolean }) {
  return <span aria-hidden="true" className={`avatar avatar-${avatarColors[person] ?? "s"} ${small ? "avatar-small" : ""}`}>{names[person]?.slice(0, 2)}</span>;
}

function TransferPeople({ payment }: { payment: Transfer }) {
  return <span className="transfer-people">
    <Avatar person={payment.from} small />{names[payment.from]}<ArrowRight size={15} />
    <Avatar person={payment.to} small />{names[payment.to]}
  </span>;
}

function requestTitle(request: TransactionRequest) {
  return request.action === "combined" ? "Combined settlement" : (request.after ?? request.before)!.description;
}

function entryFields(entry: SetEntry) {
  return {
    Description: entry.description,
    "Payment date": displayDate(entry.date),
    Type: entry.kind === "expense" ? "Expense" : "Settlement",
    "Paid by": names[entry.payer],
    "Split with / paid to": entry.beneficiaries.map(person => names[person]).join(", "),
    Category: entry.category,
    "Original amount": entry.currency + " " + entry.amount,
    "INR per unit": entry.rate,
    "Amount INR": inr(entry.paise),
    "Receipt note": entry.note || "—",
  };
}

function RequestDetails({ request, setNames }: { request: TransactionRequest; setNames: Map<string, string> }) {
  if (request.action === "combined") {
    return <div className="settlement-review">
      <section><h3>Cash transfers</h3>{request.after.payments.length ? request.after.payments.map(payment =>
        <div className="transfer-row" key={payment.from + payment.to}><TransferPeople payment={payment} /><strong>{inr(payment.paise)}</strong></div>,
      ) : <p>Offset only</p>}</section>
      <section><h3>Allocations by expense set</h3>{request.after.allocations.map(payment =>
        <div key={payment.setId + payment.from + payment.to}>
          <h4>{setNames.get(payment.setId)}</h4>
          <div className="transfer-row"><TransferPeople payment={payment} /><strong>{inr(payment.paise)}</strong></div>
        </div>,
      )}</section>
    </div>;
  }
  const entry = (request.after ?? request.before)!;
  const previous = request.before && entryFields(request.before);
  const next = entryFields(entry);
  const fields = Object.entries(next).filter(([key, value]) =>
    request.action !== "edit" || previous?.[key as keyof typeof next] !== value,
  );
  if (!fields.length) return <p>No transaction fields changed.</p>;
  return <>
    <p>Expense set · {setNames.get(entry.setId)}</p>
    <div className="table-scroll audit-details" tabIndex={0} aria-label="Transaction details">
    <table><thead><tr><th scope="col">Field</th>{request.action === "edit" && <th scope="col">Before</th>}<th scope="col">{request.action === "delete" ? "Entry to remove" : "Proposed"}</th></tr></thead>
      <tbody>{fields.map(([key, value]) => <tr key={key}><th scope="row">{key}</th>{request.action === "edit" && <td>{previous?.[key as keyof typeof next]}</td>}<td>{value}</td></tr>)}</tbody>
    </table>
    </div>
  </>;
}

function Modal({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} aria-labelledby="modal-title" onCancel={event => { event.preventDefault(); close(); }}>
    <div className="dialog-head"><h2 id="modal-title">{title}</h2><button className="icon-button" aria-label="Close dialog" onClick={close}><X size={20} /></button></div>
    {children}
  </dialog>;
}

function ParticipantSettings({ value, change }: { value: Person[]; change: (participants: Person[]) => void }) {
  return <fieldset className="field benefit-field"><legend>Participants for this set</legend>
    <p className="field-help">Select who can be included in new expenses. Removing someone preserves their past transactions and balances.</p>
    <div className="checkboxes">{people.map(person => <label key={person} className="check-option"><input type="checkbox" checked={value.includes(person)} disabled={value.length === 1 && value.includes(person)} onChange={event => {
      const next = event.target.checked ? [...value, person] : value.filter(item => item !== person);
      if (next.length) change(people.filter(item => next.includes(item)));
    }} />{names[person]}</label>)}</div>
  </fieldset>;
}

function writeCsv(filename: string, rows: (string | number)[][]) {
  const data = rows.map(row => row.map(value => {
    let cell = String(value);
    if (typeof value === "string" && /^[\s]*[=+\-@]/.test(cell)) cell = "'" + cell;
    return '"' + cell.replaceAll('"', '""') + '"';
  }).join(",")).join("\r\n");
  const href = URL.createObjectURL(new Blob(["\uFEFF", data], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

class LedgerError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function loadResponse<T>(response: Response): Promise<T> {
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) {
    const error = result && typeof result === "object" && "error" in result ? result.error : null;
    throw new LedgerError(typeof error === "string" ? error : "Couldn’t reach the ledger. Try again.", response.status);
  }
  return result as T;
}

async function mutate<T>(body: unknown, method = "POST") {
  return loadResponse<T>(await fetch(api, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
}

export default function LedgerApp() {
  const [view, setView] = useState<View>("Overview");
  const [active, setActive] = useState(JAPAN_SET.id);
  const [workspace, setWorkspace] = useState<Workspace>(empty);
  const [loading, setLoading] = useState(true);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState("");
  const [query, setQuery] = useState("");
  const [person, setPerson] = useState("");
  const [category, setCategory] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [newSet, setNewSet] = useState<ExpenseSet | null>(null);
  const [setSettings, setSetSettings] = useState<ExpenseSet | null>(null);
  const [confirmSetDelete, setConfirmSetDelete] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [auditTarget, setAuditTarget] = useState<string | null | undefined>(undefined);
  const [requestId, setRequestId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState("");
  const requestSequence = useRef(0);

  const refresh = useCallback(async () => {
    const sequence = ++requestSequence.current;
    setLoading(true);
    try {
      const records = await loadResponse<Workspace>(await fetch(api, { cache: "no-store" }));
      if (sequence !== requestSequence.current) return;
      if (records.names) {
        names = records.names;
        people = participantOrder(names);
      }
      setWorkspace(records);
      setActive(current => current === ALL_SETS || records.sets.some(set => set.id === current)
        ? current : records.sets[0]?.id ?? ALL_SETS);
      setReady(true);
      setLoadError("");
    } catch (error) {
      if (sequence === requestSequence.current) setLoadError((error as Error).message);
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onFocus = () => { void refresh(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  useEffect(() => {
    if (!notice) return;
    const timeout = setTimeout(() => setNotice(""), 3400);
    return () => clearTimeout(timeout);
  }, [notice]);

  const setNames = useMemo(() => new Map(workspace.sets.map(set => [set.id, set.name])), [workspace.sets]);
  const all = active === ALL_SETS;
  const role = workspace.role ?? profile.role;
  const canEdit = role !== "viewer";
  const approvals = workspace.approvalRequired ?? profile.approvalRequired;
  const scopeTitle = all ? "All expense sets" : setNames.get(active) ?? JAPAN_SET.name;
  const activeSet = workspace.sets.find(set => set.id === active);
  const scopedPeople = (all ? people : activeSet?.participants ?? people) as Person[];
  const scopedEntries = all ? workspace.entries : workspace.entries.filter(item => item.setId === active);
  const balancePeople = ledgerParticipants(scopedEntries, scopedPeople, people);
  const totals = summarize(scopedEntries, balancePeople);
  const combined = useMemo(() => planCombined(workspace.entries, workspace.sets, people), [workspace]);
  const instructions = all ? combined.payments : settlements(totals.balances);
  const outstanding = instructions.reduce((sum, payment) => sum + payment.paise, 0);
  const paymentCount = totals.ordered.filter(record => record.kind === "settlement" && !record.combinedId).length;
  const allocationCount = totals.ordered.filter(record => record.combinedId).length;
  const filtered = useMemo(() => [...totals.ordered].reverse().filter(record => {
    const matchesPerson = !person || record.payer === person || record.beneficiaries.includes(person as Person);
    const matchesCategory = !category || record.category === category;
    const text = [record.description, record.note, record.currency, record.category, setNames.get(record.setId)].join(" ").toLowerCase();
    return matchesPerson && matchesCategory && text.includes(query.trim().toLowerCase());
  }), [totals, person, category, query, setNames]);
  const hasFilters = Boolean(query || person || category);
  const estimate = draft ? toPaise(draft.amount, draft.currency === "INR" ? "1" : draft.rate) : null;
  const draftSetPeople = workspace.sets.find(set => set.id === draft?.setId)?.participants ?? [];
  const draftHistory = draft ? workspace.entries.filter(entry => entry.setId === draft.setId
    && (draft.kind === "settlement" || entry.id === draft.id)) : [];
  const draftPeople = ledgerParticipants(draftHistory, draftSetPeople, people);
  const draftShares = draft && estimate && draft.kind === "expense" ? splitShares(estimate, draft.beneficiaries, draftPeople) : null;
  const reviewStale = review && !review.saved && review.revision !== workspace.revision;
  const filename = isTrio && active === JAPAN_SET.id ? "japan-trip" : all ? "all-expense-sets" : "expense-set";

  const scopedRequests = workspace.requests.filter(request => all || (request.action === "combined"
    ? request.after.allocations.some(allocation => allocation.setId === active)
    : (request.after ?? request.before)?.setId === active));
  const pendingRequests = scopedRequests.filter(request => !request.decision);
  const combinedPending = workspace.requests.some(request => request.action === "combined" && !request.decision);
  const selectedRequest = workspace.requests.find(request => request.id === requestId);
  const auditRequests = auditTarget
    ? workspace.requests.filter(request => request.targetId === auditTarget)
    : scopedRequests;
  const auditEntry = auditTarget && (workspace.entries.find(entry => (entry.combinedId ?? entry.id) === auditTarget)
    ?? auditRequests.find(request => request.before)?.before);
  const draftPending = draft?.revision && workspace.requests.some(request => request.targetId === draft.id && !request.decision);

  function openRequest(id: string) {
    setFormError("");
    setRequestId(id);
  }

  function auditMetadata(entry: SetEntry) {
    const requests = workspace.requests.filter(item => item.targetId === (entry.combinedId ?? entry.id) && item.decision === "approved");
    const created = requests.find(item => item.action === "create" || item.action === "combined");
    const modified = requests.reduce<(TransactionRequest & { action: "edit" }) | undefined>((latest, item) =>
      item.action === "edit" && (!latest || item.after.revision > latest.after.revision) ? item : latest, undefined);
    return { created, modified };
  }

  function chooseView(next: View) {
    setView(next);
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function switchSet(setId: string) {
    setActive(setId);
    setQuery("");
    setPerson("");
    setCategory("");
  }

  function openDraft(record?: SetEntry | Transfer) {
    setFormError("");
    setDeleting(false);
    if (record && "id" in record && record.combinedId) {
      const saved = workspace.runs.find(run => run.id === record.combinedId);
      if (saved) setReview({ id: saved.id, revision: workspace.revision, plan: saved, saved, acknowledged: true });
      return;
    }
    if (!canEdit) {
      if (record && "id" in record) setAuditTarget(record.id);
      return;
    }
    if (!record && all) return;
    setDraft(record && "id" in record ? { ...record, requestId: crypto.randomUUID() } : fresh(active, scopedPeople, record));
  }

  function openReview() {
    setFormError("");
    setReview({ id: crypto.randomUUID(), revision: workspace.revision, plan: combined, acknowledged: false });
  }

  function updateDraft(update: Partial<Draft>) {
    setDraft(current => current ? { ...current, ...update } : current);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || busy || draftPending) return;
    if (!draft.beneficiaries.length) { setFormError("Select who benefited or received the payment."); return; }
    if (estimate === null) { setFormError("Enter a valid amount and exchange rate."); return; }
    setBusy(true);
    setFormError("");
    try {
      await mutate(draft);
      setDraft(null);
      setNotice(approvals ? (draft.revision ? "Edit submitted for approval" : "Transaction submitted for approval") : "Transaction saved");
      await refresh();
    } catch (error) { setFormError((error as Error).message); }
    finally { setBusy(false); }
  }

  async function remove() {
    if (!draft || busy || draftPending) return;
    setBusy(true);
    setFormError("");
    try {
      await mutate({ id: draft.id, revision: draft.revision, requestId: draft.requestId }, "DELETE");
      setDraft(null);
      setNotice(approvals ? "Deletion submitted for approval" : "Transaction deleted");
      await refresh();
    } catch (error) { setFormError((error as Error).message); }
    finally { setBusy(false); }
  }

  async function createSet(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!newSet || busy) return;
    setBusy(true);
    setFormError("");
    try {
      const set = await mutate<ExpenseSet>({ action: "createSet", ...newSet });
      setWorkspace(current => ({ ...current, sets: [...current.sets.filter(item => item.id !== set.id), set] }));
      switchSet(set.id);
      chooseView("Overview");
      setNewSet(null);
      setNotice("Expense set created");
      await refresh();
    } catch (error) { setFormError((error as Error).message); }
    finally { setBusy(false); }
  }

  async function saveSetSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!setSettings || busy) return;
    setBusy(true);
    setFormError("");
    try {
      await mutate({ action: "updateSet", ...setSettings });
      setSetSettings(null);
      setNotice("Expense set updated");
      await refresh();
    } catch (error) { setFormError((error as Error).message); }
    finally { setBusy(false); }
  }

  async function deleteSet() {
    if (!setSettings || busy) return;
    setBusy(true);
    setFormError("");
    try {
      await mutate({ action: "deleteSet", id: setSettings.id });
      setSetSettings(null);
      setConfirmSetDelete(false);
      switchSet(workspace.sets.find(item => item.id !== setSettings.id)?.id ?? ALL_SETS);
      setNotice("Expense set deleted");
      await refresh();
    } catch (error) { setFormError((error as Error).message); }
    finally { setBusy(false); }
  }

  async function recordCombined(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!review || review.saved || busy || combinedPending || reviewStale || (review.plan.payments.length && !review.acknowledged)) return;
    setBusy(true);
    setFormError("");
    try {
      await mutate({ action: "recordCombined", id: review.id, revision: review.revision });
      setReview(null);
      setNotice(approvals ? "Combined settlement submitted for approval" : "Combined settlement recorded");
      await refresh();
    } catch (error) {
      setFormError((error as Error).message);
      if (error instanceof LedgerError && error.status === 409) await refresh();
    } finally { setBusy(false); }
  }

  async function decide(request: TransactionRequest, decision: RequestDecision) {
    if (busy) return;
    setBusy(true);
    setFormError("");
    try {
      await mutate({ action: "decide", id: request.id, decision });
      setRequestId(null);
      setNotice(decision === "approved" ? "Approved and applied to the ledger" : decisionLabels[decision]);
      await refresh();
    } catch (error) {
      setFormError((error as Error).message);
      if (error instanceof LedgerError && error.status === 409) await refresh();
    } finally { setBusy(false); }
  }

  function exportTransactions() {
    writeCsv(filename + "-transactions.csv", [
      ["Date", "Expense set", "Type", "Description", "Category", "Paid by", "Beneficiaries or recipient", "Original amount", "Currency", "INR per unit", "Amount INR", "Receipt note", "Combined settlement ID", "Created by", "Created at (UTC)", "Modified by", "Modified at (UTC)", "Approved by", "Approved at (UTC)"],
      ...[...filtered].reverse().map(item => {
        const { created, modified } = auditMetadata(item);
        const approval = modified ?? created;
        return [
        item.date, setNames.get(item.setId) ?? "", item.combinedId ? "Combined allocation" : item.kind === "expense" ? "Expense" : "Settlement",
        item.description, item.category, names[item.payer], item.beneficiaries.map(name => names[name]).join(", "),
        Number(item.amount), item.currency, Number(item.rate), item.paise / 100, item.note, item.combinedId ?? "",
          created?.submittedBy ?? "", new Date(item.created).toISOString(),
          modified?.submittedBy ?? "", modified?.submittedAt ? new Date(modified.submittedAt).toISOString() : "",
          approval?.decidedBy ?? "", approval?.decidedAt ? new Date(approval.decidedAt).toISOString() : "",
        ];
      }),
    ]);
    setNotice("Transactions exported");
  }

  function exportSummary() {
    const rows: (string | number)[][] = [
      ["Expense set", "Person", "Expenses paid INR", "Expense share INR", "Net balance INR", "Status"],
      ...balancePeople.map(name => [scopeTitle, names[name], totals.paid[name] / 100, totals.shares[name] / 100, totals.balances[name] / 100, netLabel(totals.balances[name])]),
      [], ["Suggested payer", "Recipient", "Amount INR"],
      ...instructions.map(item => [names[item.from], names[item.to], item.paise / 100]),
    ];
    if (all) rows.push(
      [], ["Planned allocation set", "Debtor", "Creditor", "Amount INR"],
      ...combined.allocations.map(item => [setNames.get(item.setId) ?? "", names[item.from], names[item.to], item.paise / 100]),
    );
    if (all && workspace.runs.length) rows.push(
      [], ["Recorded date", "Combined settlement ID", "Actual payer", "Actual recipient", "Amount INR"],
      ...workspace.runs.flatMap(run => run.payments.length
        ? run.payments.map(payment => [run.date, run.id, names[payment.from], names[payment.to], payment.paise / 100])
        : [[run.date, run.id, "Offset only", "", 0]]),
    );
    writeCsv(filename + "-balance-summary.csv", rows);
    setNotice("Balance summary exported");
  }

  const reviewAllocations = new Map<string, Allocation[]>();
  for (const allocation of review?.plan.allocations ?? []) {
    const group = reviewAllocations.get(allocation.setId);
    if (group) group.push(allocation);
    else reviewAllocations.set(allocation.setId, [allocation]);
  }

  const ledgerSection = <section className="panel ledger-panel" aria-labelledby="ledger-heading">
    <div className="panel-heading">
      <div><h2 id="ledger-heading">Transaction ledger</h2><p>{ready ? filtered.length + (filtered.length === 1 ? " applied entry" : " applied entries") : "Loading applied transactions"}</p></div>
      <button className="button button-secondary" disabled={!ready || busy} onClick={() => setAuditTarget(null)}>Audit history</button>
    </div>
    <div className="filters">
      <label className="search-field"><Search size={17} /><input aria-label="Search transactions" placeholder="Search transactions…" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <label className="filter-select"><Users size={16} /><select aria-label="Filter by person" value={person} onChange={event => setPerson(event.target.value)}><option value="">All people</option>{balancePeople.map(name => <option key={name} value={name}>{names[name]}</option>)}</select><ChevronDown size={14} /></label>
      <label className="filter-select"><ListFilter size={16} /><select aria-label="Filter by category" value={category} onChange={event => setCategory(event.target.value)}><option value="">All categories</option>{[...categories, "Settlement"].map(name => <option key={name}>{name}</option>)}</select><ChevronDown size={14} /></label>
      {hasFilters && <button className="text-button clear-filter" onClick={() => { setQuery(""); setPerson(""); setCategory(""); }}>Clear filters</button>}
    </div>
    <div className="table-scroll" tabIndex={filtered.length ? 0 : undefined} aria-label="Applied transactions">
      <table>
        <thead><tr><th>Date</th><th>Description</th>{all && <th>Expense set</th>}<th>Paid by</th><th>Split with</th><th className="number-cell">Original</th><th className="number-cell">Amount INR</th><th>Activity</th></tr></thead>
        <tbody>{filtered.map(record => {
          const { created, modified } = auditMetadata(record);
          const latest = modified ?? created;
          return <tr key={record.id}>
          <td className="date-cell">{displayDate(record.date)}</td>
          <td><button className="entry-link" onClick={() => openDraft(record)}>{record.description}</button><span className="category-label">{record.combinedId ? "Ledger allocation" : record.category}{record.note && <NotebookPen size={13} aria-label="Receipt note attached" />}</span></td>
          {all && <td>{setNames.get(record.setId)}</td>}
          <td><span className="payer"><Avatar person={record.payer} small />{names[record.payer]}</span></td>
          <td className="beneficiaries">{record.beneficiaries.map(name => names[name]).join(", ")}</td>
          <td className="number-cell original">{record.currency} {numberFormat.format(Number(record.amount))}</td>
          <td className="number-cell"><strong>{inr(record.paise)}</strong></td>
          <td className="audit-cell">
            <button className="entry-link" aria-label={"History for " + record.description} onClick={() => setAuditTarget(record.combinedId ?? record.id)}>History</button>
            <span>{latest ? (modified ? "Modified by " : "Created by ") + latest.submittedBy : "Existing entry"}</span>
            <time>{auditTime.format(latest?.submittedAt ?? record.created)}</time>
          </td>
        </tr>;
        })}</tbody>
      </table>
    </div>
    {filtered.length === 0 && <div className="empty-state">
      <span className="empty-icon"><ReceiptText size={26} strokeWidth={1.6} /></span>
      <h3>{!ready ? (loading ? "Loading the ledger…" : "Ledger unavailable") : hasFilters ? "No matching transactions" : "No transactions yet"}</h3>
      <p>{!ready ? (loading ? "Getting the latest records." : "Refresh to try loading the ledger again.") : hasFilters ? "Try another search or clear your filters." : all ? "Choose an expense set to add a payment." : "Add your first payment to start tracking everyone’s share."}</p>
      {canEdit && ready && !hasFilters && !all && <button className="button button-secondary" onClick={() => openDraft()}><Plus size={16} /> Add first expense</button>}
    </div>}
  </section>;

  const balanceSection = <section className="panel balances-panel" aria-labelledby="balances-heading">
    <div className="panel-heading"><div><h2 id="balances-heading">Group balances</h2><p>{all ? "Net INR balances across all sets." : "Net amounts per person in INR."}</p></div><Users size={20} className="heading-icon" /></div>
    <div className="balance-list">{balancePeople.map(name => <div className="balance-row" key={name}>
      <span className="person-name"><Avatar person={name} /><strong>{names[name]}</strong></span>
      <div className="balance-value"><strong className={totals.balances[name] > 0 ? "positive" : totals.balances[name] < 0 ? "negative" : ""}>{ready ? signed(totals.balances[name]) : "—"}</strong><span>{ready ? netLabel(totals.balances[name]) : "Pending"}</span></div>
    </div>)}</div>
  </section>;

  const settlementSection = <section className="panel settlement-panel" aria-labelledby="settlement-heading">
    <div className="panel-heading"><div><h2 id="settlement-heading">{all ? "Combined settlement" : "Suggested settlements"}</h2><p>{all ? "Net cash transfers across sets." : "Transfers that clear this set’s balances."}</p></div><Repeat2 size={20} className="heading-icon" /></div>
    {instructions.length ? <div className="transfer-list">{instructions.map(payment => <div className="transfer-row" key={payment.from + ":" + payment.to}>
      <TransferPeople payment={payment} /><strong>{inr(payment.paise)}</strong>
      {canEdit && !all && <button className="text-button" disabled={busy} onClick={() => openDraft(payment)}>Record payment</button>}
    </div>)}</div> : <div className="settlement-empty"><span className="settlement-check"><Check size={19} /></span><div>
      <strong>{!ready ? "Balances pending" : all && combined.allocations.length ? "No cash transfers needed" : "All settled up"}</strong>
      <p>{!ready ? "Transfers appear once the ledger loads." : all && combined.allocations.length ? "Review and record the outstanding offsets between sets." : "There are no outstanding transfers."}</p>
    </div></div>}
    <div className="settlement-footer">{all
      ? canEdit && <button className="text-button" disabled={!ready || busy || combinedPending || combined.allocations.length === 0} onClick={openReview}>{combinedPending ? "Combined settlement awaiting approval" : "Review all-set settlement"}</button>
      : canEdit && scopedPeople.length > 1 && <button className="text-button" disabled={!ready || busy} onClick={() => openDraft({ from: scopedPeople[0], to: scopedPeople[1], paise: 0 })}><Plus size={16} /> Record a settlement</button>}</div>
  </section>;

  return <div className="shell">
    <aside className="sidebar">
      <button className="brand" onClick={() => chooseView("Overview")} aria-label="LedgerKosh overview">
        <span className="brand-icon" aria-hidden="true">¥</span><span><strong>LedgerKosh</strong><small>v{profile.version}</small></span>
      </button>
      <nav aria-label="Ledger navigation">{navigation.map(({ name, icon: Icon }) =>
        <button key={name} aria-current={view === name ? "page" : undefined} className={view === name ? "nav-active" : ""} onClick={() => chooseView(name)}>
          <Icon size={19} strokeWidth={1.8} /><span>{name}</span>
        </button>,
      )}</nav>
      <div className="sidebar-bottom">
        <div className="members"><span className="sidebar-label">{all ? "Workspace participants" : "Set participants"}</span><span className="member-names">{scopedPeople.map(person => names[person]).join(", ")}</span></div>
        <button className="help-button" onClick={() => setHelpOpen(true)}><CircleHelp size={17} /> How balances work</button>
      </div>
    </aside>
    <main className="workspace">
      <header className="topbar set-topbar">
        <div className="scope-actions">
          <a className="button button-secondary" href={workspaceList}>{profile.name} · Workspaces</a>
          {role === "admin" && <a className="button button-secondary" href={workspaceList + "/" + profile.id}>Settings</a>}
          <label className="filter-select scope-selector"><FolderOpen size={17} /><select aria-label="Expense set" value={active} onChange={event => switchSet(event.target.value)}>{workspace.sets.map(set => <option key={set.id} value={set.id}>{set.name}</option>)}<option value={ALL_SETS}>All sets</option></select><ChevronDown size={14} /></label>
          {canEdit && !all && <button className="icon-button" aria-label="Set settings" disabled={!ready || busy} onClick={() => { setFormError(""); setConfirmSetDelete(false); if (activeSet) setSetSettings({ ...activeSet, participants: [...activeSet.participants] }); }}><Settings size={18} /></button>}
          {canEdit && <button className="button button-secondary" disabled={!ready || busy} onClick={() => { setFormError(""); setNewSet({ id: crypto.randomUUID(), name: "", participants: [...people] }); }}><Plus size={17} /> New set</button>}
        </div>
        <div className="top-actions">
          <button className="button button-secondary" disabled={!ready || busy} onClick={() => setExportOpen(true)}><Download size={17} /><span>Export CSV</span></button>
          {canEdit && !all && <button className="button button-primary" disabled={!ready || busy} onClick={() => openDraft()}><Plus size={19} /><span>Add expense</span></button>}
          <form method="post" action={import.meta.env.BASE_URL + "logout"}><input type="hidden" name="formToken" value={profile.formToken} /><button className="button button-secondary">Sign out</button></form>
        </div>
      </header>
      <div className="content">
        {isTrio && view === "Overview" && active === JAPAN_SET.id ? <section className="hero" aria-labelledby="page-title">
          <div className="hero-content"><span className="hero-kicker"><MapPin size={15} /> Japan trip</span><h1 id="page-title">Japan trip ledger</h1><p>Track shared expenses, see who owes whom, and settle up in rupees.</p><span className="hero-currency"><span aria-hidden="true">₹</span> Base currency · INR</span></div>
        </section> : <div className="page-heading"><h1>{scopeTitle}</h1><p>{view === "Overview" ? (all ? "Review combined balances and settle across expense sets." : "Shared expenses and settlements for this set.") : view === "Transactions" ? "Review, filter and update payments." : "See who owes whom and record repayments as they happen."}</p></div>}
        {loadError && <div className="error-banner" role="alert"><span>{loadError}</span><button className="text-button" onClick={() => void refresh()}><RefreshCw size={15} /> Refresh</button></div>}
        {view === "Overview" && <section className="stats" aria-label="Expense totals">
          <article className="stat-card"><span className="stat-icon stat-green"><Wallet size={20} /></span><span className="stat-label">Total expenses</span><strong>{ready ? inr(totals.total) : "—"}</strong><p>Across all currencies, in INR</p></article>
          <article className="stat-card"><span className="stat-icon stat-lavender"><ReceiptText size={20} /></span><span className="stat-label">Ledger entries</span><strong>{ready ? totals.ordered.length : "—"}</strong><p>{ready ? countLabel(totals.expenses, "expense") + " · " + countLabel(paymentCount, "settlement") + (allocationCount ? " · " + countLabel(allocationCount, "allocation") : "") : "Expenses and settlements"}</p></article>
          <article className="stat-card"><span className="stat-icon stat-orange"><ArrowDownUp size={20} /></span><span className="stat-label">{all ? "Net cash to settle" : "To settle"}</span><strong>{ready ? inr(outstanding) : "—"}</strong><p>{ready ? countLabel(instructions.length, "suggested transfer") : "Pending group totals"}</p></article>
        </section>}
        {view !== "Transactions" && <div className="summary-grid">{balanceSection}{settlementSection}</div>}
        {view === "Settlements" && <section className="panel totals-panel" aria-labelledby="summary-heading">
          <div className="panel-heading"><div><h2 id="summary-heading">Expense summary</h2><p>Expense contributions and shares for {all ? "all sets" : "this set"}.</p></div><ChartNoAxesColumn size={20} className="heading-icon" /></div>
          <div className="table-scroll"><table><thead><tr><th>Person</th><th className="number-cell">Expenses paid</th><th className="number-cell">Expense share</th><th className="number-cell">Net after settlements</th></tr></thead><tbody>
            {balancePeople.map(name => <tr key={name}><td><span className="payer"><Avatar person={name} small />{names[name]}</span></td><td className="number-cell">{ready ? inr(totals.paid[name]) : "—"}</td><td className="number-cell">{ready ? inr(totals.shares[name]) : "—"}</td><td className="number-cell"><strong>{ready ? signed(totals.balances[name]) : "—"}</strong></td></tr>)}
          </tbody></table></div>
        </section>}
        {pendingRequests.length > 0 && <section className="panel" aria-labelledby="pending-heading">
          <div className="panel-heading"><div><h2 id="pending-heading">Pending approval</h2><p>Requests affect balances after another participant approves them.</p></div><span className="result-count">{pendingRequests.length}</span></div>
          <ul className="audit-list">{pendingRequests.map(request => <li key={request.id}>
            <div><strong>{requestTitle(request)}</strong><small>{auditLabels[request.action]} · {request.submittedBy} · {auditTime.format(request.submittedAt)}</small></div>
            <button className="button button-secondary" disabled={busy} onClick={() => openRequest(request.id)}>{request.mine ? "View request" : "Review request"}</button>
          </li>)}</ul>
        </section>}
        {view !== "Settlements" && ledgerSection}
        <footer className="page-footer"><span><Banknote size={16} /> Balances and settlements are shown in INR.</span><button className="text-button" disabled={loading} onClick={() => void refresh()}><RefreshCw size={15} /> {loading ? "Refreshing…" : "Refresh ledger"}</button></footer>
      </div>
    </main>
    {notice && <div className="toast" role="status"><Check size={18} /> {notice}</div>}

    {newSet && <Modal title="New expense set" close={() => { if (!busy) setNewSet(null); }}>
      <form className="dialog-body" onSubmit={createSet}>
        <label className="field"><span>Set name</span><input required maxLength={80} placeholder="e.g. Real estate expenses" value={newSet.name} onChange={event => setNewSet({ ...newSet, name: event.target.value })} /></label>
        <ParticipantSettings value={newSet.participants as Person[]} change={participants => setNewSet({ ...newSet, participants })} />
        {formError && <p className="form-error" role="alert">{formError}</p>}
        <div className="dialog-actions"><button type="button" className="button button-secondary" disabled={busy} onClick={() => setNewSet(null)}>Cancel</button><button className="button button-primary" disabled={busy}>{busy ? "Creating…" : "Create set"}</button></div>
      </form>
    </Modal>}

    {setSettings && <Modal title={confirmSetDelete ? "Delete expense set?" : "Set settings"} close={() => { if (!busy) setSetSettings(null); }}>
      {confirmSetDelete ? <div className="dialog-body"><p>Delete “{setSettings.name}”? Only sets without transactions or approval history can be deleted.</p>
        {formError && <p className="form-error" role="alert">{formError}</p>}
        <div className="dialog-actions"><button className="button button-secondary" disabled={busy} onClick={() => setConfirmSetDelete(false)}>Go back</button><button className="button button-danger" disabled={busy} onClick={() => void deleteSet()}>{busy ? "Deleting…" : "Delete set"}</button></div>
      </div> : <form className="dialog-body" onSubmit={saveSetSettings}>
        <label className="field"><span>Set name</span><input required maxLength={80} value={setSettings.name} onChange={event => setSetSettings({ ...setSettings, name: event.target.value })} /></label>
        <ParticipantSettings value={setSettings.participants as Person[]} change={participants => setSetSettings({ ...setSettings, participants })} />
        {formError && <p className="form-error" role="alert">{formError}</p>}
        <div className="dialog-actions"><button type="button" className="text-button delete-action" disabled={busy} onClick={() => setConfirmSetDelete(true)}><Trash2 size={16} /> Delete set</button><button type="button" className="button button-secondary" disabled={busy} onClick={() => setSetSettings(null)}>Cancel</button><button className="button button-primary" disabled={busy}>{busy ? "Saving…" : "Save settings"}</button></div>
      </form>}
    </Modal>}

    {review && <Modal title={review.saved ? "Recorded combined settlement" : "Review combined settlement"} close={() => { if (!busy) setReview(null); }}>
      <form className="dialog-body settlement-review" onSubmit={recordCombined}>
        {review.saved && <p>Recorded {displayDate(review.saved.date)}</p>}
        <section aria-label="Actual payments">
          <h3>{review.saved ? "Recorded cash transfers" : "Cash transfers to make"}</h3>
          {review.plan.payments.length ? review.plan.payments.map(payment =>
            <div className="transfer-row" key={payment.from + ":" + payment.to}><TransferPeople payment={payment} /><strong>{inr(payment.paise)}</strong></div>,
          ) : <p>No cash transfers are needed. The amounts below offset each other.</p>}
        </section>
        <section aria-label="Expense set allocations">
          <h3>Allocations by expense set</h3>
          <p>{review.saved ? "These allocations cleared the balances in each set." : "These ledger entries clear each set’s balances. Send only the cash transfers listed above."}</p>
          {[...reviewAllocations].map(([setId, allocations]) => <div className="review-set" key={setId}>
            <h4>{setNames.get(setId)}</h4>
            {allocations.map(payment => <div className="transfer-row" key={payment.from + ":" + payment.to}><TransferPeople payment={payment} /><strong>{inr(payment.paise)}</strong></div>)}
          </div>)}
        </section>
        {!review.saved && review.plan.payments.length > 0 && <label className="review-confirm"><input type="checkbox" checked={review.acknowledged} onChange={event => setReview({ ...review, acknowledged: event.target.checked })} /> I’ve made the cash transfers listed above.</label>}
        {(formError || reviewStale) && <p className="form-error" role="alert">{formError || "Balances changed. Review the updated plan before submitting."}</p>}
        <div className="dialog-actions">
          <button type="button" className="button button-secondary" disabled={busy} onClick={() => setReview(null)}>{review.saved ? "Close" : "Cancel"}</button>
          {!review.saved && (reviewStale
            ? <button type="button" className="button button-primary" disabled={busy} onClick={openReview}>Review updated plan</button>
            : <button className="button button-primary" disabled={busy || combinedPending || !review.plan.allocations.length || (review.plan.payments.length > 0 && !review.acknowledged)}>{busy ? "Saving…" : approvals ? "Submit for approval" : "Record settlement"}</button>)}
        </div>
      </form>
    </Modal>}

    {draft && <Modal title={deleting ? "Delete transaction?" : draft.revision ? "Edit transaction" : draft.kind === "expense" ? "Add an expense" : "Record a settlement"} close={() => { if (!busy) setDraft(null); }}>
      {deleting ? <div className="dialog-body">
        <p>Delete “{draft.description}”? {approvals ? "The entry stays in balances until another editor approves the deletion." : "The entry will be removed from balances immediately."}</p>
        {formError && <p className="form-error" role="alert">{formError}</p>}
        <div className="dialog-actions"><button className="button button-secondary" disabled={busy} onClick={() => setDeleting(false)}>Go back</button><button className="button button-danger" disabled={busy || Boolean(draftPending)} onClick={() => void remove()}>{busy ? "Saving…" : approvals ? "Request deletion" : "Delete transaction"}</button></div>
      </div> : <form className="dialog-body" onSubmit={save}>
        <p className="draft-scope">Expense set · {setNames.get(draft.setId)}</p>
        {draftPending && <p className="form-error" role="status">This transaction already has a request awaiting approval.</p>}
        <div className="form-grid">
          <label className="field"><span>Payment date</span><input type="date" required value={draft.date} onChange={event => updateDraft({ date: event.target.value })} /></label>
          <label className="field"><span>Paid by</span><span className="select-wrap"><select value={draft.payer} onChange={event => {
            const payer = event.target.value as Person;
            updateDraft({ payer, beneficiaries: draft.kind === "settlement" && draft.beneficiaries.includes(payer) ? [] : draft.beneficiaries });
          }}>{balancePeople.map(name => <option key={name} value={name}>{names[name]}</option>)}</select><ChevronDown size={15} /></span></label>
          <label className="field full"><span>Description</span><input required maxLength={120} placeholder={draft.kind === "expense" ? "e.g. Train tickets to Osaka" : "e.g. Bank transfer"} value={draft.description} onChange={event => updateDraft({ description: event.target.value })} /></label>
          {draft.kind === "expense" ? <label className="field full"><span>Category</span><span className="select-wrap"><select value={draft.category} onChange={event => updateDraft({ category: event.target.value as Category })}>{categories.map(name => <option key={name}>{name}</option>)}</select><ChevronDown size={15} /></span></label>
            : <label className="field full"><span>Paid to</span><span className="select-wrap"><select required value={draft.beneficiaries[0] ?? ""} onChange={event => updateDraft({ beneficiaries: event.target.value ? [event.target.value as Person] : [] })}><option value="">Choose a recipient</option>{draftPeople.filter(name => name !== draft.payer).map(name => <option key={name} value={name}>{names[name]}</option>)}</select><ChevronDown size={15} /></span></label>}
          <label className="field"><span>Original amount</span><input required type="number" min="0.001" step="0.001" max="999999999.999" inputMode="decimal" placeholder="0.00" value={draft.amount} onChange={event => updateDraft({ amount: event.target.value })} /></label>
          <label className="field"><span>Currency</span><span className="select-wrap"><select value={draft.currency} onChange={event => {
            const currency = event.target.value as Currency;
            updateDraft({ currency, rate: currency === "INR" ? "1" : "" });
          }}>{currencies.map(code => <option key={code}>{code}</option>)}</select><ChevronDown size={15} /></span></label>
          {draft.currency !== "INR" && <label className="field full"><span>Exchange rate · INR per 1 {draft.currency}</span><input required type="number" min="0.0000000001" max="999999.9999999999" step="any" inputMode="decimal" placeholder="Enter the rate you want to use" value={draft.rate} onChange={event => updateDraft({ rate: event.target.value })} /></label>}
          {draft.kind === "expense" && <fieldset className="field full benefit-field"><legend>Who benefited?</legend><div className="checkboxes">{draftPeople.map(name => <label key={name} className="check-option"><input type="checkbox" checked={draft.beneficiaries.includes(name)} onChange={event => updateDraft({ beneficiaries: event.target.checked ? [...draft.beneficiaries, name] : draft.beneficiaries.filter(value => value !== name) })} />{names[name]}</label>)}</div></fieldset>}
          <label className="field full"><span>Receipt note <small>(optional)</small></span><textarea rows={2} maxLength={2000} placeholder="Receipt reference, link, or payment details" value={draft.note} onChange={event => updateDraft({ note: event.target.value })} /></label>
        </div>
        <div className="conversion">
          <div><span>Converted amount</span><strong>{estimate === null ? "—" : inr(estimate)}</strong></div>
          {draftShares && draft.beneficiaries.length > 0 && <small>{draft.beneficiaries.map(name => names[name] + " " + inr(draftShares[name])).join(" · ")}</small>}
        </div>
        {formError && <p className="form-error" role="alert">{formError}</p>}
        <div className="dialog-actions">{draft.revision && <button type="button" className="text-button delete-action" disabled={busy || Boolean(draftPending)} onClick={() => setDeleting(true)}>Delete</button>}<button type="button" className="button button-secondary" disabled={busy} onClick={() => setDraft(null)}>Cancel</button><button type="submit" className="button button-primary" disabled={busy || Boolean(draftPending)}>{busy ? "Saving…" : approvals ? "Submit for approval" : "Save transaction"}</button></div>
      </form>}
    </Modal>}

    {auditTarget !== undefined && !selectedRequest && <Modal title={auditEntry ? "History for " + auditEntry.description : "Audit history"} close={() => setAuditTarget(undefined)}>
      <div className="dialog-body">
        {auditEntry && !auditRequests.some(request => request.action === "create" || request.action === "combined")
          && <p>Existing entry created {auditTime.format(auditEntry.created)}. The original author is unavailable.</p>}
        {auditRequests.length ? <ul className="audit-list audit-list-dialog">{auditRequests.map(request => <li key={request.id}>
          <div><strong>{requestTitle(request)}</strong><small>{auditLabels[request.action]} · {request.submittedBy} · {auditTime.format(request.submittedAt)}</small></div>
          <button className="button button-secondary" onClick={() => openRequest(request.id)}>{request.postedDirectly ? "Posted" : request.decision ? decisionLabels[request.decision] : "Pending"}</button>
        </li>)}</ul> : <p>{auditEntry ? "No changes have been recorded." : "No transaction history for this expense set yet."}</p>}
      </div>
    </Modal>}

    {selectedRequest && <Modal key={selectedRequest.id} title={auditLabels[selectedRequest.action]} close={() => { if (!busy) setRequestId(null); }}>
      <div className="dialog-body">
        <p><strong>{requestTitle(selectedRequest)}</strong></p>
        <p>Submitted by {selectedRequest.submittedBy} · {auditTime.format(selectedRequest.submittedAt)}</p>
        {selectedRequest.decision && selectedRequest.decidedAt !== null
          ? <p>{selectedRequest.postedDirectly ? "Posted without approval" : decisionLabels[selectedRequest.decision] + " by " + selectedRequest.decidedBy} · {auditTime.format(selectedRequest.decidedAt)}</p>
          : <p>{selectedRequest.mine || !canEdit ? "Awaiting another editor’s approval." : "Pending your review."}</p>}
        <RequestDetails request={selectedRequest} setNames={setNames} />
        {selectedRequest.decision && auditTarget !== selectedRequest.targetId && <button className="text-button" onClick={() => {
          setAuditTarget(selectedRequest.targetId);
          setRequestId(null);
        }}>View full transaction history</button>}
        {selectedRequest.action === "combined" && !selectedRequest.decision && selectedRequest.baseRevision !== workspace.revision
          && <p className="form-error" role="status">Balances changed since submission. A refreshed settlement plan needs to be submitted.</p>}
        {formError && <p className="form-error" role="alert">{formError}</p>}
        <div className="dialog-actions">
          <button className="button button-secondary" disabled={busy} onClick={() => setRequestId(null)}>{auditTarget !== undefined ? "Back to history" : "Close"}</button>
          {canEdit && !selectedRequest.decision && (selectedRequest.mine
            ? <button className="button button-secondary" disabled={busy} onClick={() => void decide(selectedRequest, "withdrawn")}>Withdraw request</button>
            : <>
              <button className="button button-secondary" disabled={busy} onClick={() => void decide(selectedRequest, "declined")}>Decline</button>
              <button className="button button-primary" disabled={busy || (selectedRequest.action === "combined" && selectedRequest.baseRevision !== workspace.revision)}
                onClick={() => void decide(selectedRequest, "approved")}>Approve</button>
            </>)}
        </div>
      </div>
    </Modal>}

    {exportOpen && <Modal title="Export CSV" close={() => setExportOpen(false)}><div className="dialog-body export-options">
      <button className="export-option" onClick={exportTransactions}><ReceiptText size={21} /><span><strong>Transactions</strong><small>{filtered.length} matching applied entries with receipt notes and approval details</small></span><Download size={18} /></button>
      <button className="export-option" onClick={exportSummary}><ChartNoAxesColumn size={21} /><span><strong>Balance summary</strong><small>Balances and suggested transfers for {scopeTitle}</small></span><Download size={18} /></button>
    </div></Modal>}
    {helpOpen && <Modal title="How balances work" close={() => setHelpOpen(false)}><div className="dialog-body help-copy">
      <p><strong>Convert.</strong> Enter the INR value of one unit of the original currency. The ledger saves that rate with the payment and rounds the converted total to the nearest paise.</p>
      <p><strong>Split.</strong> Each expense is divided equally among the people you select. Leftover paise are allocated in the order {scopedPeople.map(name => names[name]).join(", ")}.</p>
      <p><strong>Settle.</strong> A positive balance is money to receive and a negative balance is money to pay. Record each repayment in its set, or choose All sets to review net cash transfers and allocations together.</p>
      <p><strong>Review.</strong> {approvals ? "Another editor must approve new transactions, edits, and deletions." : "New transactions, edits, and deletions post immediately."} Open Audit history to see what changed.</p>
    </div></Modal>}
  </div>;
}
