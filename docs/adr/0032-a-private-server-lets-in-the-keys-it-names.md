# A private server lets in the keys it names

**Status:** proposed (2026-12-25). Builds on [ADR-0026](./0026-a-name-can-refuse-a-stranger-reading.md) (the Read Challenge and the Reader List) and [ADR-0021](./0021-a-scoped-token-opens-one-repository.md) (what a request is for).

A server that asks for a credential opened to tokens only: the token gate answers first, on the one `Authorization` header, so a key's signature there was refused as a wrong token. `WALGIT_ADMITTED_KEYS` names keys such a server lets in. With it unset, nothing changes.

## What was decided

- **The deployment names the keys**, as `SHA256:` fingerprints. A repository's own lists cannot be the way in: whoever may push to one could then let a stranger into a private server.
- **The token is tried first, then the key.** The fingerprint in the request is looked up in the setting before anything is verified, so a stranger cannot make the server run the verifier. After that only the key the verifier names counts. Everyone else gets the same 401 as before, which is also what makes git ask its credential helper.
- **A key reads only what names it**, as a signer or a reader. A repository with no list is not world-readable to it. Every refusal is one 403 in one set of words, so it does not tell which names exist. A list that cannot be read refuses.
- **Deny by default.** What a request is for is judged by `scopeTargetOf`, as for a scoped token: only a read of one repository goes through.
- **A key does not push yet.** That needs its own decision about which signature a push is judged by.
- **A token is judged by its own grant.** On a server with the setting, a Reader List says which keys may read, not which tokens: the admin token reads everything, a scoped token its own repository.
- **Missing settings are not fatal.** Without `WALGIT_SIGNER_LISTS`, `WALGIT_PUSH_CERT_SEED`, `WALGIT_PRIVATE_REPOS` or the object store nobody is let in by a key, and the server says which at start. This includes the two combinations that otherwise refuse to boot (`WALGIT_PRIVATE_REPOS` without signer lists or a store): here nothing is opened by them, and tokens must go on.

## Consequences

- Removing a key from the setting takes effect when the server restarts with the new value. Removing it from a list takes effect at the next read.
- A signature can be replayed until its nonce expires, at most ten minutes, as in ADR-0026.
- A key cannot use the repository list, MCP or the event stream, so `agentgit watch` needs a token.
- A public server is unchanged.
