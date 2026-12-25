<img src="assets/agentgit-mark.svg" alt="" width="72" height="72">

# walgit

A git host where **object storage holds the write-ahead log and is the source of
truth, and the bare repo on local disk is a disposable cache** that can be
deleted at any time and rebuilt from the log. See
`docs/adr/0007-walgit-object-storage-holds-the-log.md`.

## Get it

```bash
bunx @zabaca/zbc add walgit      # fetch walgit from this repository into packages/walgit
```

Follow [docs/install.md](docs/install.md), which starts from an empty folder.

**Or run the ready image**, `ghcr.io/zabaca/walgit` (`linux/amd64`). Its tags are
`main` (the newest commit), a full commit id, and for each version cut from now
on its number (as `0.1.1`) and `latest`. It serves on port 8080 and takes the
same [settings](#deployment), as environment variables:

```bash
docker run -p 8080:8080 \
  -e WALGIT_HTTP_TOKENS -e WALGIT_S3_ENDPOINT -e WALGIT_S3_BUCKET \
  -e WALGIT_S3_ACCESS_KEY_ID -e WALGIT_S3_SECRET_ACCESS_KEY \
  ghcr.io/zabaca/walgit:main
```

## What works today

The **front door**, the **storage layer**, the **push path** that joins them, and
the **garbage collection** that keeps the log from growing without bound.

walgit is one service in **three directories**, and the split is by runtime, not
by layer:

- **`src/`** — the container process. Runs under bun, touches the disk, runs git.
- **`worker/`** — the Cloudflare Worker. The two modules that genuinely need the
  Workers runtime, and nothing else.
- **`shared/`** — the runtime-neutral kernel. **`shared/` imports no runtime, and
  both halves may import it.** It is the only directory in both TypeScript
  programs (`tsconfig.json` and `tsconfig.worker.json`), which is what makes that
  rule something the build fails on rather than a comment. See
  `docs/adr/0010-walgit-shared-kernel.md`.

|                                                      |                                                                                                                                                  |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `shared/protocol.ts`                                 | the wire contract: header names, internal paths, the smart-HTTP grammar, the repo-id and ref-name grammars, the zero oid, the refusal vocabulary |
| `shared/credentials.ts`                              | reading a credential off the wire: the two auth forms, the token list, the constant-time compare                                                 |
| `shared/scoped-token.ts`                             | scoped tokens: the Ed25519 JWT verifier, what a request reaches, the 401/403 verdict (ADR-0021)                                                  |
| `shared/token-revocation.ts`                         | revocation: a repository's tokens-valid-since, read from the Index on every scoped request (ADR-0021)                                            |
| `shared/policy.ts`                                   | reading a limit from the environment, and saying what it is — so the cap stated and the cap enforced are one number                              |
| `shared/events.ts`, `shared/outbox.ts`               | the ref-event protocol and the per-ref coalesce window that bounds a subscriber's message rate — every decision, pure                            |
| `shared/telemetry.ts`                                | classifying a request and a refusal into the datapoint the Worker writes                                                                         |
| `shared/landing.ts`                                  | the HTML page a browser gets at `/`, rendered from the limits actually configured                                                                |
| `shared/repo-list.ts`, `shared/browse.ts`            | the web view: the list at `/repos` off the log, and the repository pages over the container's browse endpoint                                    |
| `src/browse.ts`                                      | one level of a tree, read off the Cache with `ls-tree` — the one browse answer the log cannot give                                               |
| `shared/container-env.ts`                            | which of the Worker's variables the container is told about, and a fingerprint of them                                                           |
| `worker/index.ts`, `wrangler.jsonc`                  | the Cloudflare Worker that proxies to the container, and forwards its environment                                                                |
| `shared/ref-cache.ts`                                | the fan-out's derived, in-memory copy of ref state — bounded, never authoritative                                                                |
| `worker/events-do.ts`                                | the Durable Object that holds the ref-event sockets — a shell over `shared/events.ts`                                                            |
| `shared/store.ts`, `shared/wal-index.ts`             | the object-store adapter (`MemoryStore`, `S3Store`) and the `index.json` types and reader — both halves read the log                             |
| `shared/keys.ts`, `shared/ulid.ts`                   | the object-store key namespace: every prefix, every key builder, the parse back out of one, and the ULID a WAL key carries                       |
| `src/store.ts`, `src/wal-index.ts`                   | the container's half: `FileStore` on local disk, and the `index.json` compare-and-swap that publishes a push                                     |
| `src/repo.ts`                                        | repo addressing — the one place a client-supplied name becomes a path. Pure: string in, path out                                                 |
| `src/cache.ts`                                       | provisioning the bare repo that path names: `git init`, the config walgit needs, the hooks                                                       |
| `src/http.ts`, `src/git-backend.ts`, `src/server.ts` | smart-HTTP, with `git http-backend` as a CGI child                                                                                               |
| `src/push.ts`, `src/hooks.ts`, `src/hook-main.ts`    | the push path: upload at `pre-receive`, publish under CAS at `reference-transaction`                                                             |
| `src/announce.ts`                                    | telling subscribers a push landed, from `post-receive` — after it is durable, and never able to fail it                                          |
| `src/pending.ts`                                     | the hand-off between the two hook processes of one push, keyed by `git-receive-pack` pid                                                         |
| `src/reconcile.ts`, `src/sync.ts`                    | force the local cache to match the log, on every access                                                                                          |
| `src/orphans.ts`                                     | the packs a rejected push leaves behind, found by diffing the log                                                                                |
| `src/materialize.ts`                                 | rebuild a repo from the log alone, on a disk that holds nothing                                                                                  |
| `src/compact.ts`                                     | collapse the log to one entry, under a per-repo lease                                                                                            |
| `src/gc.ts`                                          | delete superseded and orphaned objects, a grace period later                                                                                     |
| `src/delete-repo.ts`                                 | remove a whole repository: tombstone, wait, then index-first deletion                                                                            |
| `src/expire.ts`                                      | decide WHICH repositories go: idle since their last push, past the window                                                                        |
| `src/limits.ts`                                      | the push-size and repository-total caps, refused in `pre-receive` before anything is uploaded                                                    |
| `src/signers.ts`                                     | the Signer List a repository holds, resolved in `pre-receive` beside the size caps and re-asked at the publish                                   |
| `src/private.ts`, `src/ssh-signature.ts`             | the Reader List and the Read Challenge: who may read a Private repository, and the nonce-and-signature that proves it                            |
| `src/admitted-keys.ts`                               | what the server says at start about the keys it admits (`WALGIT_ADMITTED_KEYS`)                                                                  |
| `src/usage.ts`                                       | what the log says this service holds, folded out of the indexes                                                                                  |
| `shared/instructions.ts`                             | the plain-text `GET /` — the whole API surface, rendered from the limits actually enforced                                                       |
| `src/verify.ts`, `src/cli.ts`                        | the operator CLI: inspect, rebuild, verify, reclaim                                                                                              |
| `src/git.ts`, `src/mkdir-lock.ts`                    | the two shared primitives: running a git plumbing command, and locking with `mkdir`                                                              |

## The operator CLI

```bash
walgit serve                          # run the git front end (smart-HTTP)
walgit materialize <repo_id> [path]   # rebuild a repo from the write-ahead log
walgit verify <repo_id> [path]        # check local state against index.json
walgit gc <repo_id...>                # reclaim superseded and orphaned objects (dry run)
walgit compact <repo_id> [path]       # repack the log into one entry, now
walgit delete <repo_id...>            # remove repositories entirely (dry run)
walgit usage [--since 24h] [--top 10] # what the log says this service holds
walgit expire [repo_id...]            # collect repos idle past the window (dry run)
```

`usage` is the one command that needs nothing but bucket credentials — no repos
directory, no local cache, no running node — because the log is already a usage
ledger: every entry carries a `size` and a `ts`, so repository count, bytes
stored, the largest repositories and push volume over time are all derivable
with no instrumentation and nothing to keep in sync. It is strictly read-only,
which matters because it is run at exactly the moment a command that also
repairs things would be dangerous. It reports **pushes and storage only** — a
clone leaves no trace in the log at all, and an approximation invented here
would read as a measurement.

### The other half: what the log cannot see

`usage` answers everything the log records. The gap is structural — a clone
writes nothing to it — so the Worker in front of the container counts the rest
and writes one Analytics Engine datapoint per request to the `walgit_requests`
dataset (`shared/telemetry.ts`, bound as `WALGIT_METRICS` in `wrangler.jsonc`).
Nothing is duplicated across the two: storage, repository count and push volume
come from the log only, because two records of one fact disagree the first time
a write fails between them.

Each datapoint carries, as blobs: `kind` (`clone-advertise`, `clone`,
`push-advertise`, `push`, `instructions`, `landing`, `og-image`, `favicon`,
`list`, `provenance`, `health`, `other`), `outcome`
(`ok`/`reject`), `reject`, `repo`, `temperature` (`cold`/`warm`), `answered`
(`container`/`edge`), `bucket`; and as doubles: `status`, `ttfb_ms`, `total_ms`,
`bytes_served`, `bytes_received`, `cold`. The index is `kind`, so refusals — the
rare thing an operator is hunting — are sampled independently of clones, the
loud thing.

`bucket` (blob7) is the shape of an **unroutable** path, and is written only for
`kind = other`, empty everywhere else: one of `favicon`, `apple-touch`,
`well-known`, `dotfile`, `php`, `bare-name`, `else`. It exists because the
dataset records no path on purpose — a path is attacker-controlled and unbounded
— which left a burst of 404s unattributable. A bucket name is bounded, so the
question "what are these?" is a `GROUP BY` rather than a guess.

Refusals are counted **by kind**, never as an error rate, because the kinds mean
different things: `size-cap` (abuse or a misconfigured client), `collision` (a
product signal about naming), `unauthorized`, `not-found`, `unavailable`, and
`edge`. `edge` is a **bug signal**: walgit refusing things itself, with an
explanation an agent can act on, is the product, so a refusal made in front of
it should be zero. It is detectable because the container stamps every response
it produces (`x-walgit-served`) and names its own refusals (`x-walgit-reject`);
both headers are stripped before the response reaches the client.

What is deliberately **not** recorded: no IP, no user agent, no credential, no
request or repository content. Repository names are recorded — every repository
on a public walgit is world-readable by construction, and without the name a
traffic spike cannot be told apart from a hundred quiet repositories.

The measurement is off the serving path: bytes and total time are counted in a
pass-through transform that forwards each chunk as it measures it, and the
datapoint is written under `waitUntil` after the client already has its
response. A deployment without the binding records nothing and serves exactly
as before.

Query it with the [Analytics Engine SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/):

```sql
SELECT blob1 AS kind, blob3 AS reject, count() AS n, sum(double4) AS bytes_served
FROM walgit_requests WHERE timestamp > now() - INTERVAL '24' HOUR GROUP BY kind, reject
```

And what the 404s actually are:

```sql
SELECT blob7 AS bucket, sum(_sample_interval) AS n
FROM walgit_requests WHERE index1 = 'other' AND timestamp > now() - INTERVAL '24' HOUR
GROUP BY bucket
```

It runs where the app's environment is — inside the container, or anywhere the
same `WALGIT_*` variables are set:

```bash
bun src/cli.ts verify myrepo
```

**Credentials come from `src/store-env.ts`**, the same reader the server and both
hook processes use. There is deliberately no `~/.walgit/config`: a second configuration path is a second thing to be wrong
about, and it would drift from the one the app actually reads.

**Every command is a thin front over the functions the server calls** —
`materialize`, `reconcile`, `findOrphans`, `collectUsage`. That is what makes `verify`
trustworthy: a command-line reimplementation of "is this disk current?" would
answer for itself rather than for the server.

Exit codes are meant to be branched on: `0` success, `1` a divergence the
command was asked to detect, `2` misuse (unknown command, bad argument, missing
configuration).

`verify` is read-only, which is the whole point — `sync.ts` answers the same
question on every access and immediately repairs what it finds, so by the time
an operator asks, the evidence is gone. It reports four independent
disagreements, because they have different repairs: diverged refs (reconcile),
refs whose object this repo does not have (replay the WAL), WAL entries above
the frontier whose pack is absent, and a `walgit-materializing` marker — a
restore that died partway can leave refs that look perfect on a truncated repo.

`gc` reclaims both kinds of garbage — entries a compaction superseded, and the
packs rejected pushes leave behind. It **only reports unless given `--yes`**,
and it never collects an object younger than `--min-age` (default 60 minutes,
`WALGIT_GC_GRACE_MS`): the push path uploads a pack _before_ it publishes it, so
inside that window a perfectly good pack is indistinguishable from a rejected
one, and deleting it would fail a push that was about to succeed. The age comes
from the ULID in the key, so it costs no extra round trip — and an object whose
age cannot be read is left alone. There is no collect-everything mode: a `LIST`
of the whole bucket would name repos this node never served, and the blast
radius of a wrong guess is objects deleted from the source of truth.

`delete` removes repositories on purpose, which is why it is the most cautious
command here: it **only reports unless given `--yes`**, and even then the first
run does not delete — it writes a `deletion` marker into `index.json` and the
objects survive until `--grace` minutes have passed (default 60,
`WALGIT_DELETE_GRACE_MS`). A second run after that deadline collects. Asking
twice inside the window does not restart the clock, and deleting a repository
that is not there is a no-op rather than an error.

### The same three over HTTP

**Off unless `WALGIT_ADMIN=1`.** Without these routes the admin credential is a
token that reads and pushes; with them it can also delete a repository, so a
deployment gets them only by asking. With the flag unset every route below is
a **404**, whatever credential is presented.

A server that holds the admin credential (`WALGIT_HTTP_TOKENS`) and no bucket
credentials — a host minting one repository per tenant — creates, deletes and
measures one repository over HTTP instead:

```bash
# create an empty repository: 201 { "repo": "my-thing" }
curl -X POST -H "Authorization: Bearer $ADMIN" https://<host>/_walgit/admin/repos/my-thing

# create one holding a first commit: 201 { "repo", "commit", "ref" }
curl -X POST -H "Authorization: Bearer $ADMIN" -H 'content-type: application/json' \
  https://<host>/_walgit/admin/repos/my-thing --data '{
    "files": { "README.md": "# my-thing\n" },
    "message": "Initial commit",
    "author": { "name": "Ada Example", "email": "ada@example.com" },
    "branch": "main"
  }'

# delete it: 200 { "repo", "status", "collectAfter"?, "deleted", "retained" }
curl -X DELETE -H "Authorization: Bearer $ADMIN" https://<host>/_walgit/admin/repos/my-thing

# its storage usage: 200, the `walgit usage` row for this one repository,
# plus `tokensValidSince` (null until its tokens are revoked)
curl -H "Authorization: Bearer $ADMIN" https://<host>/_walgit/admin/repos/my-thing/usage

# revoke every scoped token for it issued before now: 200 { "repo", "tokensValidSince", "announced" }
curl -X POST -H "Authorization: Bearer $ADMIN" https://<host>/_walgit/admin/repos/my-thing/revoke-tokens
# …or before a given instant, no later than now
curl -X POST -H "Authorization: Bearer $ADMIN" -H 'content-type: application/json' \
  https://<host>/_walgit/admin/repos/my-thing/revoke-tokens --data '{ "since": "2026-11-11T12:00:00Z" }'
```

- **For servers, not browsers.** A request that carries an `Origin` header, or
  `Sec-Fetch-Site: cross-site`, is a **403** whatever its credential: a
  browser holding the credential must not be made to spend it by a page on
  another site, and a server-to-server caller sends neither header. A `POST`
  with a body that is not `application/json` is a **415**. A name ending in
  `.git` is a **400**: name the repository without the suffix (`my-thing`,
  never `my-thing.git`), as a token's `repo` claim does. A caller that sent
  any of these before the routes checked must stop.
- **Create** claims the name by writing an empty `index.json` under an
  if-absent compare-and-swap, so of two creates racing for one name exactly one
  wins. A name that already has an Index — including one tombstoned and not yet
  collected, whose 409 says when the name frees up — is a **409**, never an
  overwrite. The seed is optional; `branch`
  defaults to `main`, every file is mode `100644`, and the author is also the
  committer. The body is at most 1 MiB and 1000 files; a malformed one is a
  **400** and creates nothing.
- **A seed is a push.** The commit is built in a scratch repository and pushed
  into the new repository over git's local transport, so `pre-receive` and
  `reference-transaction` judge it like any client's push — size caps, the
  Signer List rules, the WAL publish that makes it durable — and a refusal is a
  **422** carrying git's words, with the claimed Index removed so the request
  can be fixed and retried. A path git will not carry in a tree (`.git` in any
  spelling, NTFS's `.git.` and `GIT~1` among them) is refused, never committed
  short. A failure that is walgit's rather than the seed's — the store
  unreachable — is a **503**, and the claimed Index is removed the same way. A brand-new name holds no Signer List, so nothing
  there is bypassed: a seed can only push a branch, never `refs/walgit/signers`.
- **Delete** is `walgit delete --yes` with the same grace
  (`WALGIT_DELETE_GRACE_MS`): the first call answers `tombstoned` and the
  repository survives until `collectAfter`; a call inside the grace answers
  `retained` and does not restart the clock; a call after it answers
  `collected`. Deleting a repository that is not there answers `absent` with a
  200 — harmless, and safe to retry. The cron sweep's collect-only run finishes
  a tombstone nobody asks about again.
- **Usage** answers `404` for a name with no Index.
- **Revoke tokens** moves the repository's *tokens valid since* forward — see
  [revocation](#revoking-a-repositorys-tokens). It answers `404` for a name with
  no Index and creates none; a `since` more than a minute later than now, or one
  that is not an ISO 8601 instant, is a **400** (one a little ahead is taken as
  now).

Only the admin credential may call these, over Bearer or Basic like every other
credential. No credential (or a wrong one) is a **401**; a [scoped
token](#scoped-tokens) is a **403** whatever its mode or repository, refused at
the edge before the container wakes; and a deployment with no
`WALGIT_HTTP_TOKENS` — a public one — has no admin, so the routes answer
**404**. They are demanded even on a public deployment that does set an admin
credential. A create records `created_at` in the Index, and expiry dates a
repository that has never been pushed to by it — so one created and never used
is collected like one pushed to once and left.

`compact` forces a compaction rather than waiting for
`WALGIT_COMPACTION_THRESHOLD` pushes to trigger one — for the repo whose restore
is already slow because its log is already long. It takes the same per-repo
lease the automatic path does, so forcing one while a node is mid-compaction
reports the holder instead of racing it. `--force=false` inverts it into a
question: it respects the threshold and says how far off the repo is, without
causing anything.

## The push path

A push is persisted before it is acknowledged, and never the other way round.

**Push many refs with `--atomic`.** Without it git's `receive-pack` runs one ref
transaction per ref, and each one is a hook process and an Index publish:
measured locally, 20 refs took 4.0 s and 100 took 13.5 s (about 0.15 s a ref),
where the same pushes with `--atomic` (one transaction) took 0.5 s whatever the
count. A host importing a repository's whole history (`git push --all`, `--tags`,
`--mirror`) should pass `--atomic`; an ordinary push of one branch is unaffected.

The steps:

1. **`pre-receive`** — the pushed objects are in `$GIT_QUARANTINE_PATH`, visible
   to nobody. The packfile (and its `.idx`; never the `.keep`) is uploaded to
   `repos/{id}/wal/{seq:012d}-{ulid}.pack`. This does **not** publish it —
   `index.json` is untouched, so a crash here leaves an unreferenced object and
   a client that saw a failure.
2. **`reference-transaction prepared`** — git has the ref update staged but not
   committed. `index.json` is rewritten under compare-and-swap, with the
   uploaded entry appended and the ref changes applied. Winning is what makes
   the push real. Losing exits non-zero, git aborts the transaction, and the
   client is rejected.

Retry lives in the hook, not in `commitIndex`, and every attempt re-checks that
each ref this push updates still holds the old oid git computed against. A CAS
loss is server-invisible to the client — it arrives as `fatal: ref updates
aborted by hook` followed by a disconnect, indistinguishable from a network
failure — which is why retry cannot be left to the client.

Every rejected push leaves an uploaded pack behind. That is the correct trade
(the alternative is publishing before persisting) and it is not lost:
`findOrphans` recovers them by diffing the WAL prefix against `index.json`, with
no write on the push path, and `collectGarbage` reclaims them once they are old
enough to be certainly dead.

**A push is refused outright when no object store is configured.** Accepting one
that cannot reach the log is the single failure this design exists to prevent.

## Cold materialize

Given a `repo_id` and an empty disk, the log is sufficient. `src/materialize.ts`
runs `git init --bare`, downloads every WAL entry above `compaction_frontier` in
seq order, drops each `.pack`/`.idx` pair straight into `objects/pack/`, and
writes `packed-refs` from `index.json.refs` in one shot.

**It is not disaster recovery — it is the normal path.** The container sleeps
when idle and, unless `WALGIT_SNAPSHOTS` is on, its disk is wiped completely on
every restart, so an idle repo loses its cache routinely and the next access
rebuilds it. The restore path is therefore exercised continuously rather than
only in a crisis — and with snapshots on it still runs, for whatever the
restored disk is missing; it simply has less to do.

`src/sync.ts` decides which of the two repairs an access needs, and a warm disk
pays for neither:

- refs disagree but the objects are present → **reconcile**, one `packed-refs`
  write;
- an object is absent → **materialize**. `reconcile` reporting a ref it will not
  write is exactly the signal that the WAL has to be replayed. A cold disk is
  only the extreme of this case.

Three things are load-bearing. Entries at or below `compaction_frontier` are
never requested — they are superseded, and fetching them is latency spent on
bytes the repo already has. The `.idx` uploaded beside each pack is placed as
it is, never rebuilt, because `git index-pack` over every entry is the dominant
cost of a naive restore. And `git fsck` does not run on this path: the pack's
own sha256 is checked against the log instead, which catches a truncated
download at a cost proportional to bytes already transferred.

A materialize takes a `mkdir` lock, so two fetches arriving at a cold repo
rebuild it once rather than twice; and it leaves a `walgit-materializing`
marker for its duration, so an interrupted restore is detectable rather than
reading as a valid-but-truncated repo.

### What it costs

Measured with `bun run bench:materialize` (macOS arm64, `FileStore` on local
disk, 15 runs per size). Replay only — **cold start is not in these numbers**.
Each size is measured twice: over the raw log, and over the same repository
after compaction.

| WAL entries | raw p50 | raw p99 | compacted p50 | entries replayed |
| ----------: | ------: | ------: | ------------: | ---------------: |
|           1 |   36 ms |   41 ms |         36 ms |                1 |
|          10 |   40 ms |   43 ms |         35 ms |                1 |
|          50 |   57 ms |   65 ms |         36 ms |                1 |
|         200 |  125 ms |  134 ms |         36 ms |                1 |

The right-hand column is the point: raw restore is linear in push count, and a
compacted restore at 200 pushes is indistinguishable from one at 20, because it
replays one entry either way.

Deliberately **two numbers, not one**. The design's "cold materialize under two
seconds" was written for an always-on NVMe node; here a client also pays
container cold start, measured at a median of 1.77 s (spread 0.93–6.45 s) in the
Containers spike. Gate them separately or a regression cannot be attributed to either half.

The materialize number is a **control loop, not a pass/fail gate**: it is linear
in entry count, so exceeding the target means the WAL is replaying too many
entries and the knob is the compaction threshold — not this code. A real bucket
adds one round trip per entry on top, which moves the knob but not the shape.

## The disk cache stays within the disk

The bare repositories on a node's disk are a cache, and nothing used to remove
one: on a `standard-1` container's 8 GB a repository may be 250 MiB and a
compaction briefly doubles it, so a few dozen distinct active repositories fill
the disk and every request for every tenant then fails (a push that meets it is
unacknowledged, so safe, but so is everyone else's).

When free space on the repositories' disk falls below
**`WALGIT_CACHE_MIN_FREE_BYTES`** (default 1 GiB), the repositories used longest
ago are removed, oldest first, until there is room (`src/cache-evict.ts`). It
is checked when a repository is first brought onto the disk and otherwise at
most every 30 seconds, one `statfs` each time. A removed repository is rebuilt
from the log on its next use, which is the ordinary restore path (above), so
this costs a cold read and nothing else.

What it will not touch: a repository used within
**`WALGIT_CACHE_MIN_IDLE_SECONDS`** (default 600), because the disk cannot say
whether a request is working in one right now; the repository the current
request names; and anything in the directory that is not a `<repo id>.git`
folder. If everything on the disk is that recent the disk is simply full, and
the failure is the honest one (`ENOSPC`) rather than live work deleted. Where
the platform cannot report free space nothing is removed. "Used" is a marker
file (`walgit-used`) touched on every access, not the directory's own
modification time, which git moves for reasons that have nothing to do with a
request; the marker moving does not count as a change to the cache when a
stopping container decides whether to take a new snapshot. The operator CLI
never evicts: it can materialize into a directory the operator chose.

A request that works in one repository for longer than the idle time (a very
slow clone) is not protected by it. Raise `WALGIT_CACHE_MIN_IDLE_SECONDS` on a
deployment whose clones can run longer than ten minutes.

## Compaction

Restore replays every entry above `compaction_frontier`, so without compaction
restore latency grows linearly with the number of pushes a repository has ever
taken — and a cache you cannot cheaply rebuild is a disk you cannot afford to
lose. `src/compact.ts` runs `git repack -adf`, uploads the single resulting pack
as one WAL entry with `kind: "compaction"` and `supersedes_through`, and CASes
the frontier forward.

It is a **repack, never a rewrite**. The pack contains exactly what is reachable
from the refs `index.json` already publishes, so `refs` is carried through
untouched and a restore from an index snapshotted before the compaction, and one
from the index after it, produce byte-identical history.

Three things make it safe:

- **A lease, not optimism.** `repos/{id}/compaction.lease` is taken under a
  compare-and-swap and expires, so a container stopped mid-repack cannot wedge
  compaction for that repository forever. Two nodes repacking at once would both
  upload a full copy and the loser's CAS would tombstone entries the winner's
  pack does not contain.
- **The repo is materialized first.** `repack` packs what is on disk; repacking
  a partially restored cache would publish a pack missing objects the log says
  exist, and the frontier advance would make that loss permanent.
- **Superseded entries are tombstoned, never deleted.** See below.

Triggered from `post-receive` — after the refs have moved and the push is
durable, so it cannot cost correctness — and handed to a **detached process**,
so it cannot cost latency either. `WALGIT_COMPACTION_THRESHOLD` (default 50) is
how many un-superseded entries a repository may accumulate first.

## Collecting garbage

`src/gc.ts` is the only place walgit deletes anything, and both kinds of garbage
go through the same guard: **nothing is removed until it has been provably
unreferenced for longer than the slowest restore could take.**

A compaction's compare-and-swap is instantaneous; a restore that read
`index.json` a moment earlier is not, and is still downloading the entries that
CAS just superseded. So the CAS records a **tombstone** — the key, the entry
that superseded it, and a `collect_after` instant — and deletion happens later,
out of band. `WALGIT_GC_GRACE_MS` (default one hour) is that delay.

Orphans are dated from the **ULID in their own key**, which needs no store
metadata call and no per-object bookkeeping: an object uploaded seconds ago may
belong to a push whose `pre-receive` has run and whose CAS has not, and
collecting it would corrupt a push that is about to succeed. A key whose age
cannot be read is held forever rather than guessed at.

Tombstones are cleared from `index.json` **before** the objects are deleted, so
a crash between the two leaves an orphan — which the same function reclaims on
its next run. The reverse order would leave `index.json` naming an object that
is gone, which is a broken repository rather than a recoverable one.

The asymmetry throughout: over-retaining costs storage, under-retaining loses
data with no error anywhere.

## Deleting a repository

`src/delete-repo.ts` is the one thing that destroys data on purpose, and it
inherits the collector's discipline rather than inventing a faster one.

It is **deferred**: the first request tombstones the repository by writing a
`deletion` marker into `index.json`, and only a later call — past
`WALGIT_DELETE_GRACE_MS` — removes anything. A clone that read the index a
moment before the request is still downloading the packs it names, and the
grace period is what stops it being cut off mid-transfer. The knob is its own
rather than the collector's, because expiry and compaction have unrelated
timescales.

Collection then deletes **`index.json` first** and the objects it names second.
A crash between the two leaves objects that nothing references — exactly what
`findOrphans` discovers and `gc` reclaims — instead of an index naming an
object that is gone. The cached bare repo on disk goes last, because a cache
left behind is reclaimable and a half-deleted log is not.

Deciding _which_ repositories go — expiry — is not this file's business. It
takes a repo id.

## Expiring idle repositories

`src/expire.ts` is that decision, and on a free, world-writable instance it is
the **only** removal path — the reason refs can be append-only without storage
growing without bound. Nothing inside the window can be destroyed; everything
leaves at the end of it.

Idle means the time of the **last push**, never the last access:

- It is free. The newest WAL entry's `ts` is already in `index.json`, so the
  signal costs no write and no instrumentation.
- It cannot be gamed. A last-access would mean a write on every clone, through
  an endpoint deliberately left unauthenticated — a daily `git clone` from a
  cron job could pin any repository alive forever.

The window is `WALGIT_RETENTION_HOURS`, **the same variable `GET /` renders its
retention promise from**, so the page cannot claim a window the sweeper does not
enforce. Unset means expiry is off entirely, and `walgit expire` then says so and
does nothing — not even a `LIST`.

`decideExpiry` is pure and every branch it cannot prove resolves toward RETAIN:
an index with no entries is not "infinitely old", a timestamp that will not parse
is not "long ago", and one in the future is clock skew rather than staleness.
Over-retaining costs storage; under-retaining deletes somebody's work with no
error anywhere.

A **claimed** repository — one with a Signer List — can be given a longer
window: `WALGIT_CLAIMED_RETENTION_HOURS`. It applies only where names can be
claimed (`WALGIT_SIGNER_LISTS` and `WALGIT_PUSH_CERT_SEED`), only with
`WALGIT_RETENTION_HOURS` set, and only when it is longer than that window;
otherwise it is read as unset. It is a capability like the base window, so
`GET /`, `/llms.txt`, the landing page and the browse pages state it from the
same reading the sweeper collects by. `walgit expire --claimed-after <hours>`
overrides it.

Collection is delegated to `delete-repo.ts`, so an expired repository is
tombstoned and collected a grace period later exactly like one deleted by hand.
Dry run is the default; `--yes` acts.

A push lifts expiry's tombstone — it was written because nobody pushed, and
somebody just did — so a push inside the grace period is kept, not acknowledged
and then collected. An operator's tombstone (`walgit delete`) stays. Both ends
of that window are compare-and-swaps on `index.json`: the tombstone is
re-judged on the Index it lands on, and the collection marks the Index
`collecting_at` before deleting anything, after which a push is refused with
"this repository is being deleted".

What runs it on a timer is the **deployment's** business. On Cloudflare that is
two daily Cron Triggers (`wrangler.jsonc` → `triggers.crons`) firing the
Worker's `scheduled` handler, which POSTs `/_walgit/expire` to the container and
logs the report. The 04:00 sweep tombstones what has gone idle; the 05:15 one
(`?collect=only`, `walgit expire --collect-only`) collects what the first
tombstoned, a grace period later, and tombstones nothing itself. With one daily
sweep a tombstoned repository waited a whole day for the next. The timer lives out there rather than as an interval inside the
container because the container SLEEPS when idle — an internal timer would stop
firing at exactly the moment nothing is keeping it awake, which is precisely the
state a repository has to be in to be collectable.

That endpoint deletes repositories and the container is world-reachable, so it
is reachable only by the Worker: the request must carry `x-walgit-internal: 1`,
and the Worker STRIPS that header from every request it proxies from a client
before forwarding it. "The Worker asked" is therefore unforgeable from outside,
with no second credential invented for a service whose whole point is not having
one. Anything else gets the same 404 as any other unroutable path. An instance
with no `WALGIT_RETENTION_HOURS` exposes no sweep endpoint at all, so the cron
logs a 404 and collects nothing — correct for an instance that never promised a
retention window.

## How a client reaches it

```bash
# smart-HTTP is the only transport; the token is sent as the Basic-auth password
git clone https://walgit:$WALGIT_TOKEN@<worker-host>/myrepo.git
```

There is no SSH. It was removed when walgit moved onto a Cloudflare Container:
SSH needs raw inbound TCP, which is what put the app on a Fly machine with a
dedicated IPv4 in the first place ([ADR-0006](https://github.com/Zabaca/zbc/blob/main/docs/adr/0006-fly-returns-as-a-deploy-module.md)),
and no Cloudflare product delivers it. Every client that could hold a key can
hold a token.

A repository is created on first contact: pushing to a name nobody has used
creates it, with `receive.unpackLimit=0` so even a tiny push is retained as a
packfile (what the WAL will upload).

### Ref checks at the edge

An agent polling a ref (`git ls-remote`) sends a protocol-v2 `info/refs` and
then `command=ls-refs`. On a public deployment the Worker answers both itself,
off `index.json`, without waking the container (`shared/edge-refs.ts`) — the
bytes are those the container's git would send: the advertisement and the
headers are the container's own, published to the store at boot under
`walgit/upload-pack-v2/<env fingerprint>.json` (`src/edge-refs.ts`), and the
refs and `HEAD` come from the Index, with `HEAD` on the Default Branch on both
sides (`ensureHead` now asserts it on every access). Everything else is
forwarded unchanged: a v0/v1 client, a fetch, a token-gated deployment, a
Private name, an empty one, `peel` where a non-branch ref is listed, and any
request shape not shown equivalent in `src/edge-refs.test.ts`.

It needs `WALGIT_BUILD_ID` (the `cloudflare` module's `deployIdVar`). Without a
deploy id an image-only deploy keeps the environment fingerprint, and the edge
could serve one git's advertisement in front of another — so it answers
nothing and every ref check reaches the container, as before.

### The MCP endpoint

`/_walgit/mcp` is a Model Context Protocol server over Streamable HTTP
(`shared/mcp.ts` builds it, `worker/mcp.ts` transports it), answered at the edge
on every deployment. An MCP client reaches it by URL — nothing to install,
nothing to spawn:

```bash
claude mcp add --transport http agentgit https://<worker-host>/_walgit/mcp
```

It carries only what the host can answer **without the agent's disk**:

| tool | what it answers |
| --- | --- |
| `agentgit_status` | does a name exist, is it claimed, is it private, and its refs |
| `agentgit_watch` | blocks until a ref moves; `{ ref, sha }` or `{ timedOut: true }`, capped at five minutes per call |
| `agentgit_provenance` | which key signed the push that moved a ref |

plus `agentgit://manual` as a resource — the same `renderLlms` output `/llms.txt`
serves, from the same capabilities.

The gate is the host's own and never a second copy: `status` and `provenance`
both go through the container's `PROVENANCE_PATH`, which already sits behind
exactly the credential a clone needs and already applies the Read Challenge for
a Private name, so an unproven reader is refused there and the refusal is
forwarded verbatim. `watch` subscribes to the ref-event Durable Object exactly
as a WebSocket client does, so the Reader List is judged by the same code that
judges a subscription — and it needs the event stream configured, saying so
where it is not.

Which means `status` and `provenance` **do** wake the container, and `status`
twice (the gated provenance read, then `REFS_PATH`). Refs are authoritative in
the Index, the Index is reachable only with the container's object-store
credentials, and the gate is the container's — an edge answer would need a
second verifier and a second reader, which is what
[ADR-0026](docs/adr/0026-a-name-can-refuse-a-stranger-reading.md)
and [ADR-0007](docs/adr/0007-walgit-object-storage-holds-the-log.md)
each refuse. The protocol itself, `agentgit_watch` and the manual are answered
at the edge and touch it not at all.

## The web view

`WALGIT_WEB=1` turns on a browse of what this deployment holds, and nothing is
served under it while the variable is unset — the path falls through to the
container, which does not route it, exactly as before the route existed. It is
an [Advertised capability](./CONTEXT.md) like every other: one field
(`caps.web`, `shared/capabilities.ts`), read once, and the route, the landing
page's footer link and `/llms.txt`'s section all come from it, so they cannot
describe three different deployments. The plain-text `GET /` says nothing about
it — that document is read by a model mid-task and is three bytes from its byte
budget.

`GET /repos` (`shared/repo-list.ts`) is answered **at the edge**, off the log:
one delimited LIST names every repository, then `index.json` is read per
repository with sixteen in flight, so a browse never wakes the container. A
browser (`Accept: text/html`) gets a page — one inline stylesheet, one inline
script whose whole job is a client-side name filter, a CSP that permits nothing
else, and `noindex` in both a header and the document — and anything else gets
JSON. Rows are last push descending, a hundred per page (`?page=2`), and carry
the name, last push, ref count, live bytes, whether the name is claimed, whether
it is Private and whether it is being removed. Past a thousand names the view
stops claiming recency: the order stays the store's (name order), only the
requested page's Indexes are read, and the page says so. An `index.json` that
cannot be read renders as the bare name with no facts — **no name the log holds
is ever omitted**, because a missing row is the one failure a reader cannot
detect.

With the capability on and no object store configured there is no log to list,
so the route answers `503` at the edge rather than proxying: falling through
would wake the container for a path it does not route, and a 404 would say the
view does not exist when what is missing is the bucket.

The gate is the host's own and never a second copy: `authorizedBy`
(`shared/credentials.ts`), the same function the event socket uses and the same
credential a clone presents, answered before the bucket is touched. On a
credentialed deployment a request with no credential is `401` with
`www-authenticate: Basic realm="walgit"`, so a browser prompts. `cache-control`
is `public, max-age=60` only where reads take no credential, `private, no-store`
otherwise, and `no-store` on every 401. A per-repository Reader List is *not*
this route's gate — read gating requires `WALGIT_PUBLIC`
([ADR-0026](docs/adr/0026-a-name-can-refuse-a-stranger-reading.md)),
so on a public deployment a Private name is listed and marked Private while its
contents stay refused where they always were.

### A repository page

`/<name>` is the default branch's tree with the repository's refs, and
`/<name>/tree/<ref>/<path>` is any directory at any ref. Unlike the list these
cannot be answered off the log — a tree is git objects and the Index holds none
— so the edge asks the container's `GET /_walgit/browse?repo=&op=refs|tree&ref=`
and renders what comes back (`shared/browse.ts`). One round trip per page:
`op=tree` carries the ref list with it.

The container answers it **beside the Provenance Read and gated identically**:
the deployment credential, then the Read Challenge on a Private name
([ADR-0026](docs/adr/0026-a-name-can-refuse-a-stranger-reading.md)),
so a browse gate is never a second authorization model. The Private gate is
asked *before* the Index, or the 404 a missing name produces would be an oracle
for which Private names a deployment holds; an Index that cannot be read is
treated as locked, exactly as a clone's is.

Four rules make the read safe and the answer honest:

- **A browse never creates a repository.** The Index is loaded first and a name
  the log has no Index for is `404` — only then `ensureRepo` and `syncRepo`, so
  the Cache is reconciled against the Index exactly as a clone's is and a cold
  repository Materializes while the request waits.
- **A ref is an Index key or a full oid, and nothing else.** `refs/heads/` and
  `refs/tags/` may be left off; `HEAD`, an abbreviated oid and `main^{}` are
  not refs. A branch name may contain slashes, so the URL remainder after
  `/tree/` is split by **longest ref prefix** against the Index — `feature/x`
  resolves, and the segments after it are the path.
- **A path rejects `..` and a leading `-`.** Defence in depth beside
  `src/git.ts`'s own fences, which is what actually keeps an untrusted segment
  from becoming a git option.
- **The default branch is `main`, else `master`, else the first branch by
  name** — computed from the Index and never from the Cache's `HEAD`, which is
  whatever `init` left on a node that has just Materialized.

`ls-tree` is one level and never recursive: clicking into a directory is another
request, which is what pagination looks like when the tree is the index.
Symlinks render their target, gitlinks as `submodule @ <sha>`, and
`refs/walgit/*` is listed and browsable. The page carries the same `noindex` and
cache-control rules as the list and a CSP that permits no script at all — there
is none on it — and states `expires in N hours` (days, from two days up) from the Index where the
deployment sets a retention window. A **README** at the tree root rides with the
listing: the first of `README`, `README.md`, `README.txt` (case-insensitive, in
that order), shown as escaped text under the tree. There is no markdown renderer
and no sanitiser walgit owns, and pushed markup becoming markup on walgit's own
origin is precisely what this view must never do.

### A file, its bytes, and the history

`/<name>/blob/<ref>/<path>` is one file, `/<name>/raw/<ref>/<path>` is its bytes
and `/<name>/commits/<ref>` is the history — the same run-together remainder, the
same longest-prefix split, the same gate.

- **Blob** (`op=blob`). The size is asked of git's object header **before** the
  content is read, so a file over **1 MiB** never reaches the container's
  memory; the page then offers only the raw link. Under the cap the bytes are
  read and sniffed: a **NUL byte** anywhere in them means binary, which shows a
  size and a raw link rather than a guess at text. Otherwise the file is one
  escaped, line-numbered row per line.
- **Raw** (`op=raw`). No cap — a download is what a file too big to render is
  for — and **the type comes from the content, never from the extension**. Text
  is `text/plain; charset=utf-8` with `X-Content-Type-Options: nosniff`;
  anything else is `application/octet-stream` as an `attachment`. This is the
  one rule the whole web view rests on: a repository holds whatever was pushed
  to it, walgit serves it from the same origin as every other walgit page, and a
  pushed `index.html` returned as HTML would be stored XSS against the
  deployment. It is `text/plain`.
- **Commit log** (`op=log`). `git log -n 50` per page, with `?before=<full oid>`
  as the cursor — the last commit the previous page *showed*, so a page is built
  only from commits a reader has been given, and the container drops it from the
  next page rather than repeating a row. A cursor that is not a full oid is
  `400` (`invalid`), before git is asked anything: unlike a ref or a path it is
  not a thing that might have existed.

Both bounds — one tree level, fifty commits — are bounds on work done on the
request path in the one container that is also serving pushes. A reader who
wants the whole history clones it, which is what walgit is.

### Comparing two refs

`GET /_walgit/browse?repo=<name>&op=compare&base=<ref>&head=<ref>` is a review of
a branch without a checkout: the head **against its merge base with the base**
(three-dot, as code review reads it), so whatever the base gained after the
branch was cut is not in the answer. Both refs resolve the way every browse ref
does — an Index key, `refs/heads/` or `refs/tags/` optional, or a full oid. It
answers JSON:

```json
{
  "repo": "my-thing",
  "base": { "ref": "refs/heads/main", "oid": "…" },
  "head": { "ref": "refs/heads/feature/x", "oid": "…" },
  "mergeBase": "…",
  "files": [
    { "path": "src/new.ts", "previousPath": "src/old.ts", "status": "renamed", "additions": 2, "deletions": 1, "binary": false }
  ],
  "totals": { "files": 1, "additions": 2, "deletions": 1 },
  "truncated": false,
  "diff": "diff --git a/src/old.ts b/src/new.ts\n…"
}
```

alongside the ref list every browse answer carries. `status` is `added`,
`modified`, `deleted` or `renamed` (`git diff -M`; a type change is
`modified`), and a binary file has `binary: true` with zero counts.
`?format=diff`, or an `Accept` preferring `text/x-diff` or `text/plain` to
`application/json` by q-value, answers the unified diff alone as `text/plain` with
`X-Walgit-Truncated` and `X-Walgit-Merge-Base` headers.

- **Bounded.** At most **300 files** are listed and diffed, and at most
  **1 MiB** of diff is carried, cut on a line boundary — the byte cap is
  enforced on git's output as it is read, so a huge diff is stopped in the
  subprocess rather than buffered. Hitting either sets `truncated: true`;
  `totals` still counts every changed file.
  Every git command of one compare also runs under a shared **10-second**
  budget; a comparison that needs longer, or whose summary alone runs past
  16 MiB, is `503` (`unavailable`) rather than a partial answer; compare it in
  a clone. git runs without blocking the process that serves pushes, and the
  work is gated: at most **6** compares are computed at once
  (`WALGIT_MAX_CONCURRENT_COMPARES`), and at most **2** for one tenant (the
  token's `sub`) or, with none, one address
  (`WALGIT_MAX_CONCURRENT_COMPARES_PER_SOURCE`). Past that the answer is `429`
  with `Retry-After: 2`; nothing queues. The total is more than twice the
  share on purpose, so two busy tenants cannot hold every slot; keep that room
  when lowering either. A client that disconnects stops its compare and frees
  its slot at once. A client that shows the same
  comparison repeatedly should keep the answer, keyed by the two commits it
  names (`base.oid`, `head.oid`), rather than ask again.
  When the file cap is hit, only the listed files' sections are kept in the
  diff.
- **Refusals.** An unknown ref, or an oid the Cache does not hold, is `404`; a
  request naming no `base` or no `head`, or two refs sharing no history (there
  is no merge base), is `400`. `base.oid` and `head.oid` are the commits
  compared, so an annotated tag reports the commit it names.
- **Gated as a browse.** It is one more `op` of the browse endpoint, so it
  exists only with `WALGIT_WEB` on, never creates a name, and is read under the
  same deployment credential, Read Challenge and Scoped Token rules: a `read`
  or `write` token for the repository may compare, another repository's token
  is `403`, and a public deployment answers it with no credential at all.

### Checking whether a branch merges

`GET /_walgit/browse?repo=<name>&op=mergeable&base=<commit>&head=<commit>` asks
whether `head` would merge cleanly into `base` (the question a review screen
wants answered before anyone presses Merge) and **writes nothing**: no ref
moves, no object is added to the repository, nothing is pushed. It is the
squash merge's own test (`merge-base`, then `git merge-tree --write-tree`)
stopped before a commit is built, run in a throwaway repository that borrows
the Cache's objects and is deleted with everything `merge-tree` wrote into it.

`base` and `head` are **full commit ids**, not ref names: a client stores the
answer against the exact pair it asked about, and a branch read here could
already have moved since the client read it. It answers JSON, alongside the ref
list every browse answer carries:

```json
{
  "repo": "my-thing",
  "result": "conflict",
  "paths": ["src/app.ts"],
  "truncated": false,
  "upToDate": false,
  "base": "…",
  "head": "…",
  "mergeBase": "…"
}
```

`result` is `clean` or `conflict`; `paths` lists the conflicted files (empty
when clean, at most **300**, with `truncated` set past that) and never carries
a conflict marker. `base` and `head` are the commits merged, peeled, so an
annotated tag's id reports the commit it names.

It answers for a **squash** merge, the host merge that can conflict. `clean`
says the three-way merge has no conflict; `upToDate: true` adds that `base`
already holds `head`, so `/_walgit/merge` would answer `up-to-date` and move
nothing. A fast-forward can still be refused as not one after a `clean`
answer; the check does not model it.

- **Bounded as a compare, by the compare's gate.** The check takes a slot in
  the same in-flight gate a compare does (by default at most **6** at once
  and **2** per tenant or address, `WALGIT_MAX_CONCURRENT_COMPARES` and
  `WALGIT_MAX_CONCURRENT_COMPARES_PER_SOURCE`; `429` with `Retry-After: 2`
  past that, nothing queued), and every git command of one check shares the
  same **10-second** budget; past it the answer is `503` (`unavailable`), and
  the merge is one to check in a clone. A client that disconnects stops the
  check and frees its slot at once.
- **Not a push.** Unlike `/_walgit/merge` it is **not** counted against the
  per-source push window (`WALGIT_MAX_PUSHES_PER_SOURCE`): nothing is pushed,
  and re-checking every open branch after a push to main must not spend the
  pushes of whoever made it.
- **Refusals.** A `base` or `head` that is missing or is not a full commit id
  is `400`; a commit the Cache does not hold is `404`; two commits sharing no
  history are `400`; a store or disk fault is `503`.
- **Gated as a browse.** It exists only with `WALGIT_WEB` on, never creates a
  name, and is read under the same deployment credential, Read Challenge and
  Scoped Token rules: a `read` or `write` token for the repository may ask,
  another repository's token is `403`, and the deployment credential may ask
  about any repository.

### Downloading a commit as a tarball

`GET /_walgit/browse?repo=<name>&op=archive&ref=<ref>` answers one commit's
tree as a gzipped tarball (`git archive --format=tar.gz`), for a builder that
needs a project's source and must not hold a git credential: the caller
downloads it once with a short `read` token and hands the bytes on. There is
**no wrapper folder**: every entry is the repository-relative path, as a
checkout lays it out (unlike GitHub's `<owner>-<repo>-<sha>/`). `ref` resolves
the way every browse ref does (an Index key, `refs/heads/` or `refs/tags/`
optional, or a full oid) and is peeled to its commit, which the answer names in
`X-Walgit-Commit`. The body is `application/gzip` with a `Content-Length` and
`Cache-Control: no-store`.

- **Bounded.** The archive is built in full before the first byte is answered,
  so an oversized one is refused with a status instead of a body that stops
  half way: past **`WALGIT_MAX_ARCHIVE_BYTES`** of gzip (default **150 MiB**)
  the answer is `413` (`size-cap`), and the repository is one to clone. Its
  git commands share a **60-second** budget; past it, or when `git archive`
  itself fails, the answer is `503`, to retry. At most **3** archives are built
  at once (`WALGIT_MAX_CONCURRENT_ARCHIVES`), and at most **1** for one tenant
  (the token's `sub`) or, with none, one address
  (`WALGIT_MAX_CONCURRENT_ARCHIVES_PER_SOURCE`); past that the answer is `429`
  with `Retry-After: 5`. Lower than the compare's gate because each one is held
  in memory up to the cap (three at 150 MiB is 450 MiB): size the three
  settings together against the container's memory, and keep the total above
  twice the share so two tenants cannot hold every slot. A client that
  disconnects stops its archive and frees its slot at once.
- **Refusals.** A request naming no `ref` is `400`; an unknown ref, or an oid
  the Cache does not hold, is `404`.
- **A tree that would unpack outside its folder is refused, not archived.**
  walgit does not fsck what is pushed, so a commit can hold a tree no checkout
  would produce. One that holds a symbolic link and also an entry beneath that
  link's path (`a` as a link, and `a/passwd`) would unpack, with an extractor
  that follows links, by writing through the link to wherever it points; the
  answer is `422` (`invalid`) naming both paths, and nothing is archived. A
  second entry under the link's own name is refused the same way. Names are
  compared as a disk that ignores case and Unicode form would see them, since
  the archive cannot know where it will be unpacked: a link `A` beside
  `a/passwd`, or a composed `é` beside a decomposed one, are one name on the
  disk most Macs use, and are refused too (so a tree that keeps a link and
  another entry apart only by case cannot be downloaded this way; clone it). So
  is a tree with a path git will not carry (a `..`, `.`, empty or `.git`
  component, or any path `git archive` itself refuses). These are about the
  commit, so a retry gets the same answer. A symbolic link with nothing
  beneath it is archived as it is stored, whatever it points at, the outside
  of the tree included: unpack with a tool that does not follow links out of
  the folder, as you would for any tarball you did not make.
- **Gated as a browse.** It exists only with `WALGIT_WEB` on, never creates a
  name, and is read under the same deployment credential, Read Challenge and
  Scoped Token rules: a `read` or `write` token for the repository may download
  it, another repository's token is `403`.

### Merging a branch on the host

With **`WALGIT_MERGE=1`** (off by default; [ADR-0022](docs/adr/0022-a-host-merge-is-a-push-the-host-makes-where-a-deployment-opts-in.md)),
a client with no checkout can ship what it just reviewed with a compare:

```sh
curl -X POST "https://$HOST/_walgit/merge?repo=my-thing" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"source":"feature/x","target":"main","method":"squash",
       "expected":"<the commit main is at>",
       "message":"Land feature/x","author":{"name":"Ada Example","email":"ada@example.com"}}'
```

- **`method`** is `fast-forward` (the target moves to the source; refused when
  it is not one) or `squash` (one new commit whose only parent is the target and
  whose tree is git's three-way merge, authored and committed by `author`).
  `message` and `author` are required for a squash and ignored otherwise.
- **`expected` is required** — the full commit id the target stands at, as the
  review saw it. It is a **compare-and-swap**: if the target has moved, the
  answer is `409` with `"error": "stale"` and the `actual` commit, and nothing
  is written. Of two merges racing for one target exactly one lands; the other
  is `409` (`stale`, or `contended` when it lost to a write still in flight).
- **A retry is safe.** A caller whose reply was lost sends the same request
  again, with the `expected` it always had. If that merge is what the target
  now stands at, the answer is the first one again, `200`, with
  `"already": true` and nothing written: a fast-forward is recognised by the
  target standing at the source's commit, a squash by a tip whose only parent
  is `expected` and whose message carries this source's `Merged-from`
  trailer. Once anything else has moved the target, the retry is the honest
  `409` `stale`.
- **A squash commit says what was merged, and who asked only if you turn that
  on.** The host appends a trailer to `message`: `Merged-from: <the source
  commit>`. With **`WALGIT_MERGE_REQUESTED_BY=1`** it appends a second,
  `Requested-by: <the token's sub, or what names the credential>`: the author
  line is the request's claim, `Requested-by` is the credential the host
  verified. That is off by default because it writes the token's `sub` into
  the commit message, where it stays for the life of the history and is read
  by everyone who can read the repository, a public one included; turn it on
  only if `sub` is an identifier you are content to publish (an account id,
  not a person's email). Trailers the message already ends with stay
  trailers. Neither trailer is proof of anything: anyone who may push to the
  target can write a commit carrying the same lines, so read them as the
  host's note on its own merges, not as provenance (a signed push is that).
- **A merge is a push.** The host builds the result in a scratch repository
  and pushes it into its own Cache, so every rule a push meets applies — the
  size caps, `WALGIT_APPEND_ONLY`, [protected branches](#protected-branches),
  the Index compare-and-swap that publishes it
  — and the move is announced to Watchers and the push webhook like any push.
  A refusal by one of those rules is `422` (`refused`) in the rule's own words,
  except a protected target, which is `403` (`protected`) before any work is
  done; a push that failed for any other reason (a store outage) is `503`
  (`unavailable`), so retry it.
- **Bounded.** Building the merge (merge base, ancestry, a squash's three-way
  merge) has **20 seconds**; past that it is `503` (`too-large`) — merge it in
  a clone. The push that publishes it has **two minutes**; past that it is
  `503` (`unavailable`) and may still land, so read the target before
  retrying. A merge is **counted as one push** against the per-source window
  (`WALGIT_MAX_PUSHES_PER_SOURCE`, below), `429` (`rate-limited`) once spent.
- **Answers.** `200` with `{ repo, method, source: { ref, oid }, target: { ref,
  previous, oid }, commit, files, totals, truncated }` — the compare's file
  summary of the target before and after, with no diff text (`files` and
  `totals` are `null`, `truncated` true, when it could not be computed in time;
  the merge still stands). Every refusal is JSON with an `error` naming it. `409`
  `not-fast-forward`, `409` `up-to-date` (the target already holds the source),
  `409` `conflict` with `conflicts: [paths]` — **never conflict markers**;
  resolve those in a clone — `400` for a malformed body or two refs with no
  history in common, `404` for a name or a ref the Index does not hold.
- **A Signer List refuses it.** On a claimed name a ref moves only by a push a
  listed key signed, and the host has no key: the merge is `403` (`signed`),
  before any work is done. Merge in a clone and push it signed.
- **Who may merge is who may push**: a `write` scoped token for the repository
  or the deployment credential. A `read` token is `403`, another repository's
  token `403`, none `401` (on a public deployment, anyone, as anyone may push).
  The exception is a [protected target](#protected-branches): there it takes a
  token that says `move_protected` or the deployment credential, and an
  anonymous request is refused like an ordinary token.
  A squash's author is the request's word: nothing records which credential
  asked for the merge.
- **Squash and Proposals.** A Proposal is Merged when its tip is an ancestor of
  its target (ADR-0018), so a squash-merged Proposal does **not** read as
  Merged. Fast-forward it if it should.

With `WALGIT_MERGE` unset, `/_walgit/merge` is a `404` and nothing else changes.
It is independent of `WALGIT_WEB`: a merge is a write, not a browse. The flag is
on `CONTAINER_ENV`, so the deploy that first sets it replaces the running
container once.

`WALGIT_WEB` is on `CONTAINER_ENV`, which is what makes the browse endpoint
above possible at all: `caps.web` is read on both sides — at the edge to claim
the routes, in the container to decide whether `/_walgit/browse` exists — and a
capability the container was never told about would be one only the edge could
enforce. The cost is
the one that list buys everywhere else: **the deploy that first sets it changes
the environment fingerprint, so the Durable Object replaces the running
container once** on the next request (`reconcileEnv`, above).

What a browse COSTS, stated plainly: the list at `/repos` wakes nothing, and
every other page wakes the container exactly as a clone does — a tree, a file
and a log are git objects, only the Cache holds those, and a cold repository
Materializes first. A deployment running one always-warm instance serves browses
out of the same queue as pushes.

`/robots.txt`, `/favicon.ico`, `/llms.txt` and `/agentgit-og.png` are
short-circuited at the edge ahead of this route and of the repository pages that
will sit under it. The collision argument the other edge paths carry holds here
too and is worth stating in the other direction: a repository named `repos`,
`robots.txt` or `favicon.ico` keeps its clone URL — `/<name>.git/…` — and loses
only its bare browse URL.

## Deployment

Through the `cloudflare` module, never by hand — `zbc apply <env>`. The Worker
(`worker/index.ts`) is a thin proxy in front of a Container running this
package's Dockerfile under the **`durable_object` scheduling policy**: the
Durable Object `WalgitDurableContainer` (`worker/durable-container.ts`) starts,
proxies to, snapshots and stops it through `ctx.container` directly — once
`WALGIT_CONTAINER_POLICY=durable_object` routes to it. Unset, the Worker still
routes to the `default`-policy `WalgitContainer`; the move between the two is
below. `wrangler
deploy` builds the image, so Docker must be running at apply time, the account
must be on a Workers Paid plan with Containers enabled, and wrangler must be
4.147 or later (the policy is not in the schema of older ones).

There are **no container rollouts** under this policy, so
`immediateContainerRollout` does nothing for this container. A deploy that
builds a new image changes only the digest-pinned reference
`ctx.container.images.walgit` returns, and the Durable Object folds that
reference into the fingerprint it already keeps for the environment
(`bootFingerprint`, below) — so a new image, like a changed variable, replaces
the running container on the first request after the deploy.

**Lifecycle.** The first request after a sleep starts the container — from the
last snapshot when snapshots are on and it qualifies, from the image otherwise
— at `standard-1` (`CONTAINER_INSTANCE`, `shared/container-lifecycle.ts`, says
why that size), and waits for `/_walgit/health` on port 8080 to answer before
proxying. One start per request, inside 15 s: a start that fails, fails that
request in seconds and the next request tries again. Its response
is stamped cold for the telemetry. A bodiless read that lands on a container
that just exited is retried once. `WALGIT_SLEEP_AFTER` after the last request
**finished** — never while a clone streams or a push uploads — an alarm wakes
the object, snapshots the disk, SIGTERMs the process (which drains and exits)
and kills it after 15 s if it has not. With the container stopped the object
holds no alarm and nothing else keeps it awake.

**Snapshots** (`WALGIT_SNAPSHOTS=1`, off unless set, edge-only). The idle stop
snapshots the container's root filesystem, and the next start restores it, so a
wake re-syncs the Cache against the log instead of rebuilding every repository
it serves from nothing — the larger half of a cold start. Safe because the
Cache is reconciled against `index.json` on every access: a restored disk can
be any amount behind and only costs a bigger first sync, never a stale ref. A
snapshot is restored only if it was taken from the image this deploy starts,
against this deployment's log, within the platform's 30-day retention and under
4 GB; anything else, or a restore that does not come up, is a fresh start. The
process clears the per-process residue a restored disk can carry — a dead
push's hand-off record, a materialize lock — before it opens its port
(`src/boot-residue.ts`). Snapshots are a public-beta platform feature; turning
the variable off restarts nothing and makes every start cold again.

**Moving an existing deployment onto this policy.** A container application's
scheduling policy cannot be changed, so the `durable_object` application is a
new one beside the `default`-policy one `WalgitContainer` runs in, and
`wrangler.jsonc` carries both, each behind its own binding (`WALGIT_CONTAINER`,
`WALGIT_DURABLE_CONTAINER`). `WALGIT_CONTAINER_POLICY` picks which one the
Worker routes to; unset is the old one. It takes three phases, because
`wrangler deploy` puts the new Worker live **before** it creates the new
container application — after rolling the old one, so a rollout that throws
leaves the new application uncreated — and a Worker that routed to it in that
gap would fail every git request.

1. **Phase 1 — create it, route nothing to it.** Deploy this package with
   `WALGIT_CONTAINER_POLICY` unset: the `v3` migration, the
   `WalgitDurableContainer` class and binding, and the `durable_object`
   container entry arrive, and traffic stays on `WalgitContainer`. Then confirm
   the application exists: `wrangler containers list` shows a `durable_object`
   application for `WalgitDurableContainer`. If it does not (the deploy failed
   after the Worker went live), run the deploy again — nothing routes to it yet,
   so nothing is broken in the meantime.
2. **Phase 2 — move the traffic.** Add
   `{ name: 'WALGIT_CONTAINER_POLICY', value: 'durable_object' }` to the
   instance's `workerVars` and deploy. The next request starts a container in
   the new application; the old instance idles out on its own. **Rolling back**
   is the same deploy with that var removed — a forward deploy. `wrangler
   rollback` will not do it: it refuses to cross the `v3` migration, and the
   migration and the class stay whichever way traffic points.
3. **Phase 3 — retire the old application**, once no rollback will be wanted. This
   template ships already past it (agentgit.co did all three on 2026-10-03), so a
   deployment still on `WalgitContainer` takes phases 1 and 2 from the release that
   carried both bindings before taking this one. For the record, phase 3 was:
   delete the `WalgitContainer` entry from `containers` and the
   `WALGIT_CONTAINER` binding from `wrangler.jsonc`, drop
   `immediateContainerRollout` from the instance, and deploy (keep
   `WALGIT_CONTAINER_POLICY` set — with no old binding, an unset switch has
   nothing to route to). Then `wrangler containers list`, find
   `walgit-walgitcontainer`, and `wrangler containers delete <id>` — removing the
   entry does **not** delete the application or its instances. Later still,
   delete the `WalgitContainer` class (and `@cloudflare/containers` with it) and
   add a `{ "tag": "v4", "deleted_classes": ["WalgitContainer"] }` migration,
   which deletes the old namespace's storage — only a fingerprint.

Until phase 3, both `containers` entries build `./Dockerfile`, so every deploy
builds and pushes the image twice.

The container reads its configuration from environment variables the **Worker**
forwards (`CONTAINER_ENV` in `shared/container-env.ts`): `wrangler secret put`
reaches the Worker and stops there, so a secret that is not in that list never
arrives.

It reads them **once, at container start** — a running process's environment
cannot be changed, so re-reading `process.env` per request would return the same
value. So the Durable Object fingerprints the environment it would boot with,
together with the image reference, keeps that fingerprint in its own storage,
and destroys the running container the first time the two differ
(`reconcileEnv`, `bootFingerprint`). Changing a forwarded variable therefore costs one container
restart on the first request after the deploy, and takes effect immediately —
where previously the Worker picked it up and the container kept the old value
for as long as traffic kept it awake.

Secrets the app needs (in the environment's `secrets.yaml`, wired as the
cloudflare instance's `workerSecrets`):

- `WALGIT_HTTP_TOKENS` — comma-separated bearer tokens (comma-separated so a
  credential can be rotated without a window where neither works).
- `WALGIT_TOKEN_PUBLIC_KEYS` — optional: comma-separated Ed25519 public keys
  (base64url, 32 raw bytes) that verify [scoped tokens](#scoped-tokens). Public
  keys, so not strictly a secret; off unless set.
- `WALGIT_S3_ENDPOINT`, `WALGIT_S3_BUCKET`, `WALGIT_S3_ACCESS_KEY_ID`,
  `WALGIT_S3_SECRET_ACCESS_KEY` — the write-ahead log's home (the `r2` module
  instance and its S3-API credentials). Without them the host serves reads from
  its local cache and **refuses every push**. `WALGIT_STORE_DIR` substitutes a
  local directory for the bucket, which is for development and tests only.

Optional instance configuration (plain env, not secrets): `WALGIT_APPEND_ONLY`,
`WALGIT_MAX_PUSH_BYTES`, `WALGIT_MAX_REPO_BYTES`,
`WALGIT_MAX_NEW_REPOS_PER_SOURCE`, `WALGIT_MAX_PUSHES_PER_SOURCE`,
`WALGIT_MAX_PUSH_BYTES_PER_SOURCE`, `WALGIT_RATE_WINDOW_SECONDS`,
`WALGIT_RETENTION_HOURS`, `WALGIT_CLAIMED_RETENTION_HOURS`,
`WALGIT_PUBLIC`, `WALGIT_SIGNER_LISTS`, `WALGIT_WEB` (the web view above),
`WALGIT_MERGE` (host merges, above), `WALGIT_MERGE_REQUESTED_BY` (naming who
asked in a squash commit, above), `WALGIT_ADMIN` (the admin routes, above),
`WALGIT_PROTECTED_BRANCHES` ([protected branches](#protected-branches), below),
`WALGIT_ADMITTED_KEYS` (the keys a private server admits, below):
each unset means the behaviour is off
and `GET /` does not claim it. `WALGIT_EVENTS_URL` and `WALGIT_EVENTS_TOKEN` (a
secret) turn on the ref-event stream below, `WALGIT_WEBHOOK_URL` and
`WALGIT_WEBHOOK_SECRET` (a secret) turn on the push webhook below,
`WALGIT_PUSH_CERT_SEED` (a secret)
turns on signed pushes, and `WALGIT_PRIVATE_REPOS` (a secret) turns on read
gating.

Limits that have a default, where unset means the default and not "off":
`WALGIT_MAX_CONCURRENT_COMPARES` (6) and
`WALGIT_MAX_CONCURRENT_COMPARES_PER_SOURCE` (2), the compare gate above;
`WALGIT_TOKEN_MAX_LIFETIME_SECONDS` (2592000, 30 days), the longest a scoped
token may be good for; `WALGIT_WEBHOOK_BUDGET_SECONDS` (300), how long one
push's webhook deliveries may take together; `WALGIT_CACHE_MIN_FREE_BYTES`
(1 GiB) and `WALGIT_CACHE_MIN_IDLE_SECONDS` (600), the disk cache's floor and
idle time above; `WALGIT_EDGE_BODY_LIMIT_BYTES` (100000000), the request-body
limit in front of the deployment; `WALGIT_MAX_EVENT_SOCKETS` (1000) and
`WALGIT_MAX_EVENT_SOCKETS_PER_SOURCE` (25), the event sockets below;
`WALGIT_MAX_ARCHIVE_BYTES` (157286400), `WALGIT_MAX_CONCURRENT_ARCHIVES` (3)
and `WALGIT_MAX_CONCURRENT_ARCHIVES_PER_SOURCE` (1), the tarball download.

**Set `WALGIT_MAX_PUSH_BYTES` under the request-body limit in front of you.**
With no cap walgit accepts whatever it is sent, so a push larger than the
edge's limit (100 MB on Cloudflare's Free and Pro plans) is refused there,
after the whole upload, and a client reads the closed connection as a dropped
network. 94371840 (90 MiB) fits under 100 MB with room for the ref commands.
The server says so at boot when the cap is unset or within a MiB of the
limit; on another plan or behind another proxy, name its limit with
`WALGIT_EDGE_BODY_LIMIT_BYTES` and the check uses that.

`WALGIT_OPERATOR` and `WALGIT_CONTACT` name **who runs this deployment** and
where to write about it — a takedown, an abuse report, anything else. They are
the one pair here that is not a capability: nothing enforces them and the push
path never sees them, so unlike everything else above they are **edge-only** and
deliberately absent from `CONTAINER_ENV` — editing one costs no container
restart. Set either, both or neither; with neither set the landing page and
`/llms.txt` carry no operator block at all, rather than a placeholder address
nobody reads (`operatorFrom`, `shared/operator.ts`). A contact that is an email
address or an `https://` URL is rendered as a link on the page; anything else is
rendered as text.

`WALGIT_POSTHOG_KEY` turns on **browser analytics** on the landing page, and
`WALGIT_POSTHOG_HOST` says where to send them (PostHog Cloud US unless set —
usually set to a reverse proxy on the deployment's own name, with
`WALGIT_POSTHOG_UI_HOST` naming the PostHog region the project lives in).
Edge-only for the same reason as the operator pair: the container renders
nothing a browser runs. The edge telemetry above already counts page views and
records nothing about who made them; this is for the questions it cannot
answer — referrer, scroll depth, return visits — once traffic is real. The
snippet creates no profile for an anonymous reader; session replay follows
the PostHog project's own setting. Unset, the page carries no script at all (`analyticsFrom`,
`shared/analytics.ts`).

`WALGIT_SLEEP_AFTER` is how long the container idles before it stops — `20m`
unless set, as a number and one unit (`90s`, `5m`, `1h`; anything else is
ignored). Every request that reaches the container buys that much container
time, so on a quiet deployment it is most of the bill; shorter trades that for
cold starts, which `WALGIT_SNAPSHOTS` makes cheaper. The Durable Object in front
of it sleeps in between and wakes once to stop it. Edge-only, so changing it
restarts nothing (`shared/sleep-after.ts`).

For the three boolean flags — `WALGIT_APPEND_ONLY`, `WALGIT_PUBLIC` and
`WALGIT_SIGNER_LISTS` — **on means `1` or `true`, and nothing else**
(`flagEnabled`, `shared/policy.ts`). An unrecognised value (`yes`, `on`, `TRUE`)
reads as off, which for `WALGIT_PUBLIC` means a token-gated host. The others are
not booleans: the three size and retention limits are read as positive numbers
and the rest are values in their own right, unset meaning the behaviour is off.

All of them are read in one place — `capabilitiesFrom`
(`shared/capabilities.ts`) — which is what the three agent-facing documents are
rendered from and what every decision about whether a credential is required
reads. So `GET /` and `/llms.txt` cannot claim public access the front door does
not grant, or the reverse.

`WALGIT_SIGNER_LISTS=1` lets a repository name the keys allowed to push to it
(docs/adr/0012): a commit on `refs/walgit/signers` whose
tree holds a `signers` file, one `SHA256:…` fingerprint per line. While a
repository has one, a push not signed by a listed key is **refused** — and the
list that judges a push is the one that stood before it, so a push moving the
list and a branch together installs a list that applies from the next push. A
repository with no list refuses nothing, which is every repository until someone
writes one; pushing a list that is empty or that walgit cannot read is refused
on any repository, claimed or not. Reads are gated by none of this — closing
them is a second file and a second variable, `WALGIT_PRIVATE_REPOS` below.

**Turn it on beside `WALGIT_PUSH_CERT_SEED`, never without it.** The seed is
what makes `git-receive-pack` advertise certificates at all, so with no seed
every push to a repository holding a list is refused as unsigned and no client
can sign its way out — that repository is unpushable until the seed is set.
Turn the flag on *before* anyone writes a list, too: the copy of the list the
refusal reads out of `index.json` is maintained only while the flag is on, so a
list pushed while it was off is not enforced until its ref is pushed again.

There is no recovery path for a lost key, and none is planned. List two keys.

`WALGIT_PRIVATE_REPOS` lets a claimed repository refuse a stranger **reading**
it (docs/adr/0026). It is a seed rather than a flag — the
Read Challenge's nonce is an HMAC of it — so any non-blank value turns it on,
the way `WALGIT_PUSH_CERT_SEED` does. A repository whose `refs/walgit/signers`
tree also holds a `readers` file is **Private**: every clone, fetch, provenance
read and event subscription is refused unless the reader signs the current nonce
with a key that file names, or with one of the repository's Signers. An empty
`readers` file is valid and means *only the Signers read*; no file at all — every
repository until someone writes one — is world-readable exactly as before.

**It requires `WALGIT_SIGNER_LISTS`, and the container refuses to boot without
it** (and without an object store, which is where the Reader List is read from):
a Reader List on a name anyone may push to protects nothing, because the next
stranger can rewrite it. It deliberately does not ride the signer-list flag —
turning on ownership must not acquire read gating as a side effect.

**On its own it also requires `WALGIT_PUBLIC`** (a private server has
`WALGIT_ADMITTED_KEYS`, below), and this one is a transport limit rather
than a policy: the Read Challenge is presented as Basic auth, in the one
`authorization` header a credentialed deployment's token already occupies, and
the token gate is answered first. On a deployment that asks for a token, nobody
can present a signature — so a Private repository there is unreadable by
everyone, its owner included. Do not configure that combination. The documents
already refuse to describe it (`namesCanBePrivate` is false), but the read gate
itself is still wired from the seed, so the container will gate reads nothing
can open.

`namesCanBePrivate` (`shared/capabilities.ts`) is therefore the seed AND
`namesCanBeClaimed` AND `publicAccess`, and it is the one field `/llms.txt` and
the landing page render every Private sentence from. With it false, no document
mentions readers, privacy or the credential helper.

### Keys on a private server

`WALGIT_ADMITTED_KEYS` names the keys a server that asks for a credential lets
in (docs/adr/0032): `SHA256:…` fingerprints, separated by commas or
whitespace. A request with no token and the signature the credential helper
sends, made by one of those keys, **reads** (clone, fetch, provenance, browse,
Proposals) a repository only where its Signer List or Reader List names that
key, and **pushes** as below. Anywhere else it is 403, in the same words whether
the name exists or not. It does not merge, use the admin routes, the repository
list, MCP or the event stream. Everyone else gets the usual 401. Once per
machine, with `@zabaca/agentgit` installed:

```sh
git config --global --replace-all credential.https://<host>.helper ''
git config --global --add credential.https://<host>.helper '!agentgit credential'
```

**Push.** A key pushes to a repository whose Signer List names it, with `git push
--signed=yes` and the same key it came in with (`gpg.format ssh` and
`user.signingkey`, which the helper reads too). Unsigned, or signed by another
key, it is refused before anything is uploaded. A key that is only a reader
pushes nothing but Proposals, where the server takes them. A repository without
a list, or whose list does not name the key, refuses it already where git asks
for the refs.

**Claim.** A key makes a repository by pushing to a name nobody has. That signed
push also writes `refs/walgit/signers` with a list naming the key:

```sh
# in your repository, with what you want on main committed
blob=$(ssh-keygen -lf ~/.ssh/id_ed25519.pub | awk '{print $2}' | git hash-object -w --stdin)
tree=$(printf '100644 blob %s\tsigners\n' "$blob" | git mktree)
list=$(git commit-tree "$tree" -m claim)
git push --atomic --signed=yes https://<host>/<name>.git HEAD:refs/heads/main "$list":refs/walgit/signers
```

**Hand over.** The admin token does on a claimed repository all it does on one
without a list, so it gives an existing repository to a key, and takes it back,
by pushing a new commit on `refs/walgit/signers`, unsigned.

With the setting, **a token is judged by its own grant and not by the lists**:
the admin token reads and pushes every repository, and a one-repository token
its own, also one with a Reader List. A one-repository write token pushes
branches and tags unsigned where there is a Signer List; the list itself it
changes only by a push a listed key signed.

It needs `WALGIT_SIGNER_LISTS`, `WALGIT_PUSH_CERT_SEED`, `WALGIT_PRIVATE_REPOS`
and the object store. With one missing nobody is let in by a key and the server
says at start which; an entry that is no fingerprint lets nobody in and is said
too. Neither stops the server, and tokens go on. On a public server the setting
changes nothing.

Readers need no account and no token: `@zabaca/agentgit` ships a credential
helper, configured once per machine with `agentgit setup` — an empty
`credential.https://<host>.helper` followed by `'!agentgit credential'`, the
empty one clearing any storing helper inherited from the system config, which
would otherwise replay an expired signature — after which git needs nothing
typed. A refused read answers **401 with the challenge** — never 404,
because the name stopped being the secret when ownership landed — and the body
names the helper and the by-hand exchange.

The container sleeps when idle and the next request wakes it — one regime,
median 1.77 s, spread 0.93–6.45 s, and a ten-minute idle measures the same
(measured under the `default` scheduling policy; Cloudflare reports the
`durable_object` policy walgit now runs under as roughly six times faster, not
yet measured here). Its disk is **wiped completely on every restart** unless a
snapshot is restored, which is exactly the assumption the cache-and-log design
was written against, so there is no volume and nothing to mount — and a
snapshot changes how much a wake re-syncs, never whether it does.

Trap worth knowing when tearing one down: `wrangler delete` on the Worker does
**not** delete its container application. That needs a separate
`wrangler containers delete`, or the instances stay live. A deployment that
moved policies has two (see Deployment).

## Append-only refs

`WALGIT_APPEND_ONLY=1` makes every repository on the instance append-only: a
push may create a ref or fast-forward one, and may never delete or rewrite one.
It is **off by default** — a private instance may want force-push — and it is
instance configuration, so turning it on covers repositories that already exist.

It is enforced twice. `receive.denyNonFastForwards` and `receive.denyDeletes`
are set on the bare repo as a backstop that no bug in this code can bypass. The
refusal a client actually reads comes earlier, from `pre-receive`
(`src/append-only.ts`), and that earliness buys the two things git's own message
cannot: the wording — `denying non-fast-forward refs/heads/main` tells an agent
neither what walgit is nor what to do instead — and the object-store write, since
git refuses only _after_ `pre-receive`, by which point the pack for a doomed push
has already been uploaded and left for `findOrphans` to reclaim.

The check is git's own fast-forward test (`merge-base --is-ancestor`) over the
objects sitting in the quarantine. Unrelated history fails it, which is the
intended answer: pushing a fresh repo over an existing name would drop every
commit the branch holds today. The message names the repository, states the
rule, and offers a free name (`<repo>-<8 hex>`) to push to instead — a wave of
agents on near-identical prompts all reach for `test`, and this message is the
first thing walgit ever says to most of them.

## Protected branches

`WALGIT_PROTECTED_BRANCHES` names branches that only some credentials may
create, move, force or delete
([ADR-0031](docs/adr/0031-some-branches-only-some-keys-may-move.md)).
It is **off by default**, and unset nothing changes.

```sh
# <repository>:<branch>, exact names, separated by commas or whitespace
WALGIT_PROTECTED_BRANCHES='my-thing:main,my-thing:release/1.0,other:main'
```

Who may move one:

- the admin token (`WALGIT_HTTP_TOKENS`), and
- a [scoped token](#scoped-tokens) with the claim `"move_protected": true`. Only
  on a `write` token, for the repository it names, and it covers all of that
  repository's protected branches. `walgit token mint ... --mode write
  --move-protected` makes one.

Everyone else, anonymous pushers on a public deployment included, does
everything else as before, on every other branch and tag. A push of several
refs with one protected among them is refused whole, before anything is
uploaded:

```
remote: walgit: refused: "main" is a protected branch of "my-thing", and this credential may not create, move or delete it.
remote: walgit: Nothing in this push was applied. Push a branch of your own instead: git push <remote> HEAD:refs/heads/<your-branch>
```

A [host merge](#merging-a-branch-on-the-host) into a protected branch is held to
the same rule: **403** with `"error": "protected"` for a credential that may not.

**Turning it on.** A server from before this rule ignores the claim, so issue
the keys that need it first and set the variable afterwards. The boot line says
what was read (`protected=my-thing:main`): read it, because a name spelled wrong
protects a branch nobody has. Unsetting the variable turns it off.

**A value that cannot be read protects more than it names**, and says so at
boot. An entry whose repository is readable and whose branch is not
(`my-thing:*`, `my-thing:refs/heads/main`) protects every branch of that
repository. An entry whose repository cannot be read (`main`, `my-thing/main`,
`*:main`) protects every branch of every repository.

What it does not cover: deleting a whole repository (the admin delete route,
`walgit delete`, retention), which no scoped token can do, and refs outside
`refs/heads/`. On a `WALGIT_PUBLIC` deployment git never sends a credential
from a URL, because it is never challenged for one; send it as a header:
`git -c http.extraHeader="Authorization: Bearer $TOKEN" push ...`.

## Per-source limits

`WALGIT_MAX_NEW_REPOS_PER_SOURCE`, `WALGIT_MAX_PUSHES_PER_SOURCE` and
`WALGIT_MAX_PUSH_BYTES_PER_SOURCE` bound what **one source** — a tenant, or
else a client address — may spend in a window; `WALGIT_RATE_WINDOW_SECONDS` is the window and defaults to an hour when
a count is set without one. All three are **unset by default**, and with them
unset nothing about a push changes.

They answer a different question from the size caps above: those bound how big
one thing may be, these bound how much of the host is yours. A hundred 1 MiB
pushes are each individually fine and a hundred new names are each individually
free, and one container serves every repository — so a single visitor filling
the bucket is the queue everybody else is behind.

The verdict is reached in the smart-HTTP handler (`src/http.ts`), which is the
only layer that sees both the **source** — the client IP, from
`cf-connecting-ip`, falling back to `x-forwarded-for`; a request walgit cannot
attribute is not limited — and the repository the push names. It is **spoken**
by `pre-receive` (`src/rate-limit.ts`), which is where a refusal has to come
from to reach the client as a `remote:` reject line: a 4xx on that route is
reported by git as `RPC failed; HTTP …`, which reads as a transport fault and
gets retried. Nothing is written to the object store.

The window lives in the container's memory, so a restart forgives it. That is
the trade: the alternative is a durable write per push to enforce a limit whose
whole purpose is to make a spike cheap, and over-forgiving is the safe
direction. Whether a name is *new* is read from the Index (a repository holding
no ref is one being created); an Index that cannot be read never invents a
creation refusal.

**Per tenant, when a scoped token names one.** A push carrying a verified
[scoped token](#scoped-tokens) with a `sub` claim is counted in a bucket for
that `sub` — across every repository it holds a token for and every address it
pushes from — because hosted agents share cloud addresses, and keying them on
the address would put unrelated tenants in one bucket. A token without `sub`,
no scoped token, and the admin credential (`WALGIT_HTTP_TOKENS`) are all
counted by address, exactly as before. Only a claim the handler has verified is
ever a key, and tenants and addresses are kept in separate key spaces, so a
`sub` of `203.0.113.7` is not that address. The refusal says which it counted:
`one tenant`, counted across its repositories and addresses, or `one client`.

`GET /` and `/llms.txt` state each limit that is on, from the same
`Capabilities` the handler enforces — and say "per tenant" only on a deployment
that verifies scoped tokens.

## Size limits

`WALGIT_MAX_PUSH_BYTES` caps a single push; `WALGIT_MAX_REPO_BYTES` caps what
one repository holds in total. Both are **unset by default** — an instance opts
in, and an instance that does not set them enforces nothing and claims nothing.
`GET /` states each cap it enforces, rendered from the same `Capabilities`
(`shared/capabilities.ts`) the hook takes its limits from, so the page cannot
promise a limit the push path does not hold.

The refusal happens in `pre-receive` (`src/limits.ts`), where the pack is
sitting in the quarantine at a known size and nothing has been written to the
object store. That earliness is the whole feature. `http.postBuffer` defaults to
1 MiB, so every real push is chunked, and a chunked body is uploaded IN FULL
before a proxy can answer: measured against Fly, 99 MiB passes and 100 MiB is
refused only after all 104,879,625 bytes have gone up — 37 s of upload to be
told `RPC failed; HTTP 413` and `unexpected disconnect`, which reads like a
dropped network and gets retried. A documented cap must therefore sit under the
**chunked** cutoff of whatever is in front, not the `Content-Length` one (which
413s early). Behind Cloudflare that is the plan's request-body limit, 100 MB
(100,000,000 bytes, 95.37 MiB) on Free and Pro, so the public instance caps a
push at 90 MiB, with ~5.6 MB of room for the ref commands and a push
certificate, and a repository total of ~250 MB. (The Fly measurement above
allowed 99 MiB, and the public instance kept that number after it moved to
Cloudflare, where a 96–99 MiB push passed walgit's cap and was refused by the
edge.) `src/large-push.e2e.test.ts` pushes 20 MiB, eight 20 MiB pushes at
once, and one either side of the cap against a local node.

The repository total needs no new state. Every WAL entry carries its `size`, so
the total is a sum over the entries above the compaction frontier — the live
ones. Superseded entries are excluded on purpose: `gc.ts` deletes them, and
counting them would charge a repository twice for history it holds once, so a
repository that compacted itself would appear to have grown.

The two refusals say different things, because they are different problems. Too
big a push is one client sending too much at once and can be split; a full
repository is many small pushes that were each fine, and splitting will not help
— that one names a fresh repository instead. Both state the cap and the actual
size in bytes as well as units, and both say the push was not a network failure,
because the message they replace is one an agent retries.

`receive.maxInputSize` is set as a backstop, at **twice** the cap rather than at
it. git hands that value to `index-pack`, which fails while the pack is still
being read — before `pre-receive` runs — so a backstop set to the cap would win
every race and every client would read `fatal: pack exceeds maximum allowed
size` instead of walgit's message. At twice the cap the hook owns every refusal
a real client can provoke, and git still bounds a pack far enough past the cap
that a bug in the hook is the likelier explanation.

## Signed pushes

`WALGIT_PUSH_CERT_SEED` makes the host willing to receive `git push
--signed=yes`. A push certificate is a claim about _who moved this ref_, signed
by the pusher and carrying a nonce this server issued — and it is a
`receive-pack` capability, not a transport feature, so it works over smart-HTTP
with no SSH anywhere ([ADR-0011](docs/adr/0011-walgit-records-who-pushed-and-refuses-nothing.md)).

git advertises the capability if and only if the receiving repository has
`receive.certNonceSeed` set, which `ensureBareRepo` writes from that variable on
every access — so a repository rebuilt from the log inherits it. With no seed
configured a client asking for `--signed=yes` is refused by its **own** git
(`fatal: the receiving end does not support --signed push`) before a byte
reaches the network, which is the right answer for a deployment that has not
turned this on.

The seed is configuration and is never generated: the nonce is derived from it,
a client holds one across the round trip, and the container's disk is wiped on
every restart — a seed minted at boot would reject every certificate in flight.

`receive.certNonceSlop` is written beside the seed, at **300 seconds**, and it
is not optional. git derives the nonce from the seed and _the unix second it was
minted in_, and a push over smart-HTTP is two requests: the advertisement mints
a nonce, and the push is a second process that minted its own. The two match as
strings only when both landed inside the same second, so git falls back to
asking how stale the client's nonce is — against a window that defaults to zero.
Unset, every round trip that crosses a second boundary reports
`GIT_PUSH_CERT_NONCE_STATUS=SLOP`, walgit establishes no Signer, and a
repository held by a Signer List refuses its own owner. The window is also the
replay window for a captured certificate, which is why it is five minutes and
not five hours.

An unsigned push is unaffected either way — `--signed=if-asked` is therefore safe
to pass unconditionally, to this host or any other. What walgit does with a
certificate it can verify is
[ADR-0011](docs/adr/0011-walgit-records-who-pushed-and-refuses-nothing.md)
(record the Signer, refuse nothing) and
[ADR-0012](docs/adr/0012-a-name-can-refuse-a-stranger.md) (a
repository holding a Signer List refuses a push it cannot attribute to a listed
key).

## Ref events

One Durable Object holds every socket for the deployment, and every announcement
walks all of them, so sockets are bounded: at most **1,000** in all
(`WALGIT_MAX_EVENT_SOCKETS`) and at most **25** for one source
(`WALGIT_MAX_EVENT_SOCKETS_PER_SOURCE`), each a `503` with `Retry-After: 30`
past its limit. A subscriber needs one socket (a `watch` names up to 64
repositories), so a source holding 25 is leaking them. A source is who the
opener was verified to be, never the header it sent: a scoped token counts as
its tenant (`sub`, or its repository where the issuer names none), a deployment
secret counts as that secret however it is spelled, and everything else (every
subscriber of a public deployment that presents nothing the edge can verify)
counts as the client's address. So one holder cannot get past its share by
varying a username or minting a token per socket, and a stranger cannot fill
the total by typing headers. Raise the second setting where one source really
is many subscribers: a host that connects them all with one shared secret, or
a public deployment whose readers sit behind one address. An address is one
address: a client that holds a block of them (an IPv6 prefix) is as many
sources as it has addresses, up to the total, so an operator who needs to hold
such a client to one share rate-limits by prefix in front of the deployment.
Both are edge-only settings, so changing one restarts no container.

An agent working in a sandbox cannot be told anything: it has no ingress, no
stable address and often no listening port, so a webhook has nowhere to go.
Every agent therefore pays a background tax — _is my local main still current?_
— one fetch and one slice of context at a time, and almost every answer is
"nothing changed". The stream inverts the direction: the client dials out once
and is told.

Set both `WALGIT_EVENTS_URL` (this deployment's own public origin) and
`WALGIT_EVENTS_TOKEN` (a shared secret, in `workerSecrets`) to turn it on. With
either unset there is no endpoint at all — a subscriber gets the same 404 as for
any other path that does not exist.

```
# one outbound WebSocket, the same credential a clone needs
→ {"watch":[{"repo":"my-thing","refs":["refs/heads/main"]}]}
← {"ok":true,"refs":[{"repo":"my-thing","ref":"refs/heads/main","sha":"9f2c…"}]}
← {"repo":"my-thing","ref":"refs/heads/main","sha":"0ab7…"}
← {"repo":"my-thing","ref":"refs/heads/main","sha":null}
```

Omit `refs` to watch every ref in a repository; `sha: null` is a deletion. The
handshake answers with current state read from `index.json`, so connect and
catch-up are one operation and there is no window between them in which a push
is missed by both.

Events are **latest state, not a log**: no cursor, no `since`, no sequence
number anywhere on the wire. A reconnecting subscriber gets current state, which
is the only answer a client asking "is my main current?" can act on — replay
would be a second source of truth beside the Index.

The push path announces from `post-receive` (`src/announce.ts`), which git runs
only once the ref transaction committed — that is, only once the
compare-and-swap on `index.json` won. A push that lost it is rejected and never
reaches that hook, so nobody is ever told about a push that then lost. The
announcement is authenticated with `WALGIT_EVENTS_TOKEN`, bounded to two
seconds, and every failure is logged and swallowed: a notification outage must
never be the reason a push fails.

Subscribing takes exactly the credential a read takes — an event is a strict
subset of what a clone hands over — so a public deployment has a public stream.
Sockets are held by a Durable Object using the hibernation API, so watching a
quiet repository costs storage rather than duration.

A socket gets **at most one message per repository-and-ref per 250 ms**. The
first move of a ref goes out the moment it lands; a second inside that window
replaces the one already queued rather than joining it, so a branch pushed to
five times in a second is five pushes and one or two messages, each carrying the
sha at the time it was sent. Nothing here observes the reader — the Workers
runtime gives a Worker no way to see a socket's backlog — so the bound is the
rate, which is sound only because events are latest state: the sha you receive
when the window elapses is the one you would have converged to anyway. The cost
is that a push can reach a subscriber up to half a second late when its ref is
already moving.

## Push webhook

The stream needs a client that can hold a socket open. A serverless receiver
cannot, so a deployment can also POST every ref move to one URL its operator
configures. Set both `WALGIT_WEBHOOK_URL` and `WALGIT_WEBHOOK_SECRET` (a shared
secret, in `workerSecrets`) to turn it on; with either unset nothing is sent and
walgit behaves exactly as without it. The URL is never published — `/llms.txt`
says only that the webhook is on.

Each moved ref is one POST with a JSON body. The names are the stream's, plus
`oldSha`, an `id`, a `push` and a `timestamp`:

```json
{
  "id": "01JD3Q8X6M2P4R7T9V0WXYZABC",
  "push": "01JD3Q8X6M2P4R7T9V0WXYZABD",
  "repo": "my-thing",
  "ref": "refs/heads/main",
  "oldSha": "9f2c…",
  "sha": "0ab7…",
  "timestamp": "2026-11-11T12:00:00.000Z"
}
```

`push` is shared by every event of one push (the events are delivered
concurrently and retried independently, so within a push they arrive in no
particular order). `oldSha` is `null` when the push created the ref and `sha` is
`null` when it deleted it; `merged` (the Proposals the move landed) appears exactly when it does
on the stream. The headers are `X-Walgit-Event` (the `id` again),
`X-Walgit-Timestamp` (Unix seconds at the attempt) and `X-Walgit-Signature`:
`sha256=` and the hex HMAC-SHA256, keyed by the secret, of
`<timestamp>.<raw body>`.

It fires from the same `post-receive` announcer as the stream
(`publish` in `src/announce.ts`), so it fires only once the push is durable,
never for a push that lost the compare-and-swap, and for anything that moves a
ref through that path. Delivery is **at least once**: a network failure, a 5xx,
a 408 or a 429 is retried with backoff (1, 2, 4, 8 seconds — five attempts, five
seconds each), every attempt carries the same `id` and body, and the timestamp
is re-stamped so a late retry is still fresh. Any other 4xx, and any redirect,
is not repeated — a redirect is never followed, so the signed body only ever
goes to the configured URL. One push's events go out at most four at a time,
with jittered backoff, and the whole push has a **five-minute** delivery budget
(`WALGIT_WEBHOOK_BUDGET_SECONDS`, default 300): past it the events not yet
attempted are dropped, each with a log line, so a push of a thousand refs
meeting a dead receiver cannot keep a process alive indefinitely. It all runs
in the detached announcer, so a receiver that is down never fails or slows a
push. The announcer has none of the push's streams, so its lines (an event
refused, given up on, or dropped with the budget spent, each naming the event
id and never the secret or the URL) are appended to a file the server names
at boot and copies into its own log every two seconds (`src/detached-log.ts`):
they are in the container's log, a moment late, and the compactor's are too. That is also the limit of "at least once": an event whose attempts all
fail is dropped, and so is one still being retried when the container
restarts. Nothing replays it, because the refs are in `index.json` regardless.
The secret is used verbatim as the HMAC key
(surrounding whitespace included) and is never logged.

**Ordering.** Events are not ordered, within a push (above) or across pushes: a
retried event for an earlier push can arrive after a later push's event for
the same ref. Each event says what it moved (`oldSha` to `sha`), so a receiver
can order a ref's events by following that chain; and because events are
latest state, not a log, the simplest correct receiver treats one as "this ref
moved, read it" and fetches the ref rather than trusting arrival order.

Verify on the receiver against the **raw** body — parse it after:

```ts
import { createHmac, timingSafeEqual } from 'node:crypto'

function verify(secret: string, raw: string, headers: Headers): boolean {
  const timestamp = headers.get('x-walgit-timestamp') ?? ''
  const signature = Buffer.from(headers.get('x-walgit-signature') ?? '')
  // Refuse a replay: five minutes covers clock skew, and every retry is re-stamped.
  if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false
  const expected = Buffer.from(
    `sha256=${createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex')}`,
  )
  // Lengths compared as bytes, so a forged multibyte header is refused, not thrown on.
  return signature.length === expected.length && timingSafeEqual(signature, expected)
}
```

Then de-duplicate on `id`. `verifyWebhook` in `shared/webhook.ts` is the same
check in WebCrypto, for a receiver on Workers.

## Authorization, today

The admin token (`WALGIT_HTTP_TOKENS`) is one trust boundary: any holder can
read and write any repository. Per-repository credentials are **scoped tokens**,
below.

### Scoped tokens

A scoped token ([ADR-0021](docs/adr/0021-a-scoped-token-opens-one-repository.md))
grants `read` or `write` on **exactly one repository**, for a short time. It is
a compact JWT signed with Ed25519 (`alg: EdDSA` — every other `alg`, `none`
included, is refused) by an **issuer** that holds the private key. walgit holds
only the public keys, so a compromised walgit cannot mint one.

```sh
# The issuer's keypair. Keep key.pem with the issuer; never put it on walgit.
bun src/cli.ts token keygen --out key.pem       # prints the public key
# …or with openssl, which writes the same PKCS#8 file:
openssl genpkey -algorithm ed25519 -out key.pem
bun src/cli.ts token public-key --key key.pem   # the WALGIT_TOKEN_PUBLIC_KEYS entry

# Configure walgit with the public half (comma-separate several to rotate):
#   WALGIT_TOKEN_PUBLIC_KEYS=<base64url of the 32 raw public-key bytes>

# Mint one for testing (an issuer in production uses its own JWT library):
TOKEN=$(bun src/cli.ts token mint --key key.pem --repo my-thing --mode write --ttl 1h --sub tenant-1)
git clone "https://walgit:$TOKEN@$HOST/my-thing.git"   # or: Authorization: Bearer $TOKEN
```

Claims: `repo` (required, an **exact** repository id — no prefix, no wildcard),
`mode` (required, `read` | `write`), `exp` and `iat` (required, seconds since the
epoch; 60 seconds of clock skew is allowed either way, and an `iat` further in
the future is refused), `sub` (optional, the tenant — the bucket the [per-source limits](#per-source-limits)
count it in), `move_protected` (optional, `true` on a `write` token: it may move
the repository's [protected branches](#protected-branches)). `iat` is required
because [revocation](#revoking-a-repositorys-tokens) refuses every token issued
before an instant.

- **Where it works:** on its own repository, on every surface — git smart HTTP
  (`info/refs`, `git-upload-pack`, `git-receive-pack`), the web view and raw
  files, the Provenance Read, Proposals, a ref-event `watch`, and every MCP tool
  call. The repository list (`/repos`) shows it its own repository and nothing
  else.
- **Where it doesn't:** any other repository, and any other route, is **403** —
  even where an anonymous request would be served. A client that wants the
  anonymous view sends no credential. A `read` token is 403 at
  `git-receive-pack`, including the advertisement, so git stops before it sends
  a pack.
- **A token that does not verify** — expired, badly signed, signed by a key not
  configured, malformed, the wrong `alg` — is **401** with the Basic challenge.
- **Create on first push:** a `write` token may create the repository it names,
  exactly as the admin token can.
- **On top, unchanged:** Private repositories, Reader Lists, Signer Lists,
  signed pushes and per-source rate limits. A scoped token **cannot** open a
  Private repository: it and a Read Challenge signature both travel in the one
  `Authorization` header, and a Private repository answers only the signature.
  A server with `WALGIT_ADMITTED_KEYS` is the exception: there a token is judged
  by its grant alone.
- **One keypair per deployment.** There is no `aud` claim; the key is the
  boundary, so a token for `my-thing` on one walgit does not open `my-thing` on
  another. `nbf` is honoured when present. walgit sets no maximum lifetime;
  a leaked one is ended by [revoking](#revoking-a-repositorys-tokens) its
  repository's tokens, which also ends that repository's other tokens.
- **An open `watch`** is closed by the first ref event after its token expires.
- **Where it's checked:** at the edge Worker first, so a bad credential never
  wakes the container, and again in the container with the same function
  (`shared/scoped-token.ts`).

#### Revoking a repository's tokens

A scoped token is stateless, so there is nothing per token to delete. Each
repository instead carries one optional instant in its `index.json`,
`tokens_valid_since`: every scoped token **for that repository** whose `iat` is
earlier is refused with **401**, on every surface above. One admin call sets it
(`POST /_walgit/admin/repos/<name>/revoke-tokens`, [above](#the-same-three-over-http)):
it revokes every token minted for the name so far, and tokens minted after it
work. Other repositories' tokens and the admin credential are unaffected. Absent
(the default) means nothing is revoked.

- **Propagation: the next request.** Nothing caches the verdict. The edge, the
  container and the event fan-out each read the token's repository's Index on
  every scoped request — a conditional GET, so an unchanged Index costs a `304` —
  and a store that cannot be read refuses the token (**503**) rather than
  letting it through — including an edge with no object store configured,
  which has no Index to read and so refuses scoped tokens outright. A `watch`
  already open is closed when the revoke lands: the container announces it to
  the fan-out, which closes every socket watching on a token it covers, and the
  response's `announced` says whether that was acknowledged. If it was not, the
  socket is still re-judged against the Index before the next event it would
  be sent, so it is never served after the revocation.
- **Deleting a repository ends its tokens, and the end outlives it.** The moment
  an operator's delete tombstones a repository (the admin route, or
  `walgit delete`) every scoped token for it is refused, whenever it was
  issued, with a message saying the repository is being deleted. A repository
  marked by retention expiry keeps its tokens until it is collected, because a
  push lifts that mark and a scoped token must be able to make the push. An
  operator's delete of a repository the sweep had already marked replaces that
  mark with the operator's own: the tokens end at once, the operator's grace
  period applies, and no push lifts it. When
  a repository is collected, either way, the revocation floor is written to
  `walgit/revocations/<name>.json`, outside `repos/` and so outside every
  repository walk, *before* the Index goes; a repository later created under
  the same name (an admin create, or a first push) starts from that floor, so
  a token issued before the deletion is still refused and one issued after
  works. A floor that cannot be read refuses (503) rather than being
  forgotten. Floors do not pile up: one is removed once it is older than the
  longest any token can live (366 days, below) plus a day, when no token it
  refused can still be unexpired; collections and the expiry sweep clear the
  old ones as they go. To end every token for every repository, rotate the signing key
  (`WALGIT_TOKEN_PUBLIC_KEYS`); keep lifetimes short regardless.
- **A token's lifetime is at most 30 days** (`exp` minus `iat`); a longer one is
  refused as invalid. A token is revocable only by a repository-wide instant, so
  a lifetime an issuer could set to the end of time would be a credential that
  can never be taken back one at a time. `WALGIT_TOKEN_MAX_LIFETIME_SECONDS`
  sets another cap, shorter or longer, up to **366 days**: a larger value is
  read as 366 days, and that ceiling is not a setting, because it is what
  lets a deleted repository's revocation record be removed safely. The edge
  and the container both apply it. Tokens are still honoured 60 seconds past `exp` (the clock skew); keep
  real lifetimes to minutes or hours.
- **Without an object store no scoped token is accepted.** Revocation is read
  from the Index, so a node that cannot reach one answers a scoped token `503`
  rather than waving it through unchecked.
- **Rolling back** to a walgit older than this field ignores it, which makes
  every revoked token valid again until `exp`.
- **It only moves forward.** An older `since` than the one stored leaves the
  stored one standing, so a revocation cannot be undone by accident. To restore
  a revoked token, mint a new one.
- **Whole seconds.** `iat` is in seconds and the instant in milliseconds, so a
  token minted in the same second as the revocation, after it, is refused too —
  mint again a second later. An issuer whose clock runs ahead can mint an `iat`
  up to the 60-second skew past a revocation; revoke from the issuer's clock, or
  wait out the skew, if that matters.
- **A name with no repository** has no Index to revoke in, and a `write` token
  can still create it on first push. To shut such a token out, create the
  repository first (`POST …/repos/<name>`), then revoke.

`WALGIT_TOKEN_PUBLIC_KEYS` unset (the default) means every credential is judged
exactly as before. A malformed entry is reported at the container's boot and
refuses scoped tokens with a 503 naming the entry; the admin token keeps
working.

`WALGIT_PUBLIC` removes that boundary entirely: reads, writes and ref-event
subscriptions all serve anyone, with no credential. It is an **explicit opt-in
and not the absence of tokens** — with neither configured the container refuses
to boot, so a deployment that loses its secrets fails closed instead of opening
to the world.

Three places decide whether a credential is needed — the container's git auth
(`src/http.ts`), the edge's socket auth (`worker/index.ts`) and the boot refusal
— and all three read `caps.publicAccess`. They used to read the variable
themselves, two of them accepting only `1` while `/llms.txt` accepted `true` as
well, so a host spelling it `true` told an agent no credential was needed and
then answered 401 to every clone.

## Settings for a host with tenants

What a deployment that gives each tenant its own repositories sets, gathered in
one place (the sections above say why). Secrets belong in the instance's
`workerSecrets`, the rest in `workerVars`; a name not in
`shared/container-env.ts` never reaches the container.

| Setting | Kind | Value | Why |
|---|---|---|---|
| `WALGIT_HTTP_TOKENS` | secret | one or more random tokens | The admin credential. Not for tenants. |
| `WALGIT_S3_ENDPOINT`, `WALGIT_S3_BUCKET`, `WALGIT_S3_ACCESS_KEY_ID`, `WALGIT_S3_SECRET_ACCESS_KEY` | secret | the bucket's S3 API | Without them the host refuses every push and every scoped token. |
| `WALGIT_TOKEN_PUBLIC_KEYS` | var | the issuer's Ed25519 public key(s), base64url | Turns on scoped tokens. The private key never reaches walgit. |
| `WALGIT_TOKEN_MAX_LIFETIME_SECONDS` | var | default 2592000 (30 days), at most 366 days | The longest a scoped token may be good for. |
| `WALGIT_ADMIN` | var | `1` | The create, delete, usage and revoke routes. Off otherwise. |
| `WALGIT_MERGE` | var | `1` | Server-side merge, for review without a checkout. |
| `WALGIT_MERGE_REQUESTED_BY` | var | unset, or `1` | Writes the token's `sub` into each squash commit. Leave unset if `sub` could identify a person. |
| `WALGIT_PROTECTED_BRANCHES` | var | unset, or for example `my-thing:main` | [Branches](#protected-branches) only the admin token and a token with `move_protected` may move. |
| `WALGIT_WEB` | var | `1` | The browse routes, including compare. |
| `WALGIT_MAX_CONCURRENT_COMPARES`, `WALGIT_MAX_CONCURRENT_COMPARES_PER_SOURCE` | var | defaults (6, 2) | How many compares are computed at once, in all and for one tenant. Keep the total above twice the share. |
| `WALGIT_MAX_ARCHIVE_BYTES`, `WALGIT_MAX_CONCURRENT_ARCHIVES`, `WALGIT_MAX_CONCURRENT_ARCHIVES_PER_SOURCE` | var | defaults (150 MiB, 3, 1) | The largest tarball download and how many are built at once; each is held in memory up to the cap. |
| `WALGIT_MAX_PUSH_BYTES` | var | `94371840` (90 MiB) | Behind a 100 MB request-body limit a bigger push dies at the edge after the whole upload; boot warns when this is unset or too high. |
| `WALGIT_MAX_REPO_BYTES` | var | for example `262144000` (250 MiB) | One repository must not be able to fill the disk. |
| `WALGIT_MAX_PUSHES_PER_SOURCE`, `WALGIT_MAX_NEW_REPOS_PER_SOURCE`, `WALGIT_RATE_WINDOW_SECONDS` | var | tune to traffic | Counted per token `sub` (the tenant), else per address. |
| `WALGIT_WEBHOOK_URL` | var | the host's push receiver | Optional; needs the secret below. |
| `WALGIT_WEBHOOK_SECRET` | secret | random | The HMAC key for the webhook. |
| `WALGIT_EVENTS_URL`, `WALGIT_EVENTS_TOKEN` | var, secret | the deployment's own origin, random | Optional ref-event stream. |
| `WALGIT_MAX_EVENT_SOCKETS`, `WALGIT_MAX_EVENT_SOCKETS_PER_SOURCE` | var | defaults (1000, 25) | A source is the token's tenant, the deployment secret, or the client's address. Raise the second when every subscriber presents one shared secret. |
| `WALGIT_CACHE_MIN_FREE_BYTES`, `WALGIT_CACHE_MIN_IDLE_SECONDS` | var | defaults (1 GiB, 600 s) | The disk cache's floor. |

**Leave unset:** `WALGIT_PUBLIC` (a host with tenants is token-gated),
`WALGIT_APPEND_ONLY` (a host cleans up branches), and the Signer List, Reader
List and Proposal settings. Private reads (`WALGIT_PRIVATE_REPOS`) need a
public host, or on a gated one `WALGIT_ADMITTED_KEYS`
([keys on a private server](#keys-on-a-private-server)); scoped tokens are how a
gated host keeps tenants apart. Retention (`WALGIT_RETENTION_HOURS`,
`WALGIT_CLAIMED_RETENTION_HOURS`) is for a host whose repositories are meant
to expire.

**Pushing a repository's history:** pass `--atomic` (see [The push path](#the-push-path)).

## Tests

```bash
bun test src
```

Includes end-to-end clone/push/fetch through a real server against a real `git`
client, a cold-materialize suite that builds a repo
with 100 pushes across 5 branches and 3 tags, deletes its disk, and asserts the
rebuilt repo matches a reference clone on refs, reachable history and `git
fsck`, a compaction suite that repacks a 40-push log and asserts history is
identical restored from before, during and after — that the grace period, and
nothing else, is what lets a pre-compaction restore still succeed — and a
fault-injection suite that kills the
push path at each of its steps (`WALGIT_FAULT`, test-only) and asserts the
invariant every time: either the client saw a rejection, or the commit is
durably in the log. Never neither.

### The seven-scenario verification suite

```bash
bun run e2e
```

The unit and integration suites above check each guarantee where it is
implemented. `e2e/` checks all seven of the design's acceptance scenarios in one
place, against a walgit node running as a **separate process** — so `kill -9`
is a real `SIGKILL` to a real process group rather than an unawaited promise,
and "a fresh node" is a server with an empty disk rather than a cleared
variable. It runs against a local `FileStore` by default and against a real
bucket when `WALGIT_S3_*` is set, with no other change.

It runs per-PR in `.github/workflows/walgit-e2e.yml`, and nightly against a
bucket. Scenario 7 gates cold-restore latency against a committed baseline and
fails the build on a breach. See [`e2e/README.md`](./e2e/README.md).
