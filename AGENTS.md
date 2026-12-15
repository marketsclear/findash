<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# findash

Personal financial dashboard for a single user. See README.md for the data sources and layout.

## Commands

```
pnpm dev            # Turbopack dev server
pnpm typecheck      # tsc --noEmit - run before finishing changes that touch types
pnpm lint
pnpm collect        # refresh the data cache (data/*.json); first run is a long backfill
```

## Rules of the road

- Upstream APIs are rate limited and fragile. Hyperliquid: ~1200 weight/min, candleSnapshot costs ~20 + 1 per 60 candles; Lighter's CDN serves an HTML bot challenge (403/405) to concurrent clients. Keep the `RateLimiter` budgets in `lib/sources/*` and never raise concurrency without re-testing a full backfill.
- Collectors are incremental and idempotent: they re-fetch the last three UTC days and overwrite those days only. A backfill only happens when the store is empty. Do not delete `data/` casually - a rebuild takes 30+ minutes.
- All dates are UTC calendar days (`lib/days.ts`). Windows end on the last complete UTC day; a partial day is never counted except in the "Live 24h" figure. "Complete" means a collection has started after the day closed: the Hyperliquid stores also hold the in-progress day, and Lighter's API publishes a day only after 00:00 UTC. Every DEX store records `completeThrough`; `getDashboardData` ends the windows (`asOf`) on the earliest of the three (at most 3 days behind), cuts each series at its own `completeThrough` (`upTo`), and the page names the missing day. Never read a stored day past `completeThrough`.
- Volume totals are the sum of named segments (perps / HIP-3 / spot / Robinhood) so breakdowns stay available. Keep segments when adding a source.
- Use the exchanges' own data (Hyperliquid info API, Lighter exchangeMetrics). DefiLlama was removed on 30 Sep 2026 after its Hyperliquid indexer was found dropping days; don't reintroduce aggregators for numbers the exchanges publish. LIT supply is read from the Ethereum contract net of the burn address (`lib/sources/supply.ts`); its circulating figure is an estimate from Lighter's published statements, so update the constants there if Lighter changes the staking APR or publishes a figure. HYPE supply is Hyperliquid's token record. Do not reintroduce CoinGecko for supply: its figures were a month stale for both tokens on 10 Oct 2026.
- Revenue totals are the headline everywhere (windows, Lighter share, fair value); `MetricBlock.parts` carries the per-window breakdown and must always sum to the total. Hyperliquid parts come from `splitBuybacks` (reserve-yield payments via the 0x5000...0000 protocol address, attributed to each day's buybacks above the fund's usual pace for that day's volume; the ledger query that finds them must stay paged, one response is capped at 2,000 entries and a payment was missed that way in Dec 2026); Lighter parts are the two deployments.
- Hyperliquid revenue = Assistance Fund buybacks from `userFillsByTime`; the API only keeps recent fills (~2 weeks), so the DEX workflow must keep running. `hl-revenue.seed` holds the pre-collection history (official stats site series) and never overrides collected days.
- Charts are hand-rolled SVG following the dataviz conventions: 2px lines, 10% area wash, legend for ≥2 series, crosshair tooltip listing every series, a data table under each chart. Series colors are the `--series-N` tokens in `app/globals.css`; text never wears a series color.
- Storage is `lib/store.ts`: Postgres (`findash_store` key/jsonb table) when `DATABASE_URL` is set, JSON files under `data/` otherwise. Production refreshes come from `.github/workflows/collect.yml`; the web server only refreshes in-process locally (`FINDASH_REFRESH` unset). GitHub's schedule trigger is unreliable (up to 90 minutes late, most runs dropped: one or two a day in Dec 2026), so `.github/workflows/nightly-timer.yml` starts the collector 20 seconds after every 00:00 UTC. One run of it is one armed timer built from the wait timers of the `wait-720/360/180/90/45/20/10` GitHub environments; the collector's `arm-nightly-timer` job arms the next one, using only the built-in token. Do not delete those environments or that job, and keep `--await-close` on the collector so the post-midnight run waits for Lighter to publish the closed day. Vercel Cron (`vercel.json`) calling `app/api/cron/collect` is an optional second trigger that only works once `CRON_SECRET` and `GITHUB_DISPATCH_TOKEN` exist on Vercel (not set as of 15 Dec 2026); that route is exempt from the password gate in `proxy.ts`.
- ETF adapters live in `lib/sources/etf/`, one file per issuer, sharing the `FundAdapter` interface. Each returns issuer snapshots (date, shares, nav, eth, aum); flows are derived in `lib/etf-flows.ts`. Verified against Farside (7 Oct 2026): iShares, Grayscale, VanEck, Invesco, Franklin `sharesLag: 1`; 21Shares, Morgan Stanley `sharesLag: 0`; Bitwise dates its data the business day before the trade date (adapter shifts to the next NYSE trading day, `nextTradingDay` in lib/days.ts, holiday list through 2027 - extend it before 2028); Fidelity flows must be priced at NAV / ether-per-share, never from its stale share count. Check `scripts/etf-probe.ts <TICKER>` after touching an adapter. Fidelity and Invesco go through `scripts/impersonate_fetch.py` (needs `pip install curl_cffi`); never "simplify" them back to plain fetch, Akamai returns 403/406.
- Valuation metrics (`buildValuationMetrics` in lib/dashboard.ts) must use the same window totals and valuation inputs as the cards; a trailing window that is not fully covered yields null, never a partial figure.
- Default currency USD (upstream data is USD). No auth yet - the app is meant to run locally.
