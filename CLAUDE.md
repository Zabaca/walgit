# walgit

A git host where object storage holds the write-ahead log and the repository on
disk is a cache.

## What is here

- `src/` (the container process), `worker/` (the Cloudflare Worker) and
  `shared/` (what both import).
- `agentgit/`: the client, published to npm as `@zabaca/agentgit`.
- `e2e/`: the verification suite.
- `docs/adr/`: the decisions. New ones go here, numbered from 0032 on.
- `CONTEXT.md` and `agentgit/CONTEXT.md`: the glossaries.

## Checks

Run `bun install` first: no lock file is kept.

```sh
bun run typecheck
bun test ./src
```

Then the same two in `agentgit/`. Write `./src`: a bare `src` would also match
`agentgit/src`.

A change runs the typecheck and the tests of the files it touches, not the whole
suites: GitHub runs all of them once it is in.

## Public repository

Everyone can read it. Put no private name, address or path in a file, a file's
name or a commit message. `bun test test/private-names.test.ts` checks for the
names and addresses it knows.

## Versions

To cut a version, raise `version` in `package.json`. GitHub tags it once the
tests pass on main.
