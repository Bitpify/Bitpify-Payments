# Changelog

All notable changes to Bitpify Payments are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[Semantic Versioning](https://semver.org/) from 1.0.0.

Pull request numbers refer to the earlier private development repository, so they do not link to anything here.

## [Unreleased]

### Changed
- **The project is now called Bitpify Payments** (it was Opentill) and lives at `Bitpify/Bitpify-Payments`. The logo mark is unchanged, and the dashboard now shows it.
- **Breaking for receivers that check the timestamped signature:** the webhook headers have neutral names. `Opentill-Sig` is `Webhook-Sig`, `Opentill-Delivery-Sig` is `Webhook-Delivery-Sig`, `Opentill-Sequence` is `Webhook-Sequence`, and the user agent is `Payments-Webhooks`. Formats and secrets are the same. `BTCPay-Sig` is unchanged, so BTCPay plugins and Bitpify shops need no change.
- The example configuration names the Worker, database and queues `payments`. **An existing deployment must keep its own `name`, database and queue names**: a new Worker name starts an empty Worker without the open invoices.
- API keys (`otk_`), sign-in sessions, passkeys and wallet fingerprints are unchanged. The theme and store choice remembered in the dashboard are asked for once more.

### Added
- `CHAIN_SPARE_URLS`: spare chain sources, asked only when a main one cannot answer (rate limited, blocked, down or too slow). Two different operators must still agree (ADR 0002). **Set it before you take real payments.** No migration.
- Kraken as a third price source, on by default (`KRAKEN_URL`). Any two sources that agree within 2% set the rate, so one that is down or far off no longer stops fiat invoices.
- An owner can add another store from the dashboard (Settings, Add a store), up to 10 per account, after confirming with a passkey or recovery code. `STORE_CREATION_ENABLED = "false"` turns it off (ADR 0018). No migration.
- `RATES_URL`: a price source separate from the chain source, for a `MEMPOOL_URL` without a price feed.

### Fixed
- `/health/sources` also turns red when invoices are held open after they expired, or when a currency in use has no fresh price. Both happened while it stayed green.
- A price source that fails is asked once more, and the log says which one failed and why.
- Issuing an address asks a chain source that failed once more before giving up, so one slow answer no longer stops a payment.
- On small screens the store switcher is shown when the user has several stores.
- Point of sale: an expired sale that did receive money (partial, late or undone by a reorg) no longer reads "nothing was paid", and a partial payment on an open sale is shown.
- An invoice whose payment had a confirmation, lost it in a reorg and never came back goes to merchant review 2 hours after expiry. It used to stay `Processing` for ever and could not be marked by hand.
- The daily limit of 200 payment emails per store is counted apart for paid, attention and expired mails, so a busy day no longer silences "needs your attention".
- Shop and payment request amounts typed with a leading zero (`04.50`) can be paid.

### Security
- Request bodies over 64 KB are refused with `413 payload-too-large` before they are parsed.
- A viewer sees only the site of a webhook URL, not its path, which can hold a token (W-13). API keys are unchanged.

## [1.0.0] - not yet tagged

The first real mainnet payment settled, with no manual step, in December 2026. Tagged once the chain and price
sources cope with rate limits (see the roadmap in the README).

## [1.0.0-rc.1] - 2026-12-16

The first public release: a watch-only, non-custodial bitcoin payment processor on
Cloudflare Workers, for **capped use** (see [Known limitations](#known-limitations)).

### Core
- Watch-only wallets from an output descriptor or xpub/ypub/zpub; private key material is refused (ADR 0001, 0003).
- One fresh address per invoice, never reused, assigned lazily at checkout, checked for prior history, kept within a wallet gap limit (ADR 0005, 0008; #1, #16).
- Invoice state machine, payment ledger (split payments are summed), underpaid, late, reorged and held states.
- Two independent chain sources must agree on the block and depth; single-source is a per-store opt-in (ADR 0002; #2, #28).
- Header chain verified locally with proof-of-work from a hard-coded mainnet checkpoint; settled invoices are watched for reorgs (ADR 0010; #8).

### API and integrations
- Greenfield-compatible subset: create, get, list, activate and mark invoices, payment methods, BTCPay permission names. Routes that need a hot wallet answer `501` by design.
- Connection check routes (`api-keys/current`, store read), invoice list filter by `metadata.orderId`, and `checkout.redirectURL` for allowed sites (#43, #44, #46).
- Signed webhooks (`BTCPay-Sig` and a second, timestamped signature) through a per-invoice outbox with retries, delivery log and redelivery (ADR 0009; #10).
- Invoice approval: an owner can hold new invoices for a decision, with `InvoiceApproved` (ADR 0013).

### Merchant dashboard and checkout
- Hosted shopper checkout at `/i/:invoiceId` with QR, BIP21 link, live status, a screen for every invoice state, printable receipt, overpayment notice, store branding and light, dark or auto theme (#18, #67 to #75).
- Dashboard: invoice creation and details, order-ID search, CSV export, wallet connection and protected wallet change, API keys, webhooks, activity log, point of sale keypad, public shop page and reusable payment links (ADR 0015 to 0017; #65 to #66, #80 to #83).
- Payment emails: owner alerts and opt-in shopper receipts (#78).

### Security and operations
- Passkey sign-in with email-link fallback, roles, step-up checks, recovery codes, audit log, CSRF and Origin checks (ADR 0011; #22, #25, #51 to #53).
- Rate limits and Turnstile on browser-facing writes (ADR 0007; #3).
- Launch controls: kill switch, per-store caps and an operator ceiling, tiered confirmations, health routes, alerts (#17, #26, #29, #31, #33, #34).
- Scripts and runbooks: provisioning, deployment preflight, checkpoint verification, after-restore steps, `WALLET_ENC_KEY` rotation, signet rehearsal and production deploy guides (#13, #31, #56, #57, #60 to #62).
- AGPL-3.0-only with a source link in the dashboard and checkout, licence texts in the build (#58).
- CI: typecheck, tests, D1 migration check, build, dependency audit and a gitleaks scan; Dependabot; pinned actions (#21, #59, #84).
- Dependency and CodeQL action updates made after the repository became public.
- Seven AI-assisted audits and reviews, all published in `docs/`. None replaces an independent human audit.

### Known limitations
These come from the [final audit](docs/security-audit-final.md) and its status column. Check that file for the current state of each.
- **No independent human audit.** All reviews were AI-assisted.
- **Partly fixed:** M-03 (a transaction with 25 or more outputs to one address cannot be read, there is no paging), M-05 (a wallet key reused on another deployment or in BTCPay cannot be detected), O-07 (an exception before a webhook is recorded leaves no row to redeliver), O-15 (no test against a real D1).
- **Open Info items** M-10, W-10, W-11, W-13 and W-14 were not tracked.
- No refunds, payouts or Lightning; the shop page has no cart or stock.
- Defaults: a new store accepts invoices up to 0.01 BTC and the operator ceiling is 1 BTC. Keep both low.
- Not yet tested at scale or on real Cloudflare under load, and the chain sources are public third-party services.
- The 48-hour signet quiet period (stage 1 of the go-live plan) was skipped by the operator's decision.
