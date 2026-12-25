# Installing walgit

walgit is a git host. Object storage holds the write-ahead log and is the source
of truth; the bare repository on the container's disk is a cache. A Cloudflare
Worker proxies git smart-HTTP to a Container, and every push is written to the
log before it is acknowledged. The [README](../README.md) says how it works.

## What you get

A git server at `https://<name>.<your-subdomain>.workers.dev` that anyone holding
your token can push to and clone from. It runs in your own Cloudflare account,
which must be on the paid Workers plan.

The steps use [zbc](https://github.com/Zabaca/zbc), a command line tool that
creates the Cloudflare resources from two small files. You need not know it
beforehand. They were written for zbc 0.38.0.

`zbc add walgit` fetches the newest version of
[walgit's repository](https://github.com/Zabaca/walgit) (its highest `v` tag)
into `packages/walgit` and notes which one it took. `zbc update walgit` brings a
newer one in later, as a merge that keeps your own edits.

## What you need first

- A Cloudflare account on a Workers Paid plan with Containers enabled
  ([sign up](https://dash.cloudflare.com/sign-up)), with R2 turned on (open R2
  in the dashboard once) and a `workers.dev` subdomain (shown under Workers &
  Pages).
- Your account ID: 32 letters and digits, shown on the Workers & Pages page.
- On your machine: [bun](https://bun.sh), git,
  [Docker](https://docs.docker.com/get-docker/) (running when you deploy, since
  the deploy builds the container image),
  [age](https://github.com/FiloSottile/age#installation) and
  [sops](https://github.com/getsops/sops/releases), which encrypt your secrets,
  and `openssl`.

## 1. Make the project

Start in an empty folder. The folder's name becomes the project's name.

```bash
mkdir acme-git && cd acme-git
git init
bunx @zabaca/zbc@0.38.0 init
bun install
git add -A
git commit -m "zbc"    # add refuses while changes are not committed
bunx @zabaca/zbc add walgit --no-prompt
```

walgit is now in `packages/walgit`, and zbc's code for Cloudflare in
`packages/infra/modules`. `add` lists no secret and writes none: you write them
yourself in steps 3 and 5.
Run every later command from `acme-git`, unless a step says otherwise.

## 2. Make a key to encrypt your secrets

```bash
mkdir -p ~/.config/sops/age
age-keygen -o ~/.config/sops/age/keys.txt
export SOPS_AGE_KEY_FILE="$HOME/.config/sops/age/keys.txt"
```

`age-keygen` prints a public key starting `age1`. If the file already exists it
refuses; keep the one you have, and `age-keygen -y` followed by the file's path
prints its public key. Keep the file safe: without it the secrets cannot be
read. Set the `export` line again in each new terminal.

Replace everything in `.sops.yaml` with this, using your public key:

```yaml
creation_rules:
  - age: age1replace-this-with-your-public-key
```

## 3. Write the first two secrets

walgit needs six secrets, all kept in
`packages/infra/environments/production/secrets.yaml`. Two are written now:

- `CLOUDFLARE_API_TOKEN` lets zbc create resources and deploy in your account.
- `WALGIT_HTTP_TOKENS` is the password your git server asks for, to read or push
  any repository.

The other four let the server reach the bucket that keeps your pushes. You write
them in step 5, once the bucket exists.

[Create a Cloudflare API token](https://dash.cloudflare.com/profile/api-tokens)
(Create Token, then Create Custom Token) with these three permissions on your
account:

- Workers Scripts: Edit
- Containers: Edit
- Workers R2 Storage: Edit

Make the password your git server will ask for:

```bash
openssl rand -hex 32
```

Open the secrets file. `sops` starts your editor and encrypts the file when you
save and close it:

```bash
sops packages/infra/environments/production/secrets.yaml
```

Replace what is there with:

```yaml
CLOUDFLARE_API_TOKEN: the-api-token-you-just-created
WALGIT_HTTP_TOKENS: the-password-openssl-printed
```

## 4. Describe the bucket and the server

Create these two files. In both, put your own account ID in `accountId`. Choose
your own bucket name (lowercase letters, digits and hyphens) and server name;
`acme-walgit-log` and `acme-git` are examples.

`packages/infra/environments/production/walgit-bucket.ts`, the bucket that
keeps every push:

```ts
import { r2Module } from '../../modules/r2'

export default r2Module.instance({
  name: 'walgit-bucket',
  config: {
    accountId: '00000000000000000000000000000000',
    bucketName: 'acme-walgit-log',
  },
})
```

`packages/infra/environments/production/walgit.ts`, the server:

```ts
import { cloudflareModule } from '../../modules/cloudflare'
import walgitBucket from './walgit-bucket'

export default cloudflareModule.instance({
  name: 'walgit',
  imports: [walgitBucket],
  config: {
    workdir: 'packages/walgit',
    accountId: '00000000000000000000000000000000',
    workerName: 'acme-git',
    deployIdVar: 'WALGIT_BUILD_ID',
    workerSecrets: [
      'WALGIT_HTTP_TOKENS',
      'WALGIT_S3_ENDPOINT',
      'WALGIT_S3_BUCKET',
      'WALGIT_S3_ACCESS_KEY_ID',
      'WALGIT_S3_SECRET_ACCESS_KEY',
    ],
    workerVars: [{ name: 'WALGIT_MAX_PUSH_BYTES', value: '94371840' }],
  },
})
```

`imports` makes the bucket come first. `deployIdVar` tells walgit which commit
was deployed. `WALGIT_MAX_PUSH_BYTES` refuses a push over 90 MiB with a clear
message, before Cloudflare's own request limit drops it.

A new install needs no `WALGIT_CONTAINER_POLICY`, whatever the README's account
of moving an old one says.

## 5. Create the bucket and its key

```bash
bunx @zabaca/zbc apply production walgit-bucket
```

zbc makes the bucket but no key for it. Make one by hand in the Cloudflare
dashboard: open R2, then **Manage API tokens**, and create a token with
**Object Read & Write** on that one bucket only. Cloudflare shows an
**Access Key ID** and a **Secret Access Key** once. Copy both now.

Open the secrets file again:

```bash
sops packages/infra/environments/production/secrets.yaml
```

Add four lines below the two you have. They are the store's address, the
bucket's name (the one you chose in step 4), and the two halves of the key you
just made:

```yaml
WALGIT_S3_ENDPOINT: https://your-account-id.r2.cloudflarestorage.com
WALGIT_S3_BUCKET: acme-walgit-log
WALGIT_S3_ACCESS_KEY_ID: the-access-key-id
WALGIT_S3_SECRET_ACCESS_KEY: the-secret-access-key
```

The six secrets are then:

| Secret | What it is for |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Deploying. |
| `WALGIT_HTTP_TOKENS` | The passwords that may read and push every repository. Comma-separated, so one can be rotated without a window where neither works. |
| `WALGIT_S3_ENDPOINT` | The S3 API address of the store that holds the log. |
| `WALGIT_S3_BUCKET` | The bucket the log is in. |
| `WALGIT_S3_ACCESS_KEY_ID` | The key id for that bucket, made by hand above. |
| `WALGIT_S3_SECRET_ACCESS_KEY` | The secret for that key. |

**Without the four `WALGIT_S3_*` secrets walgit still serves reads from its
local cache but refuses every push.**

The container reads the store over the S3 API, not through an R2 binding, and it
only sees the variables the Worker forwards (`CONTAINER_ENV` in
`shared/container-env.ts`). A secret that is not in that list reaches the Worker
and stops there.

## 6. Deploy

Commit first, because the deploy is named after the commit. `secrets.yaml` is
encrypted, so it is safe to commit; check that it starts with encrypted values
(`ENC[`) before you do.

```bash
git add -A
git commit -m "walgit"
bunx @zabaca/zbc apply production
```

The first deploy builds the image and takes a while. It ends with a
`Deployed:` line holding your server's address. Deploy this way every time,
never with `wrangler deploy` by hand.

walgit counts its requests in Cloudflare's Analytics Engine. If the deploy stops
and says you need to enable Analytics Engine, turn it on in the Cloudflare
dashboard at the address the message gives, then run the last command again.

## 7. Push and clone

Use the password from step 3 and the address from step 6. Smart-HTTP is the only
transport; there is no SSH. A repository is created by the first push to a name
nobody has used.

```bash
TOKEN=the-password-openssl-printed
HOST=acme-git.your-subdomain.workers.dev

cd ..
git init hello && cd hello
git commit --allow-empty -m "first"
git push "https://walgit:$TOKEN@$HOST/hello.git" HEAD:main
git clone "https://walgit:$TOKEN@$HOST/hello.git" ../hello-again
```

The server is running when the push and the clone both succeed. If a push right
after the first deploy fails, wait a few minutes and try again: Cloudflare may
still be setting up the container.

## Settings

All are optional. A setting that is not a secret goes in `workerVars` in
`walgit.ts`, as `{ name: 'WALGIT_SLEEP_AFTER', value: '5m' }`. A secret goes in
`secrets.yaml`, and its name in `workerSecrets`. Run `bunx @zabaca/zbc apply
production` after a change. The README lists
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

## Tearing it down

`wrangler delete` on the Worker does **not** delete its container application.
Run `wrangler containers delete` as well, or the instances stay live:

```bash
cd packages/walgit
export CLOUDFLARE_ACCOUNT_ID=your-account-id
bunx @zabaca/zbc secret exec production --only CLOUDFLARE_API_TOKEN -- bunx wrangler delete acme-git
bunx @zabaca/zbc secret exec production --only CLOUDFLARE_API_TOKEN -- bunx wrangler containers list
bunx @zabaca/zbc secret exec production --only CLOUDFLARE_API_TOKEN -- bunx wrangler containers delete <id>
```

In the first command, put your server name for `acme-git`; without a name it
aims at a Worker called `walgit`. In the last, put the id that `list` prints. The bucket and everything pushed to it stay until you
delete them in the dashboard.

## Operator commands

They need only the bucket secrets, so they run on your machine:

```bash
bunx @zabaca/zbc secret exec production -- bun packages/walgit/src/cli.ts usage
```

- `usage` reports what the bucket holds, and only reads.
- `gc <repo>` reclaims superseded and orphaned objects. **It only reports unless
  given `--yes`.**
`compact` and `verify` work on a copy of the repository on disk, as the server
does. There are more, including `delete` and `expire`, which remove
repositories: see
[The operator CLI](../README.md#the-operator-cli).

## If you already run walgit

**If your deployment still runs the older `WalgitContainer`** (`wrangler
containers list` shows `walgit-walgitcontainer` and no application for
`WalgitDurableContainer`), stay on the copy you have. Do not deploy this version
over it: the in-between release that moves a deployment across is not in it, and
routing to a container application before it exists fails every git request.

**If you copied walgit with zbc before**, with zbc 0.37.2 or older, that copy
has no note of where it came from, so `zbc update walgit` changes nothing in it.
It prints the steps that turn it into one that can be updated, and your own
edits stay.
