import { addDays, Day, dayFromMs, eachDay, maxDay, minDay, todayUtc } from "./days";
import { getRefreshState, startRefresh } from "./collect";
import { DailySeries, makeSeries, sumSeries, Window, windowsEnding, windowStat, WindowStat, WindowKey } from "./metrics";
import { HlStore, liveHyperliquid24h } from "./sources/hyperliquid";
import { hlRevenueSeries, type HlRevenueStore, type YieldPayment } from "./sources/hyperliquid-revenue";
import { LighterStore, liveLighter24h } from "./sources/lighter";
import { fetchValuations, TokenValuation } from "./sources/valuation";
import { collectSupply, type SupplyStore } from "./sources/supply";
import { readStore } from "./store";
import type { EtfStore } from "./sources/etf";
import { flowTable, flowWindows, latestCompleteDay, latestSnapshots, type EtfFlowTable, type FlowWindow } from "./etf-flows";
import type { FundSnapshot } from "./sources/etf/types";

const STALE_MS = 60 * 60 * 1000;

export interface MetricBlock {
  /** Daily values for charting, oldest first, ending on the last complete day. */
  points: { day: Day; value: number }[];
  windows: Record<WindowKey, WindowStat>;
  /** Named sub-series (perps / hip3 / spot ...) so the breakdown is visible in the table view. */
  segments: { name: string; days: Record<Day, number> }[];
  /** The same sub-series summed per window (only when there is more than one). */
  parts: { name: string; windows: Record<WindowKey, WindowStat> }[];
}

export interface ExchangeData {
  id: "hyperliquid" | "lighter";
  name: string;
  volume: MetricBlock;
  revenue: MetricBlock;
  live24h: { volume: number | null; parts: { name: string; value: number }[] };
  updatedAt: string | null;
}

export interface RatioStat {
  /** Lighter as a percentage of Hyperliquid over the window. */
  pct: number | null;
  prevPct: number | null;
  /** Change versus the preceding window, in percentage points. */
  deltaPp: number | null;
  partial: boolean;
}

export interface RatioData {
  volume: { points: { day: Day; value: number }[]; windows: Record<WindowKey, RatioStat> };
  revenue: { points: { day: Day; value: number }[]; windows: Record<WindowKey, RatioStat> };
}

export interface ValuationData {
  hype: TokenValuation;
  lit: TokenValuation;
  /** LIT fully diluted valuation as a percentage of HYPE's. */
  fdvPct: number;
  /** LIT circulating market cap as a percentage of HYPE's. */
  marketCapPct: number;
}

/** "inprocess": the web server refreshes data itself (local). "external": a scheduled job does (production). */
export function refreshMode(): "inprocess" | "external" {
  return process.env.FINDASH_REFRESH === "external" ? "external" : "inprocess";
}

export interface EtfData {
  tickers: string[];
  table: EtfFlowTable;
  windows: FlowWindow[];
  funds: Record<string, { name: string; issuer: string; method: "shares" | "eth"; latest: FundSnapshot | null; lastError?: string }>;
  /** Daily total net flow, oldest first, for the chart. */
  chart: { day: Day; value: number; detail?: string }[];
  /** Newest day with a reasonably complete set of funds (see latestCompleteDay). */
  latestDay: Day | null;
  updatedAt: string | null;
}

export const ETF_TICKERS = ["ETHA", "ETHB", "FETH", "ETHW", "TETH", "ETHV", "QETH", "EZET", "ETHE", "ETH", "MSSE"];

export function buildEtfData(store: EtfStore | null): EtfData {
  const empty: EtfStore = { updatedAt: "", funds: {} };
  const s = store ?? empty;
  const table = flowTable(s, ETF_TICKERS, 400);
  const latest = latestSnapshots(s, ETF_TICKERS);
  const funds = Object.fromEntries(
    ETF_TICKERS.map((t) => [t, { name: s.funds[t]?.name ?? t, issuer: s.funds[t]?.issuer ?? "", method: s.funds[t]?.method ?? "shares", latest: latest[t], lastError: s.funds[t]?.lastError }]),
  );
  const chart = [...table.rows].reverse().slice(-120).map((r) => ({ day: r.date, value: r.total, detail: r.reporting < ETF_TICKERS.length ? `${r.reporting} of ${ETF_TICKERS.length} funds reported` : undefined }));
  return { tickers: ETF_TICKERS, table: { tickers: table.tickers, rows: table.rows.slice(0, 20) }, windows: flowWindows(table), funds, chart, latestDay: latestCompleteDay(table), updatedAt: store?.updatedAt ?? null };
}

/**
 * What LIT would be worth if the market valued Lighter at the same revenue multiple as Hyperliquid:
 * HYPE valuation × (Lighter revenue / Hyperliquid revenue over the monthly window), divided by LIT supply.
 */
export interface FairValueData {
  /** Lighter's 30-day revenue as a percentage of Hyperliquid's. */
  revenuePct: number;
  from: Day;
  through: Day;
  lighterRevenue: number;
  hyperliquidRevenue: number;
  /** Fully diluted basis: HYPE FDV × ratio / LIT total supply. */
  fdv: { impliedValuation: number; price: number; upsidePct: number };
  /** Circulating basis: HYPE market cap × ratio / LIT circulating supply. */
  marketCap: { impliedValuation: number; price: number; upsidePct: number };
}

/** One row of the valuation-metrics table; null = not computable (window not fully covered, or no data). */
export interface ValuationMetricRow {
  group: "Valuation" | "Revenue" | "Multiples" | "Yields" | "Efficiency";
  label: string;
  /** How the figure is computed, shown under the label. */
  basis: string;
  kind: "price" | "usd" | "multiple" | "pct" | "signedPct" | "bps";
  hyperliquid: number | null;
  lighter: number | null;
}

export interface ValuationMetricsData {
  asOf: Day;
  rows: ValuationMetricRow[];
}

const ANNUALIZE_30D = 365 / 30;

/**
 * Standard token valuation metrics on the same inputs as the rest of the page: live prices on stored
 * supply, revenue and volume window totals (totals, including the parts). "Earnings" here is protocol
 * revenue, i.e. what reaches the token through buybacks (Hyperliquid) or is kept by the protocol
 * (Lighter); token incentives are not deducted. Trailing windows must be fully covered by data.
 */
function buildValuationMetrics(
  valuation: ValuationData | null,
  hl: ExchangeData,
  li: ExchangeData,
  lighterBuybacks: Record<Day, { lit: number; usd: number }> | null,
  windows: Window[],
  asOf: Day,
): ValuationMetricsData | null {
  if (!valuation) return null;
  const full = (s: WindowStat) => (s.value !== null && !s.partial ? s.value : null);
  const monthly = windows.find((w) => w.key === "monthly")!;
  // Lighter buybacks only when the store covers the whole window (it begins 30 Dec 2025).
  const bbDays = lighterBuybacks ? Object.keys(lighterBuybacks).sort() : [];
  const bbCovers = bbDays.length > 0 && bbDays[0] <= monthly.start && bbDays[bbDays.length - 1] >= monthly.end;
  const liBuyback30 = bbCovers ? eachDay(monthly.start, monthly.end).reduce((t, d) => t + (lighterBuybacks![d]?.usd ?? 0), 0) : null;
  const per = (ex: ExchangeData, tok: TokenValuation, buyback30: number | null) => {
    const rev30 = full(ex.revenue.windows.monthly), rev365 = full(ex.revenue.windows.yearly);
    const vol30 = full(ex.volume.windows.monthly), vol365 = full(ex.volume.windows.yearly);
    const ann30 = rev30 !== null ? rev30 * ANNUALIZE_30D : null;
    const div = (a: number | null, b: number | null) => (a !== null && b !== null && b > 0 ? a / b : null);
    return {
      price: tok.price,
      mcap: tok.marketCap,
      fdv: tok.fdv,
      rev30, ann30, rev365,
      growth30: ex.revenue.windows.monthly.deltaPct,
      peFdv30: div(tok.fdv, ann30), peFdv365: div(tok.fdv, rev365),
      peMcap30: div(tok.marketCap, ann30), peMcap365: div(tok.marketCap, rev365),
      eyMcap30: ann30 !== null ? (ann30 / tok.marketCap) * 100 : null,
      eyFdv30: ann30 !== null ? (ann30 / tok.fdv) * 100 : null,
      buyback30,
      byMcap30: buyback30 !== null ? ((buyback30 * ANNUALIZE_30D) / tok.marketCap) * 100 : null,
      take30: rev30 !== null && vol30 ? (rev30 / vol30) * 1e4 : null,
      take365: rev365 !== null && vol365 ? (rev365 / vol365) * 1e4 : null,
    };
  };
  // Hyperliquid revenue is, by construction, what the Assistance Fund spent on HYPE.
  const h = per(hl, valuation.hype, full(hl.revenue.windows.monthly));
  const l = per(li, valuation.lit, liBuyback30);
  const row = (group: ValuationMetricRow["group"], label: string, basis: string, kind: ValuationMetricRow["kind"], key: keyof typeof h): ValuationMetricRow => ({ group, label, basis, kind, hyperliquid: h[key], lighter: l[key] });
  return {
    asOf,
    rows: [
      row("Valuation", "Price", "exchange spot price", "price", "price"),
      row("Valuation", "Market cap", "price × circulating supply (LIT circulating is an estimate)", "usd", "mcap"),
      row("Valuation", "Fully diluted valuation", "price × total supply net of burns", "usd", "fdv"),
      row("Revenue", "Revenue, trailing 30 days", "window total, including parts", "usd", "rev30"),
      row("Revenue", "Revenue, 30-day annualized", "trailing 30 days × 365/30", "usd", "ann30"),
      row("Revenue", "Revenue, trailing 12 months", "trailing 365 days", "usd", "rev365"),
      row("Revenue", "Revenue growth", "trailing 30 days vs the 30 days before", "signedPct", "growth30"),
      row("Multiples", "P/E on FDV, 30-day annualized", "FDV ÷ 30-day annualized revenue", "multiple", "peFdv30"),
      row("Multiples", "P/E on FDV, trailing 12 months", "FDV ÷ trailing 12-month revenue", "multiple", "peFdv365"),
      row("Multiples", "P/E on market cap, 30-day annualized", "market cap ÷ 30-day annualized revenue", "multiple", "peMcap30"),
      row("Multiples", "P/E on market cap, trailing 12 months", "market cap ÷ trailing 12-month revenue", "multiple", "peMcap365"),
      row("Yields", "Earnings yield on market cap", "30-day annualized revenue ÷ market cap", "pct", "eyMcap30"),
      row("Yields", "Earnings yield on FDV", "30-day annualized revenue ÷ FDV", "pct", "eyFdv30"),
      row("Yields", "Buybacks, trailing 30 days", "Hyperliquid: Assistance Fund HYPE purchases; Lighter: treasury LIT purchases at the day's price", "usd", "buyback30"),
      row("Yields", "Buyback yield on market cap", "30-day annualized buybacks ÷ market cap", "pct", "byMcap30"),
      row("Efficiency", "Take rate, trailing 30 days", "revenue ÷ volume", "bps", "take30"),
      row("Efficiency", "Take rate, trailing 12 months", "revenue ÷ volume", "bps", "take365"),
    ],
  };
}

export interface DashboardData {
  generatedAt: string;
  /** Newest UTC day every source holds in full; every window ends here. */
  asOf: Day;
  /** Newest closed UTC day. `asOf` trails it until a collection has run after that day closed. */
  latestClosedDay: Day;
  /** Last day each source holds in full (null = no data yet). */
  coverage: SourceCoverage;
  windows: Window[];
  exchanges: ExchangeData[];
  /** Lighter relative to Hyperliquid. */
  ratio: RatioData;
  /** Token valuations (live prices on stored supply); null when a lookup failed. */
  valuation: ValuationData | null;
  /** LIT fair value at Hyperliquid's revenue multiple; null without prices or revenue data. */
  fairValue: FairValueData | null;
  etf: EtfData;
  valuationMetrics: ValuationMetricsData | null;
  refresh: ReturnType<typeof getRefreshState>;
  refreshMode: "inprocess" | "external";
  /** Last day of Hyperliquid revenue taken from the one-time history seed (null = none). */
  hlRevenueSeededThrough: Day | null;
  /** Stablecoin reserve-yield payments the Assistance Fund has received (AQAv2), oldest first. */
  hlYieldPayments: YieldPayment[];
  hasData: boolean;
}

function block(segments: { name: string; days: Record<Day, number> }[], windows: Window[], asOf: Day, chartFrom: Day): MetricBlock {
  const total = segments.length ? sumSeries(segments[0].days, ...segments.slice(1).map((s) => s.days)) : {};
  const series: DailySeries = makeSeries(total);
  const stats = Object.fromEntries(windows.map((w) => [w.key, windowStat(series, w)])) as Record<WindowKey, WindowStat>;
  const from = series.firstDay && series.firstDay > chartFrom ? series.firstDay : chartFrom;
  const through = series.lastDay && series.lastDay < asOf ? series.lastDay : asOf;
  const points = series.firstDay ? eachDay(from, through).map((day) => ({ day, value: total[day] ?? 0 })) : [];
  const parts =
    segments.length > 1
      ? segments.map((seg) => {
          const ser = makeSeries(seg.days);
          return { name: seg.name, windows: Object.fromEntries(windows.map((w) => [w.key, windowStat(ser, w)])) as Record<WindowKey, WindowStat> };
        })
      : [];
  return { points, windows: stats, segments, parts };
}

export interface SourceCoverage {
  hyperliquidVolume: Day | null;
  hyperliquidRevenue: Day | null;
  lighter: Day | null;
}

/** A source this far behind the calendar no longer holds the page back; its windows then show as partial. */
const MAX_LAG_DAYS = 3;
/** Upper bound on a collection run, for stores written before they recorded `completeThrough`. */
const LEGACY_RUN_MS = 15 * 60_000;

function lastKey(rec: Record<Day, unknown> | undefined): Day | null {
  let last: Day | null = null;
  for (const d of Object.keys(rec ?? {})) if (!last || d > last) last = d;
  return last;
}

/**
 * Last UTC day a store holds in full. The Hyperliquid collectors also read the day in progress, so a
 * day only counts once a collection has started after it closed at 00:00 UTC; Lighter's API publishes
 * closed days only (`closedDaysOnly`). New stores record this themselves as `completeThrough`.
 */
function heldThrough(store: { updatedAt: string; completeThrough?: Day; days: Record<Day, unknown> } | null, closedDaysOnly = false): Day | null {
  const last = lastKey(store?.days);
  if (!store || !last) return null;
  if (store.completeThrough) return minDay(store.completeThrough, last);
  if (closedDaysOnly) return last;
  return minDay(last, addDays(dayFromMs(Date.parse(store.updatedAt) - LEGACY_RUN_MS), -1));
}

/** Drop days a source does not hold in full yet, so an in-progress day is never shown or summed. */
function upTo(days: Record<Day, number>, through: Day | null): Record<Day, number> {
  if (!through) return days;
  const out: Record<Day, number> = {};
  for (const [day, v] of Object.entries(days)) if (day <= through) out[day] = v;
  return out;
}

function pick<T>(days: Record<Day, T> | undefined, key: keyof T): Record<Day, number> {
  const out: Record<Day, number> = {};
  for (const [day, row] of Object.entries(days ?? {})) out[day] = Number(row[key] ?? 0);
  return out;
}

function ratioStat(num: WindowStat, den: WindowStat): RatioStat {
  const pct = num.value !== null && den.value !== null && den.value > 0 ? (num.value / den.value) * 100 : null;
  const prevPct = num.prev !== null && den.prev !== null && den.prev > 0 ? (num.prev / den.prev) * 100 : null;
  return { pct, prevPct, deltaPp: pct !== null && prevPct !== null ? pct - prevPct : null, partial: num.partial || den.partial };
}

function ratioBlock(num: MetricBlock, den: MetricBlock, windows: Window[]) {
  const denByDay = new Map(den.points.map((p) => [p.day, p.value]));
  const points = num.points
    .filter((p) => (denByDay.get(p.day) ?? 0) > 0)
    .map((p) => ({ day: p.day, value: (p.value / denByDay.get(p.day)!) * 100 }));
  const stats = Object.fromEntries(windows.map((w) => [w.key, ratioStat(num.windows[w.key], den.windows[w.key])])) as Record<WindowKey, RatioStat>;
  return { points, windows: stats };
}

// Last successful live lookups, so a slow or throttled upstream (typically while a refresh is
// consuming the Hyperliquid rate budget) degrades to a slightly stale figure instead of a blank.
const lastGood = (globalThis as unknown as { __findashLive?: Map<string, unknown> }).__findashLive ??= new Map<string, unknown>();
(globalThis as unknown as { __findashLive?: Map<string, unknown> }).__findashLive = lastGood;

function buildFairValue(valuation: ValuationData | null, lighter: WindowStat, hl: WindowStat): FairValueData | null {
  if (!valuation || lighter.value === null || hl.value === null || hl.value <= 0) return null;
  // Only compare like with like: both series must cover the full window.
  if (lighter.partial || hl.partial || !lighter.from || !lighter.through) return null;
  const r = lighter.value / hl.value;
  const { hype, lit } = valuation;
  const basis = (hypeValue: number, litSupply: number) => {
    const impliedValuation = hypeValue * r;
    const price = impliedValuation / litSupply;
    return { impliedValuation, price, upsidePct: (price / lit.price - 1) * 100 };
  };
  if (!lit.totalSupply || !lit.circulatingSupply || !lit.price) return null;
  return {
    revenuePct: r * 100,
    from: lighter.from,
    through: lighter.through,
    lighterRevenue: lighter.value,
    hyperliquidRevenue: hl.value,
    fdv: basis(hype.fdv, lit.totalSupply),
    marketCap: basis(hype.marketCap, lit.circulatingSupply),
  };
}

async function safe<T>(key: string, p: Promise<T>, timeoutMs = 8000): Promise<T | null> {
  try {
    const value = await Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), timeoutMs))]);
    lastGood.set(key, value);
    return value;
  } catch {
    return (lastGood.get(key) as T | undefined) ?? null;
  }
}

export async function getDashboardData(): Promise<DashboardData> {
  const [hl, lighter, hlRev, etfStore, supplyStore] = await Promise.all([
    readStore<HlStore>("hyperliquid"),
    readStore<LighterStore>("lighter"),
    readStore<HlRevenueStore>("hl-revenue"),
    readStore<EtfStore>("etf-eth"),
    readStore<SupplyStore>("supply"),
  ]);
  // Hyperliquid's daily volume tells fee-funded buybacks (which scale with it) from reserve-yield spending.
  const hlVolume: Record<Day, number> = {};
  for (const [day, v] of Object.entries(hl?.days ?? {})) hlVolume[day] = (v.perps ?? 0) + (v.hip3 ?? 0) + (v.spot ?? 0);
  const hlRevenue = hlRevenueSeries(hlRev, hlVolume);

  const newest = Math.max(...[hl, lighter, hlRev].map((s) => (s ? Date.parse(s.updatedAt) : 0)));
  if (refreshMode() === "inprocess" && process.env.FINDASH_AUTO_REFRESH !== "0" && Date.now() - newest > STALE_MS && !getRefreshState().running) {
    void startRefresh();
  }

  const today = todayUtc();
  const latestClosedDay = addDays(today, -1);
  const lighterHeld = heldThrough(lighter, true);
  const lighterRevenueLast = lastKey(lighter?.revenue);
  const coverage: SourceCoverage = {
    hyperliquidVolume: heldThrough(hl),
    hyperliquidRevenue: heldThrough(hlRev),
    lighter: lighterHeld && lighterRevenueLast ? minDay(lighterHeld, lighterRevenueLast) : lighterHeld,
  };
  // Windows end on the newest day every source holds in full, so all figures cover the same days.
  const held = Object.values(coverage);
  const common = held.every((d): d is Day => d !== null) ? [...held].sort()[0] : null;
  const asOf = common ? maxDay(minDay(common, latestClosedDay), addDays(latestClosedDay, -MAX_LAG_DAYS)) : latestClosedDay;
  const windows = windowsEnding(asOf);
  const chartFrom = "2000-01-01"; // charts get the full daily history; range and window are chosen client-side

  // Supply comes from the collector's store; before the first collection, read it live.
  const supply = supplyStore ?? (await safe("supply", collectSupply(), 15_000));
  const [liveHl, liveLighter, tokens] = await Promise.all([
    safe("hl24h", liveHyperliquid24h(), 12_000),
    safe("lighter24h", liveLighter24h()),
    supply ? safe("valuations", fetchValuations(supply)) : Promise.resolve(null),
  ]);
  const hype = tokens?.hyperliquid;
  const lit = tokens?.lighter;
  const valuation: ValuationData | null =
    hype && lit && hype.fdv > 0 && hype.marketCap > 0
      ? { hype, lit, fdvPct: (lit.fdv / hype.fdv) * 100, marketCapPct: (lit.marketCap / hype.marketCap) * 100 }
      : null;

  const exchanges: ExchangeData[] = [
    {
      id: "hyperliquid",
      name: "Hyperliquid",
      volume: block(
        [
          { name: "Perps", days: upTo(pick(hl?.days, "perps"), coverage.hyperliquidVolume) },
          { name: "HIP-3 perps", days: upTo(pick(hl?.days, "hip3"), coverage.hyperliquidVolume) },
          { name: "Spot", days: upTo(pick(hl?.days, "spot"), coverage.hyperliquidVolume) },
        ],
        windows, asOf, chartFrom,
      ),
      revenue: block(
        [
          { name: "Trading fees", days: upTo(hlRevenue.parts.fees, coverage.hyperliquidRevenue) },
          { name: "Stablecoin reserve yield", days: upTo(hlRevenue.parts.yield, coverage.hyperliquidRevenue) },
        ],
        windows, asOf, chartFrom,
      ),
      live24h: liveHl
        ? { volume: liveHl.perps + liveHl.hip3 + liveHl.spot, parts: [{ name: "Perps", value: liveHl.perps }, { name: "HIP-3", value: liveHl.hip3 }, { name: "Spot", value: liveHl.spot }] }
        : { volume: null, parts: [] },
      updatedAt: hl?.updatedAt ?? null,
    },
    {
      id: "lighter",
      name: "Lighter",
      volume: block(
        [
          { name: "Perps", days: upTo(pick(lighter?.days, "perps"), coverage.lighter) },
          { name: "Spot", days: upTo(pick(lighter?.days, "spot"), coverage.lighter) },
          { name: "Robinhood", days: upTo(pick(lighter?.days, "robinhood"), coverage.lighter) },
        ],
        windows, asOf, chartFrom,
      ),
      revenue: block(
        lighter?.revenueByDeployment
          ? [
              { name: "Lighter exchange", days: upTo(lighter.revenueByDeployment.main, coverage.lighter) },
              { name: "Robinhood deployment", days: upTo(lighter.revenueByDeployment.robinhood, coverage.lighter) },
            ]
          : [{ name: "Revenue", days: upTo(lighter?.revenue ?? {}, coverage.lighter) }],
        windows, asOf, chartFrom,
      ),
      live24h: liveLighter
        ? { volume: liveLighter.main + liveLighter.robinhood, parts: [{ name: "Lighter", value: liveLighter.main }, { name: "Robinhood", value: liveLighter.robinhood }] }
        : { volume: null, parts: [] },
      updatedAt: lighter?.updatedAt ?? null,
    },
  ];

  const [hlData, lighterData] = exchanges;
  const ratio: RatioData = {
    volume: ratioBlock(lighterData.volume, hlData.volume, windows),
    revenue: ratioBlock(lighterData.revenue, hlData.revenue, windows),
  };

  const fairValue = buildFairValue(valuation, lighterData.revenue.windows.monthly, hlData.revenue.windows.monthly);
  const valuationMetrics = buildValuationMetrics(valuation, hlData, lighterData, lighter?.buybacks ?? null, windows, asOf);

  return {
    generatedAt: new Date().toISOString(),
    asOf,
    latestClosedDay,
    coverage,
    windows,
    exchanges,
    ratio,
    valuation,
    fairValue,
    etf: buildEtfData(etfStore),
    valuationMetrics,
    refresh: getRefreshState(),
    refreshMode: refreshMode(),
    hlRevenueSeededThrough: hlRevenue.seededThrough,
    hlYieldPayments: hlRevenue.yieldPayments,
    hasData: !!(hl && lighter && hlRev),
  };
}
