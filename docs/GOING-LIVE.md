# Going live — standing up the whole payway system

A runbook for a future session (or operator) to take the payway from "validated
in dev" to "a real person can buy a ticket and participate." Written 2026-06-04,
after the bsp-mcp federated-substrate port. Read this repo's `CLAUDE.md` and the
spec at `pscale://payway` first.

## 0. The four layers (what runs where)

```
USERS
  ▲  click "buy", then create
xstream-bsp / xstream-play   FRONT-END (separate repo) — the app users touch.
  ▲                          Reads the §9 config, shows the buy button, does Step A,
  │                          polls the audit log, unlocks. Talks to the beach directly.
ticketing-agent (THIS repo)  BACK-END — takes payment, issues ticket-grains, runs the
  ▲                          verifier. Talks to the beach THROUGH bsp-mcp.
bsp-mcp                      API — bsp() + 5 primitives. Ticket-blind. Reads/writes the beach.
  ▲
beach (beach.happyseaurchin.com)   STORAGE — the grains, the §9 payway config, the
                             registrations, and the public audit log live here.
```

The issuer (ticketing-agent) and the client (xstream-bsp) **never call each
other** — they coordinate only through the beach (grain + §9 config + audit log)
plus one HTTP redirect (user → the issuer's `purchase_url`). That decoupling is
the federation property; keep it.

## 1. Decisions before you start

- **Agent identity** — pick an `agent_id` (e.g. `agent:my-tickets`) and a bare handle (`my-tickets`). Generate a long random `TICKET_AGENT_SECRET` (the pscale agent secret; it HMAC-derives every per-grain passphrase, so rotating it invalidates revocation authority on already-issued grains).
- **bsp-mcp endpoint** — use the public `https://bsp.hermitcrab.me/mcp/v1`, or self-host (§2). The daemon issues + verifies through this.
- **Beach** — the default `https://beach.happyseaurchin.com` (a bsp-mcp forwards to it), or self-host a beach. Grains, collectives, and the audit log all land here.
- **Driver** — start with `manual` or `gift` (no payment processor) to prove the path; add `stripe` for real money (§7).
- **Collective + face + scope** — which `sed:` collective you gate, which CADO face it represents (`character`/`author`/`designer`), and what the ticket authorises (`frame:<id>`, `frame:<prefix>-*`, or — v2 — `beach:<host>`).

## 2. Substrate (beach + bsp-mcp)

**Option A — use the public substrate (zero infra).** Point the daemon at
`https://bsp.hermitcrab.me/mcp/v1`. It forwards to `beach.happyseaurchin.com`.
The beach is shared and federated — use **disposable handles** while testing and
clean up after (grains/`sed:` blocks need operator-KV cleanup, not HTTP DELETE).

**Option B — self-host bsp-mcp** (recommended for control / current code):

```bash
git clone https://github.com/pscale-commons/bsp-mcp-server ~/bsp-mcp && cd ~/bsp-mcp
npm install
PORT=3001 npm start          # serves /mcp/v1 ; forwards to DEFAULT_BEACH
# DEFAULT_BEACH env var overrides the beach (default beach.happyseaurchin.com)
```

Confirm reachable:

```bash
curl -sS -X POST http://localhost:3001/mcp/v1 \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}'
```

> Note: at time of writing the *deployed* hermitcrab build lagged main on some
> behaviours; if a falsy-arg-sensitive path (e.g. `gray:false`) misbehaves,
> test against a freshly-started current build (Option B) before assuming a daemon bug.

## 3. Deploy the ticketing-agent (M7)

```bash
git clone https://github.com/pscale-commons/ticketing-agent /opt/ticketing-agent
cd /opt/ticketing-agent && npm install && npm run build
cp .env.example .env                       # fill it in (below)
cp config/agent.yaml.example config/agent.yaml   # fill it in (below)
node dist/index.js                         # add systemd/pm2; put HTTPS in front
```

**`.env`** — `TICKET_AGENT_SECRET` (random), `ADMIN_TOKEN` (random; gates `/admin/*`), `PUBLIC_URL` (your https URL — used in Stripe success/cancel + catalogue links), `PORT`. For Stripe products also `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET`. Optional `RATE_LIMIT_WEBHOOK`, `LOG_LEVEL`, `PURCHASES_DB_PATH`.

**`config/agent.yaml`** — `agent.id`, `agent.secret_env: TICKET_AGENT_SECRET`, `agent.pscale_mcp_url` (your bsp-mcp endpoint from §2), `products[]` (id, sed, face, scope, duration_days, price.driver + driver fields, description), and `verifier.watch` (defaults to the union of `products[].sed`). See `config/agent.yaml.example`.

Verify: `GET /health` returns the agent identity; the catalogue renders at `/`. HTTPS in front is required for Stripe webhooks.

## 4. Turn the payway on for a collective (§5 onboarding)

This is the one write that gates a collective. Done by the frame-owner (who holds
the collective's admin lock), once per collective, via `bsp()`:

```
bsp(agent_id="sed:<collective>", block="<collective>",
    spindle="9", pscale_attention=-1,
    content={ "_": "payway config",
              "1": "agent:<issuer-id>",                       # 9.1 issuer  (your agent)
              "2": "https://<issuer-domain>/buy/<product>",   # 9.2 purchase_url
              "3": "character",                               # 9.3 face
              "4": "frame:<scene-id>",                        # 9.4 scope
              "5": "agent:<verifier-id>" },                   # 9.5 verifier (defaults to 9.1)
    secret="<collective admin secret>")
```

An empty/absent position 9 means the collective is **open** (anyone registers).
To migrate to a different issuer later, change 9.1 + 9.2 — a five-minute migration
(existing grains stop being honoured because they're from the old issuer).

> Storage shape: registrants land at floor-2+ positions (11, 12, …); a whole-block
> read nests them as a digit-trie (position `11` = `block["1"]["1"]`). Position 9
> holds the config. Sibling keys like `_tickets` are **invisible** to `bsp()` — do
> not use them.

## 5. Smoke-test the issuer + verifier (no client needed)

Fastest: the bundled live integration test, pointed at your bsp-mcp:

```bash
MCP_URL=http://localhost:3001/mcp/v1 npx tsx scripts/e2e-verify.ts
# drives issue → Step A register → verify → audit → revoke → revocation sweep,
# plus non-member + expired rejections. "ALL CHECKS PASSED" = the back-end works.
```

Or manual, exercising the real HTTP routes (manual driver, no Stripe):

1. `POST /buy/<product_id>` with `{ buyer_agent_id }` → `pending` purchase + instructions.
2. `POST /admin/mark-paid/<purchase_id>` (Bearer `ADMIN_TOKEN`) → issues the grain, marks `paid`.
3. The buyer/client performs **Step A** (register + attach grain ref — see §6).
4. The in-process verifier ticks → writes `[ticket-verified]` to `sed:<agent-bare>-audit-<yyyy-mm>`.

Confirm by reading that audit collective: it should hold a `[ticket-verified … registration=sed:<collective>:<pos> grain=grain:<pair>:<side>]` entry.

## 6. The client (xstream-bsp) — the user-facing half

Any §4-compliant payway-aware client works; the reference is **xstream-bsp**
(`~/Projects/xstream-bsp`). It reads the §9 config, surfaces the buy affordance,
performs Step A on grain arrival, polls the verifier's audit log, and unlocks.

**⚠ As of 2026-06-04 the reference client was built against the OLD substrate and
needs the same port this repo got** (see the audit notes). The load-bearing fixes:

- **Config read** (`src/kernel/paywall.ts` `readTickets`): read **position 9**
  numbered fields, not a `_tickets` sibling key. (Else the gate always reports
  "open" and no buy button appears.)
- **Step A second write** (`paywall.ts` `referenceGrainInRegistration`): use the
  ratified **Candidate A** — overwrite the whole position with
  `{ _: declaration, 1: "grain:<pair>:<side>" }` at `spindle="<position>"`,
  `pscale_attention=-len(position)`. **NOT** `spindle="<position>.1"` (rejected by
  the floor model). This MUST match the verifier's read shape, or nothing verifies.
- **Audit walk** (`paywall.ts` `walkVerifierAudit`): descend the digit-trie to find
  entries; flat `Object.entries(block)` finds nothing on the new beach.
- **Addressing convention**: the client's browser-side `bsp-client.ts` talks to
  beaches directly; confirm its `sed:`/`grain:` block addressing matches how
  bsp-mcp stores them, so client and verifier touch the SAME blocks.
- Cosmetic: `paywall` → `payway` rename across `src/kernel/*` + the banner.
- Already correct (leave alone): envelope parsing, the 8-rule local validation,
  the whole-block grain read, and the federation discipline (no issuer allowlist,
  issuer `agent_id` displayed, no interposition, reflexive-proportion UI).

After the port: configure the client with your bsp-mcp/beach endpoint and the
frame, and the `purchase_url` it opens must be your deployed `/buy/<product>`.

## 7. Stripe (real money)

Create a Stripe account + product/price; put the `price_id` in the product config
(`price: { driver: stripe, stripe_price_id: price_… }`). Point a Stripe webhook at
`https://<you>/webhook/stripe` and set `STRIPE_WEBHOOK_SECRET`. Test mode first.
The webhook is signature-verified, idempotent, and rate-limited at issuance.
Events: `checkout.session.completed`, and those README's "Stripe" names for bank
transfers and subscriptions. `charge.refunded` is worth adding and not needed:
with it a refund made in the Dashboard is heard at once, without it when the
machine next asks (§9).

## 8. Prove the federation property

Stand up **two** issuers under different `agent_id`s, point two collectives at them
(different 9.1/9.2), run a verifier for each, and confirm the client treats them
identically — no badge, no ranking, no allowlist. This is the §6.2 regression test;
it's easy to violate without realising.

## 9. Operations

- **Refund**: in Stripe, as you would any payment (*Payments* → the payment → *Refund*), or `POST /admin/refund/<purchase_id>` `{ reason }`. Either way the ticket ends: a `[ticket-revoked]` write to the grain (the verifier emits `[ticket-rejected reason=revoked]` on its next tick) and, for the shore's ticket, its line again with a minus sum. One made in Stripe is heard within a minute or two for an hour after the sale, within ten minutes for two days, and within the hour after that. Check first that `GET /health` shows a `refunds_read`: `null` means the key may not read refunds (a restricted key needs `charge_read`).
- **A sale the beach missed** is kept with what was paid and made again until it lands. `GET /health` counts what is `owed`; if that has not come down in an hour or two, `GET /admin/purchases` and the machine's log say which sale and why, and `/admin/reissue/<purchase_id>` tries a failed one now.
- **"Not just now" at the ticket's form**: the machine cannot write its ledger, and sells nothing for it until it can. `GET /health` leaves that ledger out of `ledgers`, and the log says what the beach answered.
- **Rate limits**: per-product hour/day caps (`§3.9`); cap-hit logs high-severity and (if `RATE_LIMIT_WEBHOOK` set) POSTs. Buyers are NOT auto-refunded on cap-hit — operator decides.
- **Audit log**: public, append-only, one `sed:<agent-bare>-audit-<yyyy-mm>` collective per month. Write-only from our side; for external observers.

## Appendix — the substrate shapes (hard-won, 2026-06)

- `pscale_grain_reach` takes bare `handle`/`partner_handle` (not `agent_id`/`partner_agent_id`); `agent_id` = beach URL. Response `pair_id` carries a `grain:` prefix.
- Grain whole-block: `block['9']` = parties map `{side: handle}`; envelope at `block[side]._`. A one-sided issuer reach is enough to verify.
- `sed:` payway config at `block['9']` numbered fields; registrants nest in a digit-trie; registration node is `{_: declaration, 1: grain-ref}` (Candidate A).
- `[ticket-revoked]`: PUBLIC write (`gray:false`) at `<issuer-side>.1`, `pscale_attention=-1` (grain sides sit at the floor). Works on a one-sided grain.
- `pscale_register` auto-creates the collective (no `pscale_create_collective`); ack is `Registered at sed:<coll>:<pos> on <beach>`.

## 10. The beach's one ticket, real (December 2026)

The beach's own pages (happyseaurchin.com `/ticket`, every game's ticket gate) sell through one product, `ticket`,
priced by the thing's law as the engine reads it (`price.terms` → `https://happyseaurchin.com/api/engine`), each payment
also written as one IN line at `ledger:shore-tickets` (README, "The one ticket"). It is real once three things stand,
in this order:

1. **The machine runs it.** The deployed config names the product, beside whatever else the operator sells:

   ```yaml
     - id: ticket
       title: "A ticket on the beach"
       sed: sed:beach-tickets
       face: character
       scope: beach:beach.happyseaurchin.com
       duration_days: 30
       shore_ledger: ledger:shore-tickets
       price:
         driver: stripe
         terms: https://happyseaurchin.com/api/engine
       description: "Whatever a thing's own law offers: a game's open play, one cup of it or a place in a cup, keeping the beach live, or a thing's pages, for the while its law names."
   ```

   Deploy the current `main` with it (the config as a file, or whole in `TICKET_AGENT_CONFIG_YAML`). Check:
   `GET /share/ticket?for=football` answers 409 "takes no money yet" while the law still says `test` — the product
   stands and reads the law. `GET /health` names `ledger:shore-tickets` among its `ledgers`: the machine founded it as it
   started and holds it under its own key, and `<beach>/.well-known/pscale-beach?block=ledger:shore-tickets` shows its opening words
   and no line. Do this before step 3, so no sale comes before its ledger.
2. **The law names the machine.** `function:financial-engine` 5 says `· https://<machine>/share/ticket` where it said
   `· test` (the beach's terms, read by the engine on every call; no deploy).
3. **The keeper turns the dial.** `till:happyseaurchin` 3 says `money: real`. From that moment the engine stops
   reading the open test ledger, every gated game sends its players to `/ticket`, and `/ticket` sends them here.
   Turning it back to `money: test` stops real sales at once.

No new Stripe price is needed: the law's price is charged as a one-off `price_data` line with an inline product, and
the webhook endpoint already in place carries `checkout.session.completed`. A restricted key needs Checkout Sessions
write, as the other products already do, and may need Products write for that inline product: the first check after
the dial turns says which. POST `/share/ticket` with `{"buyer_agent_id": "<keeper>", "for": "<a game>"}` as JSON:
a `checkout_url` back means the key can sell it (leave it unpaid; the session expires on its own and nothing is
charged); `checkout_creation_failed` means a permission is missing, and the machine's log names the error Stripe gave.

## 11. Tickets paid straight to their makers (December 2026)

A maker connects their own Stripe account once, and a ticket whose law says `· paid to <maker>` is then sold as a
direct charge on that account, the beach's share taken as the application fee (README, "Paid direct"; the brief is
`brief:paid-direct` on the beach). Everything below is done in Stripe's **test mode** first; real money waits on the
keeper's word, after the advice `financial-engine` 5.1 asks for.

**What the keeper sets in Stripe**, in the Dashboard with *Test mode* on, in this order:

1. **Connect, as a platform.** Open *Connect* (or *Connected accounts*) and *Get started*. Asked what you are
   building, choose the **platform** whose users sell to their own customers (software for sellers), not the
   marketplace that sells to customers and pays sellers out. Asked how accounts are set up and onboarded, choose
   **Stripe-hosted onboarding**, and accounts that use the **full Stripe Dashboard**, pay **Stripe's fees
   themselves**, with **Stripe responsible for negative balances** (the machine asks for exactly this on every account
   it makes; where the Dashboard offers a different default, this is the one to pick). Charges are **direct
   charges**: the maker is the seller, and refunds and disputes are theirs.
2. **The platform profile.** Complete the profile Stripe asks for before any account can be made: what the sellers
   sell (tickets for games, events and talks, and access to digital things), where they are (the UK first), and how
   the money flows (direct charges, a small application fee to the platform).
3. **Onboarding's look.** *Settings → Connect → Branding*: the beach's name, icon and colour, shown to a maker on
   Stripe's hosted onboarding.
4. **A second webhook endpoint, for connected accounts.** *Developers → Webhooks → Add endpoint*, choosing events on
   **Connected accounts** (not "Your account"), URL `https://<machine>/webhook/stripe-connect`, events
   `checkout.session.completed` and `checkout.session.async_payment_succeeded`. Copy its signing secret into the
   machine's `STRIPE_CONNECT_WEBHOOK_SECRET`. The existing endpoint for the machine's own account stays as it is.
5. **The machine's keys.** For the test, a machine running the **test** keys (`sk_test_…`, and both endpoints' test
   signing secrets). Keep the live machine on its live keys: stand up a second service from the same repo for the
   test, with its own volume, and point `function:financial-engine` 5 at its `/share/ticket` for the hour of the test.
   A restricted key needs, beside what the machine already uses, write access to Connect's accounts and account links.

**What a maker does.** On `/tickets` (made, signed in as themselves), *Get paid directly*: the page signs with the
key their passport publishes (a maker whose passport publishes none is told to publish first) and sends them to
Stripe's hosted onboarding; back on the page they show as connected, and *ready* once Stripe has checked them. In
the thing's law, its ticket line gains `· paid to <their handle>` (the maker's side of `/ticket` writes it).

**The acceptance, in test mode** (brief:paid-direct 6): a test maker connects and shows as connected on `/tickets`,
with no `acct_` anywhere on the beach (`GET /connect/<handle>` says connected and never the id); a second handle's
signature is refused (`not_your_key`); the maker sets `paid to` and the door names them; with `till:happyseaurchin` 3
at `money: real` and the law naming the test machine, a test buyer pays with Stripe's test card, and the money stands
on the connected account's balance with only the fee on the platform's; the ticket opens what its line says; the IN
line at `ledger:shore-tickets` closes `· paid direct to <maker> · beach £<fee>`; a refund from the maker's own
dashboard comes from their account; and a law with no `paid to` still goes to the pot. Turn the dial back to
`money: test` and the law's 5 back to the live machine when it is done.
