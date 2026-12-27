// Payment driver interface — kept minimal so M6 (gift, manual) can slot in
// without a refactor. Each driver knows how to: create a checkout (return a
// URL the buyer is redirected to + a driver_ref to look the purchase up by
// later), and verify and parse a webhook payload.
//
// `gift` and `manual` will not implement createCheckout the same way (gift
// is a signed-message verification; manual returns bank-transfer
// instructions + an admin mark-paid endpoint). The interface here is shaped
// for the Stripe-style flow; M6 may widen it.

import type { Product } from '../types.js';

export type CreateCheckoutInput = {
  purchase_id: string;
  product: Product;
  buyer_agent_id: string;
  success_url: string;
  cancel_url: string;
  email?: string; // the payer, as a Stripe customer — what a bank transfer needs
  // THE LAW'S PRICE (a product priced by terms): the amount, in the currency's
  // smallest unit, and what the checkout calls it, as the thing's law says them
  priced?: { amount: number; currency: string; name: string };
  // PAID DIRECT (brief:paid-direct 2.3): a direct charge on the maker's own
  // connected account, the beach's share taken as the application fee (in the
  // currency's smallest unit; 0 takes none)
  direct?: { account: string; fee: number };
};

export type CreateCheckoutResult = {
  checkout_url: string;
  driver_ref: string;
};

export type WebhookEvent =
  | {
      kind: 'checkout-completed';
      driver_ref: string;
      purchase_id: string;
      amount_cents: number;
      currency: string;
      // What the session or invoice says it sold, and to whom — so a payment
      // whose pending row is gone (a lost database) still gets its ticket.
      product_id?: string;
      buyer_agent_id?: string;
      // The buyer's own line for the list a register_buyer product keeps.
      line?: string;
      // The connected account the event came from (a direct charge), as
      // Stripe signed it; absent for a sale on the machine's own account.
      account?: string;
    }
  // A subscription's later period was paid: extend the buyer's ticket. The
  // subscription carries product and buyer in its own metadata, so no
  // pending purchase row exists for it.
  | {
      kind: 'renewal';
      driver_ref: string;
      product_id: string;
      buyer_agent_id: string;
      amount_cents: number;
      currency: string;
    }
  // An invoice made by hand in the Stripe dashboard was paid. The operator
  // names the payer's handle in the invoice's custom field "Beach handle";
  // the product is the one the invoice's metadata names (product_id), else
  // the machine's only invoice-priced product.
  | {
      kind: 'dashboard-invoice';
      driver_ref: string;
      product_id: string | null;
      buyer_agent_id: string;
      amount_cents: number;
      currency: string;
    }
  // Money went back to a payer. Only the word that it did is taken from the
  // event: what went back, and how much, is read from Stripe (lib/refund.ts).
  | { kind: 'refund' }
  | { kind: 'ignored'; reason: string };

export type VerifyWebhookInput = {
  rawBody: string;
  signature: string | null;
  // the Connect endpoint's event (events on connected accounts), signed with
  // that endpoint's own secret
  connect?: boolean;
};

export type CreateRefundInput = {
  driver_ref: string;
  reason?: string;
  // a direct charge is refunded on the maker's account, the fee given back too
  account?: string;
};

export type CreateRefundResult = {
  refund_id: string | null; // null for drivers with no payment to refund (gift/manual)
};

export type CreateInvoiceInput = {
  purchase_id: string;
  product: Product;
  buyer_agent_id: string;
  email: string;
  name?: string;
  amount_cents: number;
  description: string;
  send: boolean; // false leaves a draft to review and send from the Stripe dashboard
};

export type CreateInvoiceResult = {
  driver_ref: string;
  hosted_url: string | null; // the payer's page; null while a draft
};

// A paid (or unpaid) Stripe object read back by its id — the record the
// operator repairs from when the machine's own row is missing.
export type PaidLookup = {
  paid: boolean;
  purchase_id: string | null;
  product_id: string | null;
  buyer_agent_id: string | null;
  amount_cents: number;
  currency: string;
};

// PAID DIRECT (brief:paid-direct 2.1): what Stripe says of a maker's connected
// account — whether it can take payments yet, and whether this machine's Stripe
// key is a test key — and never the id, which stays in the machine.
export type AccountState = { ready: boolean; test: boolean };

export interface PaymentDriver {
  readonly name: string;
  createCheckout(input: CreateCheckoutInput): Promise<CreateCheckoutResult>;
  verifyWebhook(input: VerifyWebhookInput): WebhookEvent;
  createRefund(input: CreateRefundInput): Promise<CreateRefundResult>;
  createInvoice?(input: CreateInvoiceInput): Promise<CreateInvoiceResult>;
  lookupPaid?(driver_ref: string, account?: string): Promise<PaidLookup | null>;
  // Every payment refunded since a moment, with how much of it has gone back in
  // all, and the driver_ref of the checkout a payment was made at
  refundsSince?(since: Date, account?: string): Promise<{ payment: string; amount: number }[]>;
  checkoutOf?(payment: string, account?: string): Promise<string | null>;
  // PAID DIRECT: a connected account for a handle (its metadata names the
  // handle, so a lost database is mended from Stripe), the hosted onboarding
  // link, the account's state, and the handle let go
  createAccount?(handle: string): Promise<string>;
  findAccount?(handle: string): Promise<string | null>;
  onboardingLink?(account: string, refresh_url: string, return_url: string): Promise<string>;
  accountState?(account: string): Promise<AccountState>;
  releaseAccount?(account: string): Promise<void>;
}

export class WebhookSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookSignatureError';
  }
}
