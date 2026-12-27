import type Database from 'better-sqlite3';
import type { Env } from './lib/env.js';
import type { Logger } from './lib/log.js';
import type { McpClient } from './lib/pscale.js';
import type { PaymentDriver } from './drivers/types.js';

export type Face = 'character' | 'author' | 'designer';

export interface RateLimit {
  max_per_hour: number;
  max_per_day: number;
}

export interface Product {
  id: string;
  // Bare handle this product's grains are reached from. Defaults to the
  // agent's own id. One grain exists per (issuer, buyer) pair, so two
  // products sold to the same buyer from one issuer would share — and
  // overwrite — one ticket; a product with its own issuer gets its own grain.
  issuer?: string;
  // The product's collective. A register_buyer product may write "{pscale}"
  // in it (sed:founders{pscale}): the list is then chosen by the amount paid,
  // the place-value of its first digit — £50 → 1, £500 → 2, £1,000 → 3.
  sed: string;
  face: Face;
  scope: string;
  duration_days: number;
  tier?: 'soft' | 'medium' | 'hard';
  rate_limit?: RateLimit;
  price: PriceConfig;
  description: string;
  // The buy page's heading; the product id when absent.
  title?: string;
  // A paid buyer is written into the product's sed: collective — the
  // product's public list (founding supporters) — with the date and an
  // optional line of their own, asked for at checkout.
  register_buyer?: boolean;
  // The list kept as an ORDINARY block only this machine can write — latched to
  // a key derived from TICKET_AGENT_SECRET — instead of the product's sed:
  // collective, which anyone may register into. Where an entry is worth
  // something (a seat that keeps beats at a world, counted by its keeper), the
  // list must not take an entry the machine did not write.
  list_block?: string;
  // Who the product is bought FOR: a handle on the beach (the default), or a
  // character at a world's tables — a seat — whose form asks for the
  // character, looks for it at the tables, and keeps the machinery out of sight.
  buyer?: 'handle' | 'character';
  // THE SHORE (the beach's financial engine, the block financial-engine 1.1 and
  // 1.12): each payment for this product also lands as one line in this ledger,
  // an ordinary block only this machine writes, latched as list_block is:
  // 'IN — £<amount> · from <giver> · for <thing or anything> · held by <handle> ·
  // until <date>'. The link that brings a buyer may say what the ticket is for
  // (?for=) and who gives it (?from=); the holder is the handle the ticket goes
  // to. The grain stays the payway ticket; the line is the money at the shore.
  shore_ledger?: string;
  // Offer a bank transfer beside the card: Stripe gives each payer a virtual
  // account of its own and matches the money when it lands, so the operator's
  // own bank details are never shown. Needs the payer's email before checkout;
  // until Stripe switches bank transfers on for the account, checkout is card.
  bank_transfer?: boolean;
}

export type PriceConfig =
  // A Stripe price is one of two: a fixed price made in Stripe (stripe_price_id), or
  // THE LAW'S PRICE (terms): the beach's engine reading, e.g.
  // https://happyseaurchin.com/api/engine, which says for each thing what its
  // own law asks (the block financial-engine 1.1113), read at every checkout and
  // charged as that amount, so a maker sets a price without the operator making
  // one in Stripe. A product priced by terms keeps a shore_ledger.
  | { driver: 'stripe'; stripe_price_id: string; terms?: undefined }
  | { driver: 'stripe'; terms: string; stripe_price_id?: undefined }
  | { driver: 'gift'; gifters: string[] }
  | { driver: 'manual'; instructions?: string }
  // Priced per job: the operator raises a Stripe invoice (POST /admin/invoice)
  // and the grain is issued when Stripe reports it paid.
  | { driver: 'invoice'; currency: string; days_until_due?: number };

export interface AgentConfig {
  agent: {
    id: string;
    secret_env: string;
    pscale_mcp_url: string;
    // The beach the grains live on and the buyers' names stand at. The buy
    // page reads its index to catch a handle typed a letter or a capital off.
    beach?: string;
  };
  products: Product[];
  verifier?: {
    watch?: string[];
    poll_interval_seconds?: number;
  };
}

export interface AppContext {
  env: Env;
  log: Logger;
  config: AgentConfig;
  db: Database.Database;
  mcp: McpClient;
  stripeDriver: PaymentDriver | null;
  giftDriver: PaymentDriver;
  manualDriver: PaymentDriver;
  live: Live;
}

// What this machine has found out since it started, kept in memory alone
export type Live = {
  own: Set<string>;              // the blocks known to answer to this machine's own key, and to nobody without it
  refunds_read: string | null;   // when Stripe's refunds were last read, or null while they have not been
  refunds: Map<string, number>;  // each refunded payment already dealt with, and how much of it had gone back
};
export function newLive(): Live {
  return { own: new Set(), refunds_read: null, refunds: new Map() };
}

export type { Env, Logger };
