# ticketing-agent

Reference issuer + verifier for the [bsp-mcp payway convention](https://github.com/pscale-commons/bsp-mcp-server/blob/main/docs/payway.md).

A small Node/Hono service that:

1. Takes payment for participation in a `sed:` collective.
2. Issues a *ticket grain* on the substrate via `pscale_grain_reach`.
3. Runs a verifier that walks each watched collective every few seconds and writes `[ticket-verified | ticket-rejected | ticket-expired]` envelopes into a public audit log on its own beach.

Forkable in an afternoon. The whole thing is ~2k lines of TypeScript over a small SQLite database. The substrate (bsp-mcp) does the load-bearing work; this agent is a thin layer between Stripe and the beach.

> **Federation guarantees** (§6 of the protocol): no central issuer, no central client, no protocol-level fees. Anyone can stand up their own deployment; a frame-owner switches issuers in a five-minute migration.

## What's in the box

| Capability | Status | Where |
|---|---|---|
| HTTP + config + SQLite skeleton | ✅ M0 | `src/index.ts`, `src/server.ts`, `src/lib/{env,log,config,db}.ts` |
| Envelope grammar + grain helpers (establish, walk, revoke) | ✅ M1 | `src/lib/{envelope,grain,pscale}.ts` |
| Public catalogue page | ✅ M2 | `src/routes/catalogue.ts` |
| Stripe Checkout, webhook, idempotent issuance, rate-limit caps | ✅ M3 | `src/drivers/stripe.ts`, `src/routes/{purchase,webhook}.ts`, `src/lib/rate-limit.ts` |
| Verifier daemon, eight-rule check, public audit log, expiry sweep, revocation sweep | ✅ M4 / M5 | `src/lib/{verifier,audit}.ts` |
| Refunds, made here or in Stripe: grain revoke + a minus line at the shore | ✅ M5 | `src/lib/refund.ts`, `src/routes/admin.ts` |
| Rounds, once a minute: a write the beach missed is made again, refunds made in Stripe are heard | ✅ | `src/lib/{owed,rounds}.ts` |
| Gift driver (Ed25519-signed redemption) | ✅ M6 | `src/drivers/gift.ts` |
| Manual driver (bank transfer + admin mark-paid) | ✅ M6 | `src/drivers/manual.ts` |
| Paid direct: a maker's own Stripe account, bound by their key (Stripe Connect, direct charges) | ✅ | `src/lib/connect.ts`, `src/routes/connect.ts` |

## Stack

- Node 22, TypeScript, ES modules
- Hono on `@hono/node-server`
- `better-sqlite3` for purchase records, idempotency keys, refund tracking, and verifier decision history
- `pino` with secret redaction
- `zod` for env + YAML validation
- `tweetnacl` for Ed25519 signature verification (gift driver)
- `stripe` for Checkout Session + webhooks (Stripe driver)

The substrate connection is a tiny in-tree HTTP MCP client over `bsp-mcp`'s Streamable HTTP transport — no MCP SDK dependency.

## Three-command install

```bash
git clone <this-repo> ticketing-agent && cd ticketing-agent
npm install
cp .env.example .env && cp config/agent.yaml.example config/agent.yaml
# ── edit .env and config/agent.yaml ──
npm run dev
```

`/health` should return your agent identity. The catalogue is at `/`.

## Configuration

Two files — both are validated at startup; bad values fail loud rather than silently.

### `.env`

| Variable | Required for | Notes |
|---|---|---|
| `TICKET_AGENT_SECRET` | All flows | This is your pscale agent secret. Used as the HMAC key for per-grain passphrase derivation; rotating it invalidates revocation authority on previously-issued grains, so do this carefully. |
| `ADMIN_TOKEN` | All flows | Bearer token gating `/admin/*` endpoints. |
| `STRIPE_SECRET_KEY` | Stripe products | Otherwise leave unset. |
| `STRIPE_WEBHOOK_SECRET` | Stripe products | Webhook signature verification is non-negotiable. |
| `STRIPE_CONNECT_WEBHOOK_SECRET` | Paid direct | The signing secret of the endpoint that listens to events on connected accounts (`/webhook/stripe-connect`). Without it, direct tickets are refused as not yet on sale. |
| `RATE_LIMIT_WEBHOOK` | Optional | If set, POSTed when a per-product cap is hit at issuance. |
| `PORT` | Optional, defaults `8080` | |
| `PUBLIC_URL` | Optional, defaults `http://localhost:8080` | Used in `success_url` / `cancel_url` for Stripe and in catalogue links. |
| `LOG_LEVEL` | Optional, defaults `info` | `trace`-`fatal`. |
| `PURCHASES_DB_PATH` | Optional, defaults `./data/purchases.sqlite` | |

### `config/agent.yaml`

Declares the agent's identity, the bsp-mcp endpoint it talks to, the products it sells, and which collectives the verifier watches. See [`config/agent.yaml.example`](config/agent.yaml.example) for a full example with all three driver kinds.

```yaml
agent:
  id: agent:my-tickets             # any unique pscale agent_id
  secret_env: TICKET_AGENT_SECRET
  pscale_mcp_url: https://bsp.hermitcrab.me/mcp/v1
  beach: https://beach.happyseaurchin.com   # optional: where buyers' names stand (the buy page's "did you mean …?")

products:
  - id: character-30d
    # issuer: my-frame-tickets     # optional: this product's own grain handle — one grain
    #                              # stands per (issuer, buyer), so give each product sold
    #                              # to the same people its own
    sed: sed:my-frame-cast
    face: character                # character | author | designer
    scope: frame:my-frame          # exact, prefix-pattern (frame:foo-*), or beach:X
    duration_days: 30
    rate_limit:
      max_per_hour: 100
      max_per_day: 500
    price:
      driver: stripe
      stripe_price_id: price_XXX
    description: "Play a character in my frame for 30 days"

  - id: founders1                  # a public list of backers, one per tier
    title: "Founding supporter — £50" # the buy page's heading (default: the id)
    issuer: founder-tickets
    sed: sed:founders1             # the list: one entry per paid buyer
    face: author
    scope: frame:founders1
    duration_days: 36500           # shown as "for good"
    register_buyer: true           # on payment, settle the buyer into `sed` with the
                                   # date and an optional line asked for at checkout
    price:
      driver: stripe
      stripe_price_id: price_XXX
    description: "Back the beach with £50, once"

  - id: founders                   # any amount: the amount picks the list
    sed: "sed:founders{pscale}"    # {pscale} = the place-value of the sum's first digit
    register_buyer: true           #   (£50 → founders1, £500 → founders2, £1,000 → founders3)
    bank_transfer: true            # offer a Stripe bank transfer beside the card: each payer
                                   # gets a virtual account; the money is matched when it lands
                                   # (checkout.session.async_payment_succeeded). Asks the email.
    price:
      driver: stripe
      stripe_price_id: price_XXX   # a price with custom_unit_amount (pay what you want)
    # …issuer, face, scope, duration_days, title, description as above

  - id: ticket                     # the one ticket: a beach for a while, and a line at its shore
    sed: sed:beach-tickets
    scope: beach:example           # a season pass: every payway-gated collective on that beach
    duration_days: 30
    shore_ledger: ledger:shore-tickets  # on payment, also append 'IN — £<amount> · from <giver> ·
                                   # for <thing, thing · column, the beach, or anything> · held by
                                   # <handle> · until <date>' to this ledger, latched to this
                                   # machine's own key as a list_block is; the link may carry
                                   # ?held_by=, ?for= (a thing, beach or anything), ?as= (makers,
                                   # players or bringers) and ?from=; and for a game, ?kind=cup
                                   # (one cup of it, at its law's cup ticket) or ?cup=<name> (a
                                   # place in that cup, at the entry its maker set, until the day
                                   # after its final), written '· a cup' or '· cup <name>'. A payment
                                   # given back is its line again with a minus sum, '· refunded'. The
                                   # ledger is founded as the machine starts, and sold for once held
    price:
      driver: stripe
      terms: https://example.com/api/engine   # THE LAW'S PRICE: no Stripe price at all — each ticket
                                   # is charged what the thing's own law offers ('ticket: 30 days ·
                                   # £3 · opens a seat'), read from the beach's engine at checkout
                                   # (?thing=<for>; the beach's contributions for for=beach, its own
                                   # prices for anything), and for the while it names. Sold only where
                                   # the law names this product's address as its machine; a law that
                                   # says 'test' takes no money. A law that opens a seat has its holder
                                   # written on seats:<thing>, a list only this machine writes. Or
                                   # stripe_price_id, as above, for one fixed price; never both.
    # …face, title, description as above

  - id: consultancy                # priced per job — see "Invoice" below
    issuer: my-consultancy-tickets
    sed: sed:my-consultancy
    face: designer
    scope: beach:my.beach.host
    duration_days: 365
    price:
      driver: invoice
      currency: gbp
    description: "Consultancy, priced per job"

verifier:
  poll_interval_seconds: 5
  # Defaults to the union of products[].sed if omitted.
  # watch:
  #   - sed:my-frame-cast
```

## Endpoints

### Public

- `GET /` — product catalogue (HTML; `Accept: application/json` for the JSON form).
- `GET /share/:product_id` — per-driver form. (Every product route answers at `/share/…` and, as an alias for links already out, `/buy/…`; the machine writes `/share/`.)
- `POST /share/:product_id` — start a purchase.
  - **Stripe**: `{ buyer_agent_id }` → returns `{ checkout_url, purchase_id }` (or 303 redirect for form posts).
  - **Gift**: `{ buyer_agent_id, gifter_agent_id, issued_at, nonce, signature }`. Signature is base64 Ed25519 over `ticket-gift:<product_id>:<buyer_agent_id>:<issued_at>:<nonce>`. Returns `{ ok, purchase_id, pair_id }` on success.
  - **Manual**: `{ buyer_agent_id }` → returns `{ purchase_id, status: "pending", instructions, reference }`.
- `GET /share/:product_id/{success,cancel}` — minimal landing pages.
- `POST /webhook/stripe` — Stripe Checkout Session webhook. Signature-verified, idempotent, rate-limited at issuance time.
- `POST /webhook/stripe-connect` — the same, for events on makers' connected accounts (a direct sale), signed with `STRIPE_CONNECT_WEBHOOK_SECRET`; a sale completes only from the account it was made on.
- `GET /connect/:handle` — open to anyone, from any page: `{ handle, connected, ready, test, dashboard? }`. Never the account id.
- `POST /connect` — `{ handle, issued_at, nonce, signature, stop?, back }`, signed by the handle's own key (see "Paid direct"); answers `{ url, ready }` (Stripe's hosted onboarding, or the maker's dashboard once ready) or, with `stop: true`, `{ stopped }`.
- `GET /health` — agent identity + product count; `ledgers`, the shore ledgers this machine holds under its own key; `owed`, how many writes the beach has yet to take; and `refunds_read`, when Stripe's refunds were last read (`null`: not yet, or the key may not read them).

### Admin (require `Authorization: Bearer <ADMIN_TOKEN>`)

- `GET /admin/purchases[?status=...]` — list purchases.
- `GET /admin/purchases/:id` — single row, with what it still owes the beach (`owed`).
- `GET /admin/rate-limit/:product_id` — current rate-limit decision for a product.
- `POST /admin/refund/:id` — Stripe refund, then what a refund calls for (see "Money given back"): the grain revoked, and the minus line at the shore. Body: `{ reason }` (no whitespace). Answers `{ ok, refund_id, revoked, shore?, owed }`; whatever is named in `owed` is made by a later round. The verifier picks up the revocation on its next tick and writes a `[ticket-rejected reason=revoked]` audit entry.
- `POST /admin/mark-paid/:id` — operator confirms a manual (bank transfer) purchase has cleared. Issues the grain and marks the row paid. Body: `{ notes }` (optional).
- `POST /admin/reissue/:id` — write the ticket for a purchase that was paid but whose grain failed to land (`status: failed`, e.g. bsp-mcp unreachable at the moment of payment). Marks the row paid on success. The rounds do this by themselves, from a minute after the failure; this does it now. `:id` is the purchase id or the Stripe invoice (`in_…`) / checkout session (`cs_…`); when the machine holds no row for it at all, the sale is read back from Stripe. Body: `{ notes }` (optional).
- `POST /admin/invoice` — raise a Stripe invoice for an invoice-priced product. Body: `{ product_id, buyer_agent_id, email, name?, amount_cents, description, send? }` (`amount_cents` in the currency's minor unit; `send: true` finalises and emails it, otherwise a draft waits in the dashboard).

## Driver flows

### Stripe

`product.price.driver: stripe` with `stripe_price_id` (one fixed Stripe price) or `terms` (the law's price: the amount the thing's law offers, checked against it and charged as a one-off price; see the ticket product above). Buyer hits POST `/buy/:product_id` with their `agent_id`; we create a Checkout Session with metadata that round-trips the purchase id and redirect them. Stripe's `checkout.session.completed` webhook signature-verifies, looks up the purchase, runs the authoritative rate-limit check, derives the per-grain passphrase from `TICKET_AGENT_SECRET`, and calls `pscale_grain_reach` on the buyer's agent_id. The grain lands; the row is marked `paid`.

A recurring price makes the checkout a **subscription**: the first period is issued as above, and each later period arrives as `invoice.paid` (`subscription_cycle`) and re-reaches the same grain with a fresh expiry. Give the product a `duration_days` a few days past the billing period so a retried card never lapses a ticket. The webhook endpoint must listen for `checkout.session.completed` **and** `invoice.paid` — and, for a product that offers a bank transfer, `checkout.session.async_payment_succeeded` (a transfer completes the checkout unpaid and pays when the money lands). Until Stripe has switched bank transfers on for the account, such a product's checkout falls back to card.

### Money given back

A refund ends what was bought, however it is made: `POST /admin/refund/:id`, Stripe's own Dashboard or app, or a maker's dashboard for a sale paid to them directly. The purchase is marked `refunded` once, and then:

- **On the grain.** One grain stands between the machine and each buyer, and each ticket of theirs is written there over the last. The grain is read first: where it carries another purchase's ticket nothing is touched; where the buyer holds another ticket that is paid for and still running, that one is written back; only where they hold none does a `[ticket-revoked]` envelope go to `<issuer-side>.1`, which the verifier picks up on its next tick.
- **At the shore**, for a product with a `shore_ledger`, the sale's own line again with a minus sum, and at its 7 the moment of the sale it gives back, which the beach's engine reads as that ticket ended and its money gone:

  ```
  IN — £1 · from ana · for football · held by ana · until 2027-01-26
  IN — −£1 · from ana · for football · held by ana · until 2027-01-26 · refunded
  ```
- **On a list** (a `register_buyer` product's, or a thing's seats) nothing is written: what reads one counts its lines. The name stays there, the log says so, and whoever keeps the list takes it off.

A sale that never got its ticket is not issued once it is refunded.

**Refunds made in Stripe** never pass through this machine, so it asks: it reads the refunds of the last 180 days on its own account and on each maker's account it has sold on, every minute for an hour after a sale there, every ten minutes for two days, and hourly after that. Nothing need be set up in Stripe, but a **restricted key** needs the `charge_read` permission; `/health` shows `refunds_read` once it has read them. Where a webhook endpoint also sends `charge.refunded` or `refund.created`, the machine asks at that moment too. A refund of **part** of a payment leaves the ticket standing and is only logged, and nothing here brings a ticket back where a refund later fails at Stripe. Subscriptions and invoices are refunded through `/admin/refund`.

On a direct sale `/admin/refund` gives the beach's fee back with the money (`· beach −£0.25`); a refund the maker makes in their own dashboard leaves it with the beach (`· beach £0`).

### What the beach has yet to take

A ticket paid for, its line at the shore and its seat, a refund's revocation and its line: each is kept in the `owed` table before it is tried and struck off once it stands, so a beach out of reach at that moment, or a machine stopped halfway, only makes it late. The rounds try again a minute later, then after two minutes, four, eight, up to once an hour, until it is done. An entry sent again is looked for in its block first, read from the beach itself, so it is never written twice. (A buyers' list that could not be written is still only logged, for the operator to write; and a sale that failed before this table was kept waits for `/admin/reissue`, which asks Stripe for the sum where none was kept.)

- **At the shore the line is what opens, not the grain**, so a sale there goes on where its grain is refused, and the grain follows when it can.
- **A block of the machine's own** (a shore ledger, a list, a thing's seats) is written in only once it is known to answer to a key derived from `TICKET_AGENT_SECRET` and to nobody without it. It is founded under that key, two appends beneath an address where nothing can stand prove it, writing nothing, and it must then be seen at `agent.beach`, the address this machine reads the beach by.
- **Nothing is sold that could not be written down.** Until its ledger is held, or while a line already paid for has failed twice, a shore ticket's form says to come back and no checkout is opened; and a ticket that opens a seat is on sale only where its list of seats is held too. `/health` names the ledgers that are held.
- **A slipped capital** (`Ana`, where the beach knows `ana`) is met by taking the name the beach knows, since the beach refuses the other for good.

### Paid direct (Stripe Connect)

A maker connects their own Stripe account once and is then the seller of their own tickets: the money goes straight into their account, and the beach's share is taken as an application fee (brief:paid-direct on the beach; payway 4.1 and 6.4: whoever owns a thing chooses the machine that sells it, with no cut at the protocol).

- **The key binds.** `POST /connect` carries a signature by the Ed25519 half the handle's passport publishes at its 9.1 (`pscale_key_publish`, as a gift's signature is checked), over `ticket-connect:<this machine's origin>:<handle>:<issued_at>:<nonce>` (`ticket-connect-stop:…` to stop), within ten minutes and once per nonce. No other hand can bind, change or stop a handle's account, and the word never leaves the maker's device: the page derives the pair from it, as the router does. A passport with no published half is told to publish first.
- **The account** is made the way a platform whose sellers sell for themselves makes one: `controller: { fees: { payer: 'account' }, losses: { payments: 'stripe' }, stripe_dashboard: { type: 'full' } }`, its metadata naming the handle. The maker goes through Stripe's hosted onboarding (an Account Link) and keeps their own full dashboard for payouts and refunds. The id stays in the machine (`payees`) and at Stripe; a signed connect after a lost database finds the account again rather than making a second one.
- **The law says so.** A thing's ticket line closing `· paid to <maker>` (one of the makers its law names; the engine reads it) is sold only once that maker is connected and Stripe says the account takes payments; otherwise the door says it is not yet on sale. A line with no `paid to` keeps the pot's way.
- **The sale** is a direct charge: the Checkout Session is created on the maker's account (`stripeAccount`), with `payment_intent_data.application_fee_amount` the beach's share — the engine's `direct share`, else its `beach share` (5%) — of the amount. Stripe's fees, refunds and disputes are the maker's. It completes at `/webhook/stripe-connect`, only from the account it was made on, and the IN line at the shore closes `· paid direct to <maker> · beach £<fee>`, which the engine shares none of. A refund from `/admin/refund` is made on the maker's account and gives the fee back; one the maker makes in their own dashboard leaves the fee with the beach (Stripe refunds an application fee only when the platform asks), and the machine hears of it by asking (see "Money given back").
- **Never written as pot money.** A direct sale whose row is gone is not reissued from Stripe's metadata (its line would lose "paid direct"): the machine logs it for the operator to write by hand.

### Gift

`product.price.driver: gift` with `gifters: [agent:host, ...]`. The gifter has previously run `pscale_key_publish` so their public Ed25519 key sits at `passport:9.ed25519`. They sign the canonical message `ticket-gift:<product_id>:<buyer_agent_id>:<issued_at>:<nonce>` and hand the buyer the result. The buyer (or an automated client) POSTs to `/buy/:product_id` with the signed bundle. We fetch the gifter's pubkey, verify the signature, and issue the grain inline — no payment processor in the loop.

The 24-hour `issued_at` window prevents replay of stale signatures; the `nonce` gives single-use semantics within the window.

### Invoice

`product.price.driver: invoice` with `currency` (and optional `days_until_due`, default 14): work priced per job. Two ways to raise one, both ticketed when Stripe reports the invoice paid (`invoice.paid`):

- **From the machine** — `POST /admin/invoice`. The invoice carries the payer's handle in a custom field **Beach handle**, and a customer the machine creates keeps that field as a default.
- **In the Stripe dashboard**, as you would any invoice — add a custom field named **Beach handle** holding the payer's handle, exactly as it stands on the beach. (A customer the machine created already carries it.) When it is paid, the ticket is issued for the machine's invoice product — or the product named by an invoice metadata key `product_id`, when the machine sells more than one. An invoice with no Beach handle is left alone: the money is recorded in Stripe and no ticket is written.

### Manual

`product.price.driver: manual` with optional `instructions`. POST `/buy/:product_id` returns the instructions text and a `reference` (the purchase id). The buyer sends payment out of band; the operator reconciles their bank statement and calls `POST /admin/mark-paid/:purchase_id`. The grain is issued at that moment.

## Verifier daemon

Runs in-process. On each tick (default every 5 seconds):

1. **Process collective**: for each watched `sed:` collective with a `_tickets` field, walk its registrations, find positions whose sub-position 1 is a `grain:<pair_id>:<side>` reference, and apply the eight-rule check from §2.4 of the protocol — face match, scope compat, expires in future, no revocation, issuer matches `_tickets.issuer`, no `credits=` field, etc. Write `[ticket-verified]` or `[ticket-rejected reason=...]` to the audit collective.
2. **Revocation sweep**: for each previously-verified row whose grain now carries a `[ticket-revoked]` envelope, write a fresh `[ticket-rejected reason=revoked]`.
3. **Expiry sweep**: for each previously-verified row whose `expires_at` has passed, write `[ticket-expired]`.

The audit collective is `sed:<verifier-bare-id>-audit-<yyyy-mm>` on the agent's beach. One per calendar month. Each entry's underscore is the verifier envelope, with `registration=<sed:...>` and `grain=<grain:...>` extension fields so external readers can correlate.

## Storage shape

SQLite at `data/purchases.sqlite`. Five tables:

- `purchases` — fiat-side state only. Pending → paid/rate_limited/failed/refunded transitions; idempotency key for webhooks; Stripe `driver_ref` for refund lookup; `gift` purchases use the nonce as `driver_ref`.
- `verifier_decisions` — local tracking of which `(collective, position, decision)` combinations have been written to the audit log. UNIQUE on the triple; a verified→revoked transition writes a new `rejected` row.

- `payees` — the Stripe account each handle is paid into, bound by that handle's key (paid direct). Never shown, never on the beach; the account's own metadata names the handle too.
- `connect_nonces` — each signed connect or stop, taken once.
- `owed` — each write to the beach that a sale or a refund calls for, from before it is tried until it stands.

**Ticket truth lives on the substrate, not in SQLite.** The local DB is purely for fiat-side bookkeeping.

## Running tests

```bash
npm run typecheck
npm test                                  # unit tests, all in-memory
npx tsx scripts/m1-roundtrip.ts          # live round-trip against bsp.hermitcrab.me
                                          # — uses an ephemeral dev agent_id
```

The unit tests cover envelope round-trips, the eight verifier rules, all driver flows (Stripe / gift / manual), refund + revocation paths, audit log appends, idempotency, and rate-limit windows. They run against an in-memory fake bsp-mcp so `npm test` never hits the network.

The M1 round-trip script is the integration smoke — establishes a grain, walks it, revokes, walks again — against a live bsp-mcp endpoint.

## Deploying

Three commands on a single VPS:

```bash
git clone <this-repo> /opt/ticketing-agent
cd /opt/ticketing-agent && npm install --production && npm run build
node dist/index.js                        # add a systemd unit / pm2 / etc
```

You'll need:

- A pscale `agent_id` and matching `TICKET_AGENT_SECRET`.
- A reachable bsp-mcp endpoint (`config.agent.pscale_mcp_url`).
- Your `_tickets` field added to each `sed:` collective you're issuing for, pointing at this agent and your `purchase_url`.
- Stripe keys (test mode is fine to start).
- A `ADMIN_TOKEN` (long random string).
- HTTPS in front (Stripe webhooks require it for production).
- **The config on the host, if your deploys carry no file.** `TICKET_AGENT_CONFIG_YAML` holds the whole config as YAML text and is read instead of the file `TICKET_AGENT_CONFIG` names, so a deploy from GitHub (or from any machine) runs the operator's products without a local `config/agent.yaml`.
- **`PURCHASES_DB_PATH` on persistent storage.** On a platform with ephemeral disks (Railway: `railway volume add --mount-path /data`, with `PURCHASES_DB_PATH=/data/purchases.sqlite`), a deploy without a volume wipes the purchase rows and the verifier's decisions. Stripe stays the record of every sale — a paid session or invoice whose row is gone is still ticketed from its own metadata, and `POST /admin/reissue/<in_…|cs_…>` repairs one by hand — but pending invoices, idempotency and the verifier's memory live in the database.

## Federation

A frame-owner switching from this issuer to another one updates `_tickets.issuer` and `_tickets.purchase_url` on their collective. Existing live grains stop being honoured by the new verifier (because they're from the old issuer); new purchases use the new path. Five-minute migration. Nothing about this agent's deployment encodes anything that couples a collective to it.

If you fork this repo for a multi-tenant SaaS, KYC integrations, or analytics, please keep that in your fork — the reference stays small (§6.3 of the protocol).

## License

MIT. See [LICENSE](LICENSE).
