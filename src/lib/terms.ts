// THE LAW'S PRICE (the beach's financial engine, the block financial-engine 1.1113): a product priced by
// `terms` sells whatever a thing's own law offers, at the price and for the while that law names, read from the
// beach's engine at every checkout and never from the link that brought the buyer. The engine is the one reading
// of a law's ticket line ('ticket: 30 days · £3 · opens a seat'), so this machine parses no law of its own:
//
//   GET <terms>?thing=<thing>  → { law: {…}, thing: { name, makers, ticket: { ticketDays, ticketPrices, machine,
//                                  opens } | null, why? } }
//   GET <terms>                → { law: { machine, ticketDays, ticketPrices, contribution: { 2: 100, … } } }
//
// A thing sells nothing until its law names its makers and a ticket (the engine answers ticket null and why); the
// beach itself ('for=beach') is kept live at the contributions its law offers by plex; 'anything' at the beach's
// own ticket prices. A ticket is sold HERE only where the law names this machine as its machine: a law that says
// 'test' takes no money, whoever asks.

export type Opens =
  | { kind: 'live' }                      // its pages and live play, while it lasts (the engine's covered tier)
  | { kind: 'seat' }                      // a seat: the holder on seats:<thing>, a list only this machine writes
  | { kind: 'colour'; colour: string };   // a colour's key: its keeper lets the holder in

export type Priced = {
  amounts: number[];   // pence, as the law offers them, the first its default
  days: number;
  machine: string;     // the machine the law names: its https address, or 'test'
  name: string;        // what the checkout calls it
  opens: Opens;
};

export type TermsError = { error: 'terms_unread' | 'no_ticket'; note: string };

const MAX_PENCE = 100000;   // £1,000: the most one ticket takes
const MAX_DAYS = 3660;

function pence(list: unknown): number[] {
  return (Array.isArray(list) ? list : []).map(Number).filter((p) => Number.isInteger(p) && p > 0 && p <= MAX_PENCE);
}
function daysOf(d: unknown, fallback: number): number {
  const n = Number(d);
  return Number.isFinite(n) && n > 0 && n <= MAX_DAYS ? n : fallback;
}
function opensOf(o: unknown): Opens {
  const x = (o ?? {}) as { kind?: unknown; colour?: unknown };
  if (x.kind === 'seat') return { kind: 'seat' };
  if (x.kind === 'colour' && typeof x.colour === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(x.colour)) return { kind: 'colour', colour: x.colour };
  return { kind: 'live' };
}

export async function readTerms(terms: string, forWhat: string, fetchImpl: typeof fetch = fetch): Promise<Priced | TermsError> {
  const thing = forWhat !== 'beach' && forWhat !== 'anything' ? forWhat : '';
  const url = thing ? `${terms}?thing=${encodeURIComponent(thing)}` : terms;
  let j: { law?: Record<string, unknown>; thing?: { ticket?: Record<string, unknown> | null; why?: string } };
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    const r = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: ac.signal }).finally(() => clearTimeout(timer));
    if (!r.ok) return { error: 'terms_unread', note: `the beach's engine answered ${r.status}` };
    j = (await r.json()) as typeof j;
  } catch (err) {
    return { error: 'terms_unread', note: `the beach's engine could not be read: ${(err as Error).message}` };
  }
  const law = j.law ?? {};
  if (thing) {
    const t = j.thing?.ticket;
    if (!t) return { error: 'no_ticket', note: j.thing?.why || `${thing}'s law sells no ticket` };
    const days = daysOf(t.ticketDays, 30), amounts = pence(t.ticketPrices);
    if (!amounts.length) return { error: 'no_ticket', note: `${thing}'s law names no price` };
    return { amounts, days, machine: String(t.machine ?? ''), name: `A ticket for ${thing} · ${days} days`, opens: opensOf(t.opens) };
  }
  if (forWhat === 'beach') {
    const c = (law.contribution ?? {}) as Record<string, unknown>;
    const amounts = pence(Object.keys(c).sort().map((k) => c[k]));
    if (!amounts.length) return { error: 'no_ticket', note: 'the beach offers no contribution' };
    return { amounts, days: 30, machine: String(law.machine ?? ''), name: 'Keeping the beach live · a month', opens: { kind: 'live' } };
  }
  const days = daysOf(law.ticketDays, 30), amounts = pence(law.ticketPrices);
  if (!amounts.length) return { error: 'no_ticket', note: 'the beach names no ticket price' };
  return { amounts, days, machine: String(law.machine ?? ''), name: `A ticket for anything · ${days} days`, opens: { kind: 'live' } };
}

// Sold here: the law names this machine, at this product's own address (…/share/<id> or …/buy/<id>)
export function soldHere(machine: string, publicUrl: string, productId: string): boolean {
  try {
    const m = new URL(machine), me = new URL(publicUrl);
    return m.protocol === 'https:' && m.origin === me.origin && new RegExp(`/(share|buy)/${productId.replace(/[^a-zA-Z0-9_-]/g, '')}/?$`).test(m.pathname);
  } catch {
    return false;
  }
}
