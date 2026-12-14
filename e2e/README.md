# The verification suite

One command runs every guarantee walgit claims:

```bash
bun run e2e            # every scenario
bun run e2e -- --quick # smaller fixtures — disclosed in the output
bun run e2e -- --only 2,7
```

Against a real bucket rather than local disk, export the store's four variables
and change nothing else:

```bash
WALGIT_S3_ENDPOINT=… WALGIT_S3_BUCKET=… \
WALGIT_S3_ACCESS_KEY_ID=… WALGIT_S3_SECRET_ACCESS_KEY=… bun run e2e
```

## What is real

The scenarios exist to check what happens when a process dies mid-push, and a
double is precisely the thing that cannot die mid-push. So:

- **The node is a child process** (`src/server.ts`), in its own process group.
  `kill -9` is `SIGKILL` to that group, which reaches `git-http-backend` and the
  hook processes too.
- **The client is `git`**, over HTTP, with the ambient `~/.gitconfig` stripped.
- **The store is real** — `FileStore` on disk by default (a real compare-and-swap
  under a real lock), `S3Store` against a real bucket when `WALGIT_S3_*` is set.
- **A "fresh node" is a node with an empty repos directory**, which is the
  production case rather than a disaster: `min_machines_running = 0` means the
  disk is gone after every idle period.

## Isolation and cleanup

Every key walgit writes lives under `repos/<repoId>/`, so a run-unique repo-id
prefix is a run-unique key prefix. Concurrent runs cannot collide and a failed
run cannot corrupt the next. `Run.cleanup()` deletes every prefix and scratch
directory it created, and is wired to the normal exit, to a throw, and to
`SIGINT`/`SIGTERM` — because a leaked prefix costs storage forever.

## Exit codes

| Code | Meaning |
| ---- | ------- |
| 0 | Everything passed |
| 1 | At least one scenario failed |
| 2 | Nothing failed, but the suite ran less than the full set (`--only`, or a skipped scenario) |

Code 2 exists so a narrowed sweep cannot be mistaken for a clean one by a
script. For the same reason `--quick`, an unbaselined latency size, and a run
that is not against a real bucket are all printed rather than assumed.

## Scenario 10 and the credential helper

Scenario 10 proves a Private repository end to end (ADR-0026): a stranger is
refused, the Signer and a listed reader clone with nothing typed, a revoked
reader is refused by the same command, and removing the `readers` file opens it
again. The client is the real `agentgit credential` helper rather than anything
this suite writes, because what the scenario exists to check is that git, the
helper and walgit's verifier agree about bytes each of them could be right about
alone.

It therefore needs a helper to run at all. It finds one in
`$AGENTGIT_CREDENTIAL_HELPER` (a command, e.g. `npx agentgit credential`), in a
sibling `packages/agentgit` checkout, or as `agentgit` on `PATH` — and where
there is none it SKIPS, which the runner prints and exits 2 for, like any other
narrowing.

## Scenario 7 and the latency baseline

The ceilings live in `latency-baseline.ts` and gate the **compacted** restore —
the number that must stay flat, because a compacted repository replays exactly
one WAL entry however many pushes it has taken. The raw number is reported but
not gated: it grows with push count by design.

A breach fails the build, and the failure says what to do about it. The knob is
`WALGIT_COMPACTION_THRESHOLD`, not this code. Point
`WALGIT_E2E_LATENCY_BASELINE` at a JSON file of the same shape to gate a
different machine — a bucket run should have its own, since a network round trip
per entry is not a regression.

Cold start is deliberately excluded: a client pays it (median 1.77 s, from
the Containers spike) **plus** replay, and blending the two makes a regression
unattributable. The suite reports `fetch` and `init+refs` separately for the
same reason.

## Kill points

Scenario 2 enumerates its kill points in `KILL_POINTS` — `after-upload`,
`before-cas`, `after-cas` (named exits in `src/hook-main.ts`) and `group-kill`
(a `SIGKILL` at an arbitrary moment, which is the check on the enumeration being
incomplete). The list is enumerated rather than exhaustive, and the suite says
so in its output. **Adding a step to the push path means adding it here.**

## Scenario 8 and the events endpoint

Scenario 8 is the only one with a stand-in, and it is a narrow one. In
production the sockets live in a Durable Object behind the Worker; here they
live in a Bun server inside the suite (`EventsEndpoint` in `harness.ts`), because
the alternative is a Workers runtime in the test path.

What is **not** stood in for is everything that decides anything: the announce
credential is checked by `authorizeAnnounce`, the `watch` message is parsed by
`parseWatch`, the fan-out is `watchCovers`, the handshake is `handshake`, the
backpressure policy is the real `Outbox` — the same modules the Worker calls.
The handshake's refs are read from the node's `/_walgit/refs`, over the same
internal endpoint the Durable Object uses, so they come from the Index rather
than from the suite's own memory.

The push side is entirely real, which is the point of the scenario: the hook
fires, `post-receive` announces over a real socket to a real port, and the
subscriber is a real WebSocket client. It covers three things a unit test
cannot see — a push arriving, a **ref-only** push (no pack uploaded at all)
arriving, and a push that lost the compare-and-swap announcing nothing.

## Scenario 9 and the signing key

Scenario 9 is the only end-to-end check on push provenance (`docs/adr/0011`),
and it is the only place in the suite where a **key** exists. It generates an
ed25519 keypair with `ssh-keygen`, configures the clone to sign with it, pushes
`--signed=yes`, and compares the Signer read back from `/_walgit/provenance`
against `ssh-keygen -lf` on the public half — the one fingerprint in the run
walgit had no hand in producing.

Nothing here is stood in for, deliberately: git's own verdict on an SSH push
certificate is `GIT_PUSH_CERT_STATUS=N` with no signer at all, so a stubbed
verifier would have reported success against exactly the mistake this scenario
exists to catch.

The key is generated by the scenario, removed by it, and asserted gone. No
credential is needed to run it: the nonce seed is a local string, and
`WALGIT_PUSH_CERT_SEED` on the node is the whole of what turns the capability
on — with it unset, the client's own git refuses `--signed=yes` before a byte
reaches the network.

One asymmetry worth knowing, because it makes a "no new objects" check by WAL
entry count wrong: a **signed** ref-only push sends an empty pack (a 32-byte
header and trailer) where an unsigned one sends none at all. The scenario reads
the object count out of the pack header instead.

# `load.ts` — how many at once, against a deployment

Neither of the other two answers the question an operator has before handing the
URL to a crowd: how many at once, and what gives way first. `suite.ts` measures
one stream against a node it starts itself — no edge, no Durable Object, no R2,
no contention — and `live.ts` asks a deployment a yes/no question about its
configuration.

```bash
bun run e2e:load -- --origin https://agentgit.zabaca.com
bun run e2e:load -- --origin https://… --repos 8 --clones 8 --pushes 8 --watchers 8 --json run.json
```

It drives the three things a visitor does — clone, push, subscribe to the ref
event stream — reports nearest-rank percentiles over the SUCCESSES of each,
counts a rate-limit refusal apart from a transport failure, and names the
workload that degraded first. Nothing is stood in for: a deployment is the thing
being measured.

Two rules it enforces on the plan before it starts, both of which exist because
breaking them produces a number that looks like a finding and is not:

- **It refuses to spend more than half the deployment's hourly per-source
  budget** (`WALGIT_MAX_*_PER_SOURCE`). A run that spends it measures
  `src/rate-limit.ts` rather than the service, and leaves the rest of the hour
  unmeasurable for whoever runs next from the same address.
- **One repository per concurrent push.** Two pushes racing for the same ref
  means one loses the compare-and-swap and is refused as a non-fast-forward —
  git being right, recorded as the host giving way.

The arithmetic and the verdict live in `load-report.ts`, which is unit-tested;
the driver is not, deliberately, because doubling the network would measure the
double.

Under `--origin` the run leaves `load-<run id>-*` repositories behind, named on
the way out, collected by the deployment's retention window if it has one and
permanent if it has none. Exit 0 means the run completed — the verdict is in the
report, not in the exit code; 1 means the origin could not be measured at all,
64 that the arguments were wrong.

The first run of it against agentgit production, with what it found and what the
rate limits were set to as a result, is
`docs/research/agentgit-load-2026-09-16.md`.

# `live.ts` — a separate check, against a deployment

Everything above is `suite.ts`, which starts its own node. `live.ts` is not part
of it and shares none of its machinery beyond `harness.ts`'s `git` helpers: it
asks whether a **deployment** has ownership turned on, which
`WALGIT_SIGNER_LISTS` being instance configuration (`docs/adr/0012`) makes
unanswerable from inside the package.

```bash
bun run e2e:live -- --origin https://walgit.example.com  # …and it enforces
bun run e2e:live -- --origin https://…  --expect-unclaimed
bun run e2e:live -- --origin https://…  --expect-private
bun run e2e:live -- --local                              # boot src/server.ts with ownership on
```

The mechanism itself is proven by `src/push.e2e.test.ts` — claim, grant, revoke,
the atomic list-and-branch steal — and this file must not grow into a second
copy of that. What it adds is a real `git push` over HTTP, with real ed25519
keys and real push certificates, **against an address**: a free name claimed, the
list read back from `/_walgit/provenance`, an unlisted key refused, an unsigned
push refused, and the claimed repository still cloned with no credential.

The first two forms are **assertions about an origin**, not verbosity levels, and
exactly one is true of any deployment that advertises signed pushes: the default
says *this origin enforces Signer Lists*, `--expect-unclaimed` says *it does
not*. Each exits 0 only when its own assertion holds, so neither can be mistaken
for the other by a script — there is deliberately no mode that merely reports
what it found. `--expect-unclaimed` requires `/llms.txt` to say in its own words
that the host keeps no list of allowed signers, rather than settling for the
absence of the opposite: a deployment with ownership on and no
`WALGIT_PUSH_CERT_SEED` says neither, and that misconfiguration must not pass as
"ownership is off".

`--expect-private` is the third assertion, about the rung above ownership
(`docs/adr/0026`): *this origin enforces Reader Lists*. It claims a free name,
writes an empty `readers` file beside the `signers` one, and then requires the
repository to refuse an uncredentialed fetch with a **401 carrying the nonce
`/_walgit/challenge` publishes** — a body that names the credential helper and
the by-hand `ssh-keygen -Y sign` exchange — to open for the Signer through the
shipped `@zabaca/agentgit` helper with nothing typed, to refuse a stranger's
signature with a 401 of its own, to take a signed fast-forward from the Signer
afterwards (closing reads must not close the owner's own write path), to wake an
`agentgit watch --once`, and to be
described as Private by `/llms.txt` and the landing page. Like the ownership
mode it asserts a DEPLOYMENT's configuration; the mechanism — the grant, the
revocation, the file removed again — is scenario 10 of the suite, and this must
not become a second copy of it.

Where no `@zabaca/agentgit` is resolvable (`$AGENTGIT_CLIENT`, the sibling
package in the zbc monorepo, or `agentgit` on PATH), the credential checks fall
back to the by-hand exchange the 401 itself prints and say so in their output:
weaker about the client, identical about the deployment. The `agentgit watch`
check needs the Worker's Durable Object and reports NOT CHECKED under `--local`.

`--local` boots the container process alone, so `/llms.txt` — the Worker's
document — is not there to check, and the run says so in its output rather than
passing quietly over it. It is a smoke test for this file, not evidence about
any instance.

| Code | Meaning |
| ---- | ------- |
| 0 | the assertion holds |
| 1 | it does not, or the origin could not be reached |
| 64 | the arguments were wrong |

Under `--origin` the run leaves `walgit-live-*` repositories behind on that
origin — collected by its retention window if it has one, permanent if not, with
the claimed one claimed forever. It names them on the way out. Under `--local`
there is nothing to leave: the node and its store go with the scratch directory.

## `hosted.ts`: the hosted-git flow

`bun run e2e:hosted` starts a node of its own (file store, scoped tokens, admin,
merge and the web view on) and drives the flow a host with tenants has: create a
repository, mint scoped tokens, clone and push with them, check one repository's
token gets nothing from another's, compare, download a tarball, squash-merge
(including a replay, a stale request and a conflict the mergeability check
foretells), revoke tokens, read usage, push large files and several at once,
delete. `--push-mib N` sets the size of the large pushes, `--concurrent N` how
many run at once, `--skip-large` leaves them out.

Against a deployment, give it the admin credential and the issuer's private key
(PKCS#8 PEM) whose public half the deployment holds:

    bun run e2e:hosted --origin https://git.example.com \
      --admin-token "$WALGIT_ADMIN_TOKEN" --private-key ./issuer-ed25519.pem

That is the check for a large push that fails only behind a real edge: a local
run has no edge, no TLS and no slow uplink, so a pass here says the host is
sound and says nothing about the path in front of it. It creates and deletes
repositories of its own and touches no other.
