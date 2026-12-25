# Some branches only some keys may move

**Status:** proposed (2026-12-24). Builds on [ADR-0021](./0021-a-scoped-token-opens-one-repository.md) (the key that says it may) and [ADR-0022](./0022-a-host-merge-is-a-push-the-host-makes-where-a-deployment-opts-in.md) (a host merge is a push, so the rule holds it too). Leaves [ADR-0012](./0012-a-name-can-refuse-a-stranger.md) untouched: a Signer List is judged first, exactly as before.

walgit can hold a **Protected Branch**: a branch named per repository in `WALGIT_PROTECTED_BRANCHES`, which only the admin credential, or a Scoped Token carrying `move_protected: true`, may create, move, force or delete. Every other credential does everything else it could before, on every other ref. With the variable unset, nothing about walgit changes.

## Why

A `write` Scoped Token moves every ref of its repository. A host that hands write keys to several agents working on one repository therefore cannot keep its main branch for the one of them that decides what lands on it: any of them can push to it, force it or delete it. Neither rule walgit had answers that. `WALGIT_APPEND_ONLY` is one setting for the whole deployment, lets any key move a branch forward, and refuses a rewrite to everybody. A Signer List is per repository rather than per branch, and needs signed pushes.

## What was decided

- **The deployment names the branches**, as `<repository>:<branch>` entries, exact names, separated by commas or whitespace. No patterns: what is protected should be readable in one line. Not a file in the repository either, which would let whoever can push to a repository decide what is protected in it.
- **The key says whether it may**, in a claim: `move_protected: true`, on a `write` token. Only that boolean grants it. A verifier from before the claim ignores it, so keys can be issued first and the rule turned on afterwards with nobody locked out in between. The claim is for the one repository the token names, and covers all its protected branches.
- **The admin credential may**, as it may everything. It is the way in when the holder of the key is broken.
- **An anonymous push may not**, on a public deployment included. The rule asks what the credential is, never whether the request got past the gate.
- **Refused in `pre-receive`, before anything is uploaded**, as a `remote:` line that names the branch and says to push one's own. A push of several refs with one protected is refused whole.
- **Asked once.** The Signer List is asked again at the publish because it lives in the Index and can change while a pack uploads. Both inputs here are fixed for the life of a push: the setting is the process's environment, and the credential is the request's.
- **The permission reaches the hook as a variable set for that request** (`WALGIT_MOVE_PROTECTED`), never taken from the process's own environment, and its absence means no. The two pushes the host makes itself say so for their caller: a host merge carries the caller's permission, and a seed, which only the admin credential can ask for, carries it.
- **The merge route also refuses up front**, 403 with `error: "protected"`, so nothing is built for a merge that cannot land.
- **A value that cannot be read protects more than it names, never less**, and the server says so at boot. An entry whose repository is readable and whose branch is not protects every branch of that repository. An entry whose repository is not readable, or that may name more than one, protects every branch of every repository. The server still starts: refusing to boot would also take every read away.

## Consequences

- The rule is about moving a branch. Removing a whole repository still removes its protected branches: the admin delete route (the admin credential), the operator CLI (the object store's keys) and the retention sweep, where a deployment sets one. No Scoped Token reaches any of them.
- Tags and every ref outside `refs/heads/` are untouched.
- A name spelled wrong in the setting protects a branch nobody has, which no parser can see. The server's boot line says what it read (`protected=`).
- The setting means something only on a server that has this rule. A rollback to an older one turns the protection off without a word, while the keys that carry the claim keep working.
- On a public deployment git sends a credential from a URL only when it is challenged, which such a deployment never does, so a holder of the claim or of the admin credential sends it as a header (`http.extraHeader`).
- The Issuer now decides who may move a protected branch, by which tokens it puts the claim in. `walgit token mint --move-protected` is the operator's way.
