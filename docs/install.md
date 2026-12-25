# Installing walgit

walgit is a git host. Object storage holds the write-ahead log and is the source
of truth; the bare repository on the container's disk is a cache. A Cloudflare
Worker proxies git smart-HTTP to a Container, and every push is written to the
log before it is acknowledged. The [README](../README.md) says how it works.

## What you need first

- A Cloudflare account on a Workers Paid plan with Containers enabled
  ([sign up](https://dash.cloudflare.com/sign-up)).
- An R2 bucket for the log, with S3 API credentials.
- Docker running when you deploy: `wrangler deploy` builds the container image
  from walgit's `Dockerfile`.
- wrangler 4.147 or later, which the container's scheduling policy needs.

## The six secrets

| Secret | What it is for |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Deploying. It needs Workers Scripts: Edit and Containers: Edit ([create one](https://dash.cloudflare.com/profile/api-tokens)). |
| `WALGIT_HTTP_TOKENS` | The bearer tokens that may read and push every repository. Comma-separated, so one can be rotated without a window where neither works. |
| `WALGIT_S3_ENDPOINT` | The S3 API address of the store that holds the log. |
| `WALGIT_S3_BUCKET` | The bucket the log is in. |
| `WALGIT_S3_ACCESS_KEY_ID` | The key id for that bucket, from the `r2` module's S3 API credentials. |
| `WALGIT_S3_SECRET_ACCESS_KEY` | The secret for that key. |

Wire the five `WALGIT_*` secrets as the `cloudflare` instance's `workerSecrets`.

**Without the four `WALGIT_S3_*` secrets walgit still serves reads from its
local cache but refuses every push.**

The container reads the store over the S3 API, not through an R2 binding, and it
only sees the variables the Worker forwards (`CONTAINER_ENV` in
`shared/container-env.ts`). A secret that is not in that list reaches the Worker
and stops there.

## Settings

All are optional. The README lists
[every one](../README.md#deployment).

- **Compaction.** Once a repository has `WALGIT_COMPACTION_THRESHOLD` log
  entries (default 50), it is repacked into one in the background.
- **Cleanup.** Superseded entries, and packs left by rejected pushes, are deleted
  only after `WALGIT_GC_GRACE_MS` (default one hour). Do not expect them to go
  at once: a restore that started just before a compaction is still downloading
  them, and deleting them under it fails silently.
- **Idle stop.** The container stops `WALGIT_SLEEP_AFTER` after the last request
  finished. Its disk is wiped on every restart, and a repository is rebuilt from
  the log on its next use.
- **Snapshots.** `WALGIT_SNAPSHOTS=1` keeps the disk across an idle stop, so
  waking is cheaper. Off by default, and the platform feature is in public beta.
- **Changes.** A changed variable or a new image restarts the container once, on
  the next request. There are no container rollouts, so
  `immediateContainerRollout` does nothing.
- **Ref events.** Set both `WALGIT_EVENTS_URL` (the deployment's own public
  origin) and `WALGIT_EVENTS_TOKEN` (a secret, in `workerSecrets`) for a
  WebSocket that announces ref moves. With either unset the endpoint does not
  exist. Subscribing takes the same credential as reading, so a public
  deployment has a public stream. Events are the latest state, not a log. See
  [Ref events](../README.md#ref-events).
- **MCP.** Nothing to set: every deployment answers at `/_walgit/mcp`. A Private
  repository refuses an unproven reader there as it does on a clone. See
  [The MCP endpoint](../README.md#the-mcp-endpoint).

## The first deploy

Deploy through the `cloudflare` module with `zbc apply <env>`, never by hand.
Then clone or push, sending a token as the password:

```bash
git clone https://walgit:$TOKEN@<worker-host>/myrepo.git
```

Smart-HTTP is the only transport; there is no SSH. A repository is created on the
first push to a name nobody has used.

**If your deployment still runs the older `WalgitContainer`**, do not deploy this
version over it directly. Move it in the three phases under
[Deployment](../README.md#deployment), starting from the release that carried
both containers: `wrangler deploy` makes the Worker live before it creates the new
container application, so routing to it too early fails every git request. Roll
back with a forward deploy that unsets `WALGIT_CONTAINER_POLICY`, never with
`wrangler rollback`.

**When tearing a deployment down**, `wrangler delete` on the Worker does **not**
delete its container application. Run `wrangler containers delete` as well, or the
instances stay live. A deployment that moved between policies has two.

## Operator commands

Run these inside the container, so they read the same credentials the server
does; there is no separate config file.

```bash
bun src/cli.ts <serve|materialize|verify|gc|compact>
```

- `verify` only reads, and exits non-zero when the disk disagrees with the log.
- `gc` reclaims superseded and orphaned objects. **It only reports unless given
  `--yes`.**
- `compact` repacks a repository now. With `--force=false` it only says whether
  one is due.

There are more, including `delete` and `expire`, which remove repositories: see
[The operator CLI](../README.md#the-operator-cli).

## If you copied walgit before

An older zbc copied walgit into your project once and could not update it. Run
this, which prints the steps to switch:

```bash
bunx @zabaca/zbc update walgit
```

Before you deploy the new copy, check the `WalgitContainer` warning under
[The first deploy](#the-first-deploy).
