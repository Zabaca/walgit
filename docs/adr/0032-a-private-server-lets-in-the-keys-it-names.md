# A private server lets in the keys it names

**Status:** proposed (2026-12-25). Builds on [ADR-0026](./0026-a-name-can-refuse-a-stranger-reading.md) (the Read Challenge and the Reader List) and [ADR-0021](./0021-a-scoped-token-opens-one-repository.md) (what a request is for).

A server that asks for a credential opened to tokens only: the token gate answers first, on the one `Authorization` header, so a key's signature there was refused as a wrong token. `WALGIT_ADMITTED_KEYS` names keys such a server lets in. With it unset, nothing changes.

## What was decided

- **The deployment names the keys**, as `SHA256:` fingerprints. A repository's own lists cannot be the way in: whoever may push to one could then let a stranger into a private server.
- **The token is tried first, then the key.** The fingerprint in the request is looked up in the setting before anything is verified, so a stranger cannot make the server run the verifier. After that only the key the verifier names counts. Everyone else gets the same 401 as before, which is also what makes git ask its credential helper.
- **A key reads only what names it**, as a signer or a reader. A repository with no list is not world-readable to it. Every refusal is one 403 in one set of words, so it does not tell which names exist. A list that cannot be read refuses.
- **Deny by default.** What a request is for is judged by `scopeTargetOf`, as for a scoped token: only a read of one repository goes through.
- **A key pushes by its own signature.** The push certificate must be made by the key the request came in with, so there is one identity per push. Then the Signer List must name it; a reader pushes only Proposals.
- **A key makes a name by claiming it.** A push to a name nobody has also writes a list naming the key. A repository that is there without a list is closed to keys, so nothing already on the server becomes theirs.
- **A token's push is not judged by the list**, or handing a repository to a key would shut out the tokens that use it. The admin token writes any list: that hands a repository over and takes it back. A one-repository write token changes the list only as a signer would.
- **The hooks are told who was let in** (`WALGIT_PUSHER`), per request and never from the process's environment. The rules are asked before the upload and again at the publish.
- **A token is judged by its own grant.** On a server with the setting, a Reader List says which keys may read, not which tokens: the admin token reads everything, a scoped token its own repository.
- **Missing settings are not fatal.** Without `WALGIT_SIGNER_LISTS`, `WALGIT_PUSH_CERT_SEED`, `WALGIT_PRIVATE_REPOS` or the object store nobody is let in by a key, and the server says which at start. This includes the two combinations that otherwise refuse to boot (`WALGIT_PRIVATE_REPOS` without signer lists or a store): here nothing is opened by them, and tokens must go on.

## Consequences

- Removing a key from the setting takes effect when the server restarts with the new value. Removing it from a list takes effect at the next read.
- A signature can be replayed until its nonce expires, at most ten minutes, as in ADR-0026.
- A key cannot merge or use the repository list, MCP or the event stream, so `agentgit watch` needs a token.
- A first push without `--atomic` publishes ref by ref. A push records what it has published, so its later refs are not taken for someone else's repository. One cut off halfway can leave a branch on a name without a list, which only a token can then finish.
- A public server is unchanged.
