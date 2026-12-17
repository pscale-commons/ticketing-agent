// THE LAW'S PRICE (the beach's financial engine, the block financial-engine 1.1113): a product priced by
// `terms` sells whatever a thing's own law offers, at the price and for the while that law names, read from the
// beach's engine at every checkout and never from the link that brought the buyer. The engine is the one reading
// of a law's ticket line ('ticket: 30 days · £3 · opens a seat'), so this machine parses no law of its own:
//
//   GET <terms>?thing=<thing>  → { law: {…, share, directShare?}, thing: { name, makers, ticket: { ticketDays,
//                                  ticketPrices, machine, opens, payee?, notOnSale? } | null, cup: { ticketDays,
//                                  ticketPrices, machine } | null, why? } }
//   GET <terms>?thing=<game>&cup=<name>  → the same, and thing.entry: { cup, title, final, until, ticketDays,
//                                  ticketPrices, machine, why? }, a place in that cup at the entry its maker set
//   GET <terms>                → { law: { machine, ticketDays, ticketPrices, contribution: { 2: 100, … } } }
//
// A thing sells nothing until its law names its makers and a ticket (the engine answers ticket null and why); the
// beach itself ('for=beach') is kept live at the contributions its law offers by plex; 'anything' at the beach's
// own ticket prices. A ticket is sold HERE only where the law names this machine as its machine: a law that says
// 'test' takes no money, whoever asks.

export type Opens =
  | { kind: 'live' }                      // its pages and live play, while it lasts (the engine's covered tier)
  | { kind: 'open' }                      // a game's open play: its open games, its world and its teams (ways:tickets 2.171)
  | { kind: 'seat' }                      // a seat: the holder on seats:<thing>, a list only this machine writes
  | { kind: 'colour'; colour: string }    // a colour's key: its keeper lets the holder in
  | { kind: 'cup' }                       // the making of one cup of a game (ways:tickets 2.172)
  | { kind: 'entry'; cup: string };       // a place in one cup of a game, until the day after its final (2.173)

// A GAME'S OWN TICKETS (ways:tickets 2.17): beside the game itself, a link may ask for one cup of it (kind=cup) or a
// place in one of its cups (cup=<name>), each priced as the engine reads it, never as the link says
export type Use = { kind: 'cup' } | { kind: 'entry'; cup: string };

export type Priced = {
  amounts: number[];   // pence, as the law offers them, the first its default
  days: number;
  machine: string;     // the machine the law names: its https address, or 'test'
  name: string;        // what the checkout calls it
  opens: Opens;
  until?: string;      // an entry's own end, the day after its cup's final (YYYY-MM-DD), where the engine names one
  // PAID DIRECT (brief:paid-direct 2.2): the maker its line says it is paid to, one of the makers its law names, and
  // the beach's share of a direct sale in percent (the engine's 'direct share', else its 'beach share'), taken as the fee
  payee?: string;
  share?: number;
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
// the beach's share of a direct sale, in percent: the engine's 'direct share' where its law names one, else its 'beach
// share' (financial-engine 1.11113), else 5 as the engine settled on 5 December 2026
function shareOf(law: Record<string, unknown>): number {
  for (const v of [law.directShare, law.share]) { const n = Number(v); if (v != null && v !== '' && Number.isFinite(n) && n >= 0 && n < 100) return n; }
  return 5;
}
function opensOf(o: unknown): Opens {
  const x = (o ?? {}) as { kind?: unknown; colour?: unknown };
  if (x.kind === 'seat') return { kind: 'seat' };
  if (x.kind === 'open') return { kind: 'open' };
  if (x.kind === 'colour' && typeof x.colour === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(x.colour)) return { kind: 'colour', colour: x.colour };
  return { kind: 'live' };
}

export async function readTerms(terms: string, forWhat: string, fetchImpl: typeof fetch = fetch, use?: Use): Promise<Priced | TermsError> {
  const thing = forWhat !== 'beach' && forWhat !== 'anything' ? forWhat : '';
  if (use && !thing) return { error: 'no_ticket', note: 'a cup, or a place in one, is of a game: name the game' };
  const url = thing ? `${terms}?thing=${encodeURIComponent(thing)}${use?.kind === 'entry' ? `&cup=${encodeURIComponent(use.cup)}` : ''}` : terms;
  let j: { law?: Record<string, unknown>; thing?: { makers?: unknown; ticket?: Record<string, unknown> | null; cup?: Record<string, unknown> | null; entry?: Record<string, unknown> | null; why?: string } };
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
  // ONE CUP OF A GAME: its law's cup ticket line, else the beach's (function:financial-engine 5.1), as the engine reads it
  if (use?.kind === 'cup') {
    const t = j.thing?.cup;
    if (!t) return { error: 'no_ticket', note: j.thing?.why || `${thing}'s law asks no ticket for a cup: its cups are made free` };
    const days = daysOf(t.ticketDays, 30), amounts = pence(t.ticketPrices);
    if (!amounts.length) return { error: 'no_ticket', note: `${thing}'s cup ticket names no price` };
    return { amounts, days, machine: String(t.machine ?? ''), name: `A cup of ${thing}`, opens: { kind: 'cup' } };
  }
  // A PLACE IN ONE CUP: the entry its maker set in the cup's own terms, held until the day after its final
  if (use?.kind === 'entry') {
    const t = j.thing?.entry;
    const amounts = pence(t?.ticketPrices);
    if (!t || !amounts.length) return { error: 'no_ticket', note: String(t?.why ?? '') || `the ${use.cup} cup of ${thing} asks no entry` };
    const until = typeof t.until === 'string' && /^\d{4}-\d\d-\d\d$/.test(t.until) ? t.until : undefined;
    const title = typeof t.title === 'string' && t.title.trim() ? t.title.trim().slice(0, 80) : `the ${use.cup} cup`;
    return { amounts, days: daysOf(t.ticketDays, 1), machine: String(t.machine ?? ''), name: `A place in ${title} · ${thing}`,
      opens: { kind: 'entry', cup: use.cup }, ...(until ? { until } : {}) };
  }
  if (thing) {
    const t = j.thing?.ticket;
    if (!t) return { error: 'no_ticket', note: j.thing?.why || `${thing}'s law sells no ticket` };
    const days = daysOf(t.ticketDays, 30), amounts = pence(t.ticketPrices);
    if (!amounts.length) return { error: 'no_ticket', note: `${thing}'s law names no price` };
    // PAID DIRECT: its line names one of its makers to be paid directly, or it is not yet on sale
    if (typeof t.notOnSale === 'string' && t.notOnSale) return { error: 'no_ticket', note: t.notOnSale };
    const payee = typeof t.payee === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(t.payee) ? t.payee : '';
    const makers = Array.isArray(j.thing?.makers) ? (j.thing!.makers as unknown[]).map((m) => String(m).toLowerCase()) : [];
    if (payee && !makers.includes(payee.toLowerCase())) return { error: 'no_ticket', note: `${payee} is not one of ${thing}'s makers: a ticket paid directly pays one of them, so it is not yet on sale` };
    return { amounts, days, machine: String(t.machine ?? ''), name: `A ticket for ${thing} · ${days} days`, opens: opensOf(t.opens),
      ...(payee ? { payee, share: shareOf(law) } : {}) };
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
