export const people = ["owner", "member2", "member3"] as const;
export const categories = ["Transport", "Accommodation", "Food & drink", "Activities", "Shopping", "Other"] as const;
export const currencies = ["INR", "JPY", "NZD", "SEK", "USD", "AUD", "EUR", "GBP", "SGD", "HKD", "CAD", "AED", "CHF", "CNY", "KRW", "THB"] as const;
export type Person = string;
export function participantOrder(names: Record<Person, string>): Person[] {
  return [...people.filter(person => Object.hasOwn(names, person)),
    ...Object.keys(names).filter(person => person.startsWith("p_")).sort()];
}
export type Category = typeof categories[number] | "Settlement";
export type Currency = typeof currencies[number];
export type Balances = Record<Person, number>;
export type Details = {
  kind: "expense" | "settlement";
  description: string;
  payer: Person;
  beneficiaries: Person[];
  category: Category;
  amount: string;
  currency: Currency;
  rate: string;
  paise: number;
  note: string;
};
export type Entry = Details & { id: string; date: string; created: number; revision: number };
export type Transfer = { from: Person; to: Person; paise: number };

const amountPattern = /^(?:\d{1,9}(?:\.\d{1,3})?|\.\d{1,3})$/;
const ratePattern = /^(?:\d{1,6}(?:\.\d{1,10})?|\.\d{1,10})$/;
const rupees = new Intl.NumberFormat("en-IN", {
  style: "currency", currency: "INR", minimumFractionDigits: 2, maximumFractionDigits: 2,
});

export function inr(paise: number) {
  return rupees.format(paise / 100);
}

function decimal(value: string) {
  const [whole, fraction = ""] = value.split(".");
  return { units: BigInt(whole + fraction), scale: BigInt(10) ** BigInt(fraction.length) };
}

export function toPaise(amount: string, rate: string) {
  if (!amountPattern.test(amount) || !ratePattern.test(rate)) return null;
  const a = decimal(amount);
  const b = decimal(rate);
  const scale = a.scale * b.scale;
  const converted = (a.units * b.units * BigInt(100) + scale / BigInt(2)) / scale;
  if (converted < BigInt(1) || converted > BigInt(100_000_000_000)) return null;
  return Number(converted);
}

export function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function zeros(participants: readonly Person[] = people): Balances {
  return Object.fromEntries(participants.map(person => [person, 0]));
}

export function splitShares(paise: number, beneficiaries: Person[], participants: readonly Person[] = people): Balances {
  const shares = zeros(participants);
  const ordered = participants.filter(person => beneficiaries.includes(person));
  const base = Math.floor(paise / ordered.length);
  const rest = paise % ordered.length;
  ordered.forEach((person, index) => {
    shares[person] = base + Number(index < rest);
  });
  return shares;
}

export function summarize<T extends Entry>(entries: T[], participants: readonly Person[] = people) {
  const paid = zeros(participants);
  const shares = zeros(participants);
  const balances = zeros(participants);
  let total = 0;
  let expenses = 0;
  const ordered = [...entries].sort((a, b) =>
    a.date.localeCompare(b.date) || a.created - b.created || a.id.localeCompare(b.id),
  );
  for (const entry of ordered) {
    balances[entry.payer] += entry.paise;
    if (entry.kind === "settlement") {
      balances[entry.beneficiaries[0]] -= entry.paise;
    } else {
      expenses += 1;
      total += entry.paise;
      paid[entry.payer] += entry.paise;
      const entryShares = splitShares(entry.paise, entry.beneficiaries, participants);
      for (const person of participants) {
        shares[person] += entryShares[person];
        balances[person] -= entryShares[person];
      }
    }
  }
  return { ordered, paid, shares, balances, total, expenses };
}

export function settlements(balances: Balances): Transfer[] {
  const participants = Object.keys(balances);
  const creditors = participants.filter(p => balances[p] > 0)
    .map(p => ({ person: p, left: balances[p] })).sort((a, b) => b.left - a.left);
  const debtors = participants.filter(p => balances[p] < 0)
    .map(p => ({ person: p, left: -balances[p] })).sort((a, b) => b.left - a.left);
  const transfers: Transfer[] = [];
  let d = 0;
  let c = 0;
  while (d < debtors.length && c < creditors.length) {
    const debtor = debtors[d];
    const creditor = creditors[c];
    const paise = Math.min(debtor.left, creditor.left);
    transfers.push({ from: debtor.person, to: creditor.person, paise });
    debtor.left -= paise;
    creditor.left -= paise;
    if (!debtor.left) d += 1;
    if (!creditor.left) c += 1;
  }
  return transfers;
}
