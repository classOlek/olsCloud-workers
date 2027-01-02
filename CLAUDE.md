# CLAUDE.md

## What this is

A scheduled **Path of Exile ladder build collector**. It reads the legacy public
ladder endpoints into a growing per-league character roster, snapshots every
known character's full build data (gear + passives) via parallel worker jobs,
transforms the raw data to Parquet with DuckDB, and publishes it incrementally
to an S3-compatible object store (Cloudflare R2). Runs on free tiers
(GitHub Actions + R2).

## Layout

```
├── .github/workflows/   # build-roster (roster + trigger-snapshot), new-snapshot (idle-gated seed), snapshot (collect), economy-poe-ninja (hourly poe.ninja cache), poe2-* (the same for PoE2, plus the six-hourly poe2-trade-lists, poe2-price-engine and poe2-price-checks), crafting-data + poe2-crafting-data (the planner's catalogs and icons), poe2-mod-weights (estimated weights, by hand), claude-diagnostics
├── collector/           # TypeScript: coordinate / work / finalize + transform
├── shared/              # data contracts (SCHEMA_VERSION, R2 key layout, schema)
└── config/              # PoE1: collector.json + leagues.json (league → tree version); PoE2: poe2.json
```

Scheduling model: the REAL cadence is an external scheduler
(the GH `schedule` crons in `.github/workflows/` are a lossy backstop).
It dispatches build-roster at :00/:30 (never skipped) and collect every 10 min, skipping collect ticks while roster/new-snapshot runs are active
(GitHub has no run priority; the dispatcher enforces it). Snapshots are
back-to-back: build-roster triggers new-snapshot when no snapshot is live —
there is no wall-clock snapshot cadence. Outside this model, GitHub itself schedules
`poe2-trade-lists` (every six hours), so that job reads its pause switch in
`config/controls.json` itself, on scheduled runs only.

**Two games.** `COLLECTOR_GAME` picks the game of a run; unset means PoE1, an unknown value stops it.
PoE2 data has the keys of PoE1 below `poe2/` (`prefixedStore`), while `config/` and `status/` name the
game themselves. PoE2 has leagues and economy, both from poe.ninja, and a roster from the public ladder of
pathofexile2.com (`sources/poe2-website.ts`). PoE2 characters have no source: PoE1's `character-window` knows only
PoE1 characters. The snapshot commands therefore refuse PoE2. **Never point a PoE1 GGG endpoint at PoE2:** they
ignore `realm=poe2` and answer 200 with PoE1 data.

Only PoE2 has price checks (below) and `trade-lists`: the trade site's filters and stats, stored unchanged at `poe2/trade/filters.json` and
`poe2/trade/stats.json` (`trade/trade-lists.ts`). It never retries. It refuses a list that lost more than half of its entries; if the
site really shrank it, delete the stored file and run again. PoE1's site answers GitHub's runners with 403;
do not work around that.

**Crafting data** (`crafting-data`, both games, `collector/src/crafting/`) builds what the crafting pages of the web app
read from public files: RePoE's export of the game files, and for PoE1 GGG's passive tree. It sends no request to GGG. The
consumers rely on the format, so it changes only together with them. Below `planner/` (PoE1) and `poe2/planner/`:

| Keys | Writer |
|---|---|
| `catalogs/`, `icons/`, `build-state.json` | this command |
| `inputs/` (PoE1's trade stats, the game's mod table) | the consumer |
| `solver-catalogs/` (PoE1) | the publisher of the solver |
| `mod-weights/` (PoE2) | `mod-weights`, below |

- A version is named after its content and never changes. The pointer `current.json` is written last. Only the current and
  the previous version stay. All versions share the images in `icons/art/`.
- A run is skipped when no source and no input changed. After a change of the code that changes the output, raise
  `BUILDER_VERSION`, or the next run is skipped too.
- It refuses to publish less than 80 % of the current bases, lines or tiers, for PoE2 also of the lines of each pool. If the game really shrank, delete
  `catalogs/current.json` and run again.
- The consumers find a mod on an item by its `statId`, so `statId` must stay what they build. The rule for the names is in
  `stat-name.ts`; the game's own mod table wins over it. After a change to the PoE1 tree, run
  `scripts/check-poe1-parity.ts <reference folder>`: it must say "the same bytes".
- PoE2's game files have no spawn weights, only required levels. Never publish anything in `catalogs/` that looks like a weight.
  Estimates have one place, `mod-weights/`, and always say `estimated`.
- PoE2's pool `Desecrated` has the mods that only bones add. Which items get them follows from the mods' spawn tags. Their trade ids are the
  site's `desecrated` ones. Mods that only essences or alloys add are in no pool: nothing in RePoE's export says which item gets which. We
  know it only from Craft of Exile, so they are in `mod-weights/`. Do not copy it into `catalogs/`.
- The tables of item classes and tags in `poe1-tree.ts` and `poe2-catalog.ts` are ours. Look at them when a patch adds
  item classes: a class that is missing there is left out.

**Mod weights** (`mod-weights`, PoE2 only, `crafting/mod-weights.ts` and `coe-data.ts`). The community's estimated spawn weights from
Craft of Exile (CoE), with its essences, emotions, omens and crafting methods, joined to the current catalog by the mods' internal names. One
file, `poe2/planner/mod-weights/<version>/mod-weights.json`, and `current.json`; the current and the previous version stay.

- Started by hand, after `crafting-data`. One request for the page; the data is fetched only when its version, the site's code, our
  catalog, RePoE's files (by etag) or `BUILDER_VERSION` changed. Never a retry, and a refusal ends the run. Do not work around one.
- CoE's data is not ours: it is parsed, never executed, and never committed, printed or uploaded as an artifact. Tests use invented data.
  Its mod ids change with every patch, so never store them.
- **An unknown weight has no number** (`known: false`, or the list `unknown`). CoE puts 1 or 1000 there, and that must not look like a weight.
- Grasping Mail rolls other mods with other weights than its base. It is in `variants` with `supported: false`: a consumer must refuse it.
- From the game files it has what the odds depend on besides the weights: `limits` of a base (items that hold more or fewer prefixes or
  suffixes than normal, as a difference), and of a mod `modType`, `addsTags` and `blockedByTags` (which mods keep which others away).
- `lines` has the mods that an essence or alloy gives to a base whose pools in the catalog lack them, by internal name, each as a line of the
  catalog with one tier. Which bases these are is in `essences`, the only part of it from CoE. The texts and names are from RePoE, the game's
  mod table and the trade lists, by the catalog's own code. The trade ids are the site's `crafted` ones.
- It refuses to publish when less than 98 % of the equipment's mods have a weight or all of a base have the same, when families differ from the game files, at an unknown kind
  of mod or a weight by tag, and against the current version when over 25 % of the weights changed or over 20 % of something is gone, also of the lines with a trade id.
  If only the last two are true and right, start the workflow again with `accept_changes`.
- A few rules are in CoE's code and not in its data. They are copied by hand (`coe-data.ts`, `RULES`); until
  `RULES_CODE_VERSION` is the site's version, every run, its summary and the status say `rulesOutdated`. Compare the rules, then change it.
- A new prefix in R2 is of use to the consumer only after its reader allows it.

**Price checks** (PoE2 only, `collector/src/price-check/` and `collector/engine/`). A consumer queues the text of
an item; Exiled Exchange 2 (EE2) turns it into a search, the trade site answers, and the result and a price are stored.
Below `poe2/price-checks/`: `queue/` (the consumer creates and may take back, this worker deletes), `results/`, and
`engine/` with the pointer `current.json`.

- **This repository, its workflow logs, summaries, artifacts and issues are public.** Never print, commit or upload the
  text or name of an item, a league, a price, a listing, a person or an error message that can hold one. Counts, HTTP
  status codes, rate limit headers, waiting times, EE2's version and the id of a check are fine. Reasons go into the
  result; what the commands print of an error is decided in `public-error.ts`. The workflows have no inputs.
- EE2 is code of somebody else that updates itself. It never gets a secret: `poe2-price-engine` builds it in a job
  without any, and it runs only through `runEngine`, in a process without environment, files or network (Node 25 or newer).
  Of a check it gets only `text`, `league` and `bases`.
- Limits are not predicted and not stored. A run waits when an answer says so. It ends after 30 checks or 15 minutes, or at once when the wait is more than a minute, and the next one goes on. Do not work around a
  refusal (401, 403).
- The newest release of EE2 is built and published by itself when it reads the items in `engine/samples.ts`. If it does
  not, the old one stays. After a change in `collector/engine/`, raise `BUILDER_VERSION`. By hand:
  `pnpm --filter @pou/collector run price-engine-build <EE2 checkout> <folder with the site's items.json and stats.json> <output.cjs>`,
  after the install command for EE2 in the workflow.
- The trade site refuses a search with too many filters as "too complex", and allows less without a login than with one. A waystone with all of its properties was over it, so
  `engine/simple-waystone.ts` names its base in place of category, tier and rarity, and leaves out "not mirrored", "not sanctified" and "not fractured". Tried on the site: the same
  listings, and room for a sixth property or three mods, not for six mods. Filters that are off do not count.
- A queued check can bring a finished `search` in place of a text. It runs as it is, without EE2. With a `target`
  (`{ base, row }`) its price also goes into `poe2/base-prices/<league>/<base>.json` (`base-prices.ts`). Only this worker
  writes there, and a check without a price never removes the last one.
- The price comes from the listings only (`price.ts`): the cheapest price that at least three sellers agree on within 25 %,
  else a rough median. The minimum is the cheapest listing as its seller asks. The
  estimate (`estimate.ts`) is poe.ninja's for the name of the item, and has no part in it.
- With `excludeSeller`, an account name, the listings of that account do not count for the price and the minimum. The stored response keeps them.
- **Pricing rules.** A check with a text can bring `bases`: those that its item may be of, by name and item level, with rules for certain mods
  (`ignore`: as if the item did not have it; `anyValue`: it has to be there, with any value; `include`: with its value, also when EE2 leaves it off). `engine/apply-rules.ts` applies them between EE2's reading and its
  search, because totals already contain the mod after that. It is the only place for our own changes to what EE2 searches for.
  - A rule that silently does nothing gives a wrong price. So the result says in `rules` what was applied and what was not, and a check fails when its
    rules cannot be read or the engine does not say what became of them. Without rules, a mistake in this step must not fail a check.
  - Mods that EE2 searches for only as a part of a finished number, such as armour or weapon damage, cannot have a rule.
  - `include` only adds to the search: a total that contains the mod stays. A rule can also be for what a waystone says about itself, such as
    its pack size (`WAYSTONE_PROPERTIES`), and one can ignore all of its other modifiers (`OTHER_MODS`).
  - Publish a new engine before a consumer sends a new action. An older one does not know it and takes the mod out of the search.
  - Four samples have rules, so an EE2 that breaks them is not published. Rules are as private as the item: never in a log.

**Settings and health (the admin panel).** Settings resolve in this order, later wins:
`config/*.json` here → repository Actions variables (PoE1 only) → `config/<game>.json` + `config/shared.json` in
R2, saved by the panel → dispatch inputs (`collector/src/ops/panel-config.ts`). `coordinate`
resolves them once per run and hands them to `work`, `finalize` and `archive`; no other job of that run may
resolve its own. The `config/` objects in R2 belong to the panel: read them, never write them.

Each workflow records its last useful result in `status/<game>/*.json`
(`collector/src/ops/status.ts`); the panel and the scheduler's stale alerts judge health by its age.
A new or renamed setting has to be added to the admin panel too.

`shared/` is the schema contract. It is a **copy** kept in sync with a separate
consumer (the web reader) by hand — a change here is a schema change: bump
`SCHEMA_VERSION` and update both copies together.

## Hard rules (do not violate)

1. **Respect the API.** Identifiable `User-Agent` with a reachable contact
   address on every request (`COLLECTOR_CONTACT_EMAIL`; the collector throws
   without it). Parse `X-Rate-Limit-*`, honor `Retry-After`, back off on 429.
   Repeated 4xx trips a client block — checkpoint and stop when in doubt.
2. **Public profiles only.** Private profiles are marked and skipped. Never
   attempt any privacy bypass.
3. **Resumable by construction.** State lives in R2; each run is a re-entrant
   continuation off the checkpoint + the per-league snapshot state file. Never
   assume a snapshot fits in one run. Exactly one writer owns each R2 object:
   the state file and manifest are written only by coordinate-create/finalize
   (serialized by the shared concurrency group), and each worker owns its single
   result file (`state-line ordinal % workerCount == workerIndex`) — never let
   two writers share an R2 object.
4. **Completed snapshots are immutable.** An in-progress snapshot
   (`complete: false`) is republished in place; the moment it publishes as
   complete it is frozen. Fixes are new transforms under a bumped
   `SCHEMA_VERSION`, not in-place edits.
5. **Stay inside free tiers.** No paid features, no always-on servers.
6. **The product token sent to GGG must stay neutral** — identifiability is
   carried by the contact address, not by leaking a project name.
7. **Detail leaves R2 only as a verified copy.** Retention moves completed
   snapshots' detail Parquet to releases of the archive repository
   and records it in `archive.json` (`collector/src/archive/`). A file is deleted
   from R2 only after its copy was verified and recorded. Never
   delete detail to make room. R2 keeps only the detail of the snapshot being
   collected, and going over `retentionBudgetBytes` raises an alert.

## Conventions

- TypeScript everywhere; transform logic in DuckDB SQL.
- Testing trophy, integration-first. Priority targets: collector state machine
  (checkpoint/resume/abort), rate limiter (header parsing, backoff), transform
  SQL (golden-file inputs → expected Parquet/aggregates).
- Commits: imperative mood, scope prefix when useful (`collector:`, `docs:`).

## GitHub Actions: no checks

**This is by design, decided by the owner in December 2026 for all repositories of the owner. Do not change it.** Actions run
the collectors, `publish-shared` and the diagnostics. No workflow runs tests, type checks, linters or any other check, on
any trigger, also not by hand. Do not add or re-enable one. You run them yourself, on the commit you will push to `main`:
"Local development" below. The next scheduled run uses what is on `main`, tested or not.

## Local development

```bash
pnpm install
pnpm typecheck && pnpm lint && pnpm format && pnpm test
```

The collector talks to R2 and GGG only in Actions; unit tests use in-memory stores
and recorded fixtures, so the suite runs offline. Runtime secrets are read from
the environment (never committed) — see `.github/workflows/snapshot.yml` for the
full list. At minimum the collector needs the `R2_*` object-store credentials
and `COLLECTOR_CONTACT_EMAIL`.

## Diagnostics (for agents)

To inspect or repair live infrastructure (R2 state, GGG connectivity), **do not
ask for credentials**. Work through the **`ClaudeDiagnostics`** workflow
(`.github/workflows/claude-diagnostics.yml`), which injects the encrypted
`R2_*` / `COLLECTOR_CONTACT_EMAIL` secrets from GitHub's secret store.

1. Write a script at `collector/scripts/diagnostics/<name>.ts`, reading what it
   needs from `process.env`. A script that **mutates** state MUST default to a
   dry run and require an explicit `--apply` flag.
2. Commit it to the branch you dispatch from (`workflow_dispatch` only lists the
   workflow once it's on the default branch).
3. Run **ClaudeDiagnostics** with `script = scripts/diagnostics/<name>.ts`. The
   runner constrains `script` to `scripts/diagnostics/`, so only committed
   diagnostics can execute.
