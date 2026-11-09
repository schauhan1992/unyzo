# ADR-004: Microsoft Entra sign-in and application sessions

- **Status:** Accepted for UNY-003. Not yet exercised against a real Entra tenant.
- **Date:** 2026-11-08
- **PRD references:** Sections 3.1, 4 (Auth), DO 27, DON'T 05, DON'T 17
- **Supersedes:** the generic OIDC bearer provider described in ADR-003

## Context

Unyzo's customers are Microsoft 365 organizations, so their staff already have Entra work accounts.
The owner selected Microsoft Entra as the identity provider. Behaviour below was checked on
2026-11-08 against Microsoft's documentation and its live public metadata at
`login.microsoftonline.com/organizations/v2.0/.well-known/openid-configuration`.

## Decision

### Multi-tenant work accounts only

The app uses the `organizations` authority. Tokens from the personal Microsoft account tenant
(`9188040d-6c67-4c5b-b112-36a304b66dad`) are also rejected in code.

### Identity is tenant plus object ID

`external_identities.issuer` holds the validated `iss`, which contains the tenant ID, and `subject`
holds `oid`. Microsoft says a user in another tenant is a different account, so this never merges
users across tenants. `email`, `preferred_username` and `upn` are never used for matching, because
Microsoft warns they are mutable and can be controlled by tenant administrators. Linking on them
would let an administrator of one tenant impersonate a user of another.

### ID token validation

Beyond signature, audience and expiry, the multi-tenant rules from Microsoft's token validation
guide are enforced:

- `tid` must be a GUID, and `iss` must equal `https://login.microsoftonline.com/{tid}/v2.0` exactly.
- The signing key's own `issuer` property must match after substituting `tid`.
- `nonce` must match the value derived for this sign-in, `ver` must be `2.0`, and only RS256 is
  accepted.

Keys are cached for 24 hours as Microsoft suggests. An unknown key ID triggers one refresh, at most
every 5 minutes, so rotation works without letting bad tokens drive traffic to Microsoft.

### The sign-in flow keeps no server state

The API generates a random flow secret, and the web app stores it in a 10-minute httpOnly cookie.
`state`, `nonce` and the PKCE verifier are all HMACs of that secret. The callback only proceeds if
`state` matches the secret in the browser that began the flow, which blocks login CSRF. There is no
table to clean up, and unauthenticated requests cannot fill one. Replay is limited by Entra's
single-use authorization code and by the nonce.

### Unyzo sessions, not Microsoft tokens

After validation, the API issues an opaque random token and stores only its SHA-256 hash. It does not
request `offline_access`, and it keeps no Microsoft access or refresh tokens, so there are none to
leak. Sessions last 8 hours and can be revoked immediately. This also keeps application sessions
separate from upstream tenant consent, as PRD Section 4 requires.

### MFA is required and checked, but cannot be forced

Sign-in fails with `MFA_REQUIRED` unless `amr` includes `mfa`. Microsoft documents that this value is
emitted only when the user completed MFA. There is no off switch.

**Limit:** a multi-tenant app cannot make a customer's tenant prompt for MFA. That is the customer's
Conditional Access policy. Users without it get a clear message and no session.

`amr` is an optional claim, so the app registration must request it for ID tokens. If it is missing,
every sign-in fails closed. The runbook covers this.

### Invite-only access

A valid Microsoft sign-in is not access. An unknown identity gets no session and sees its tenant and
object IDs to give to an operator. `pnpm db:provision-user` links it to an organization, until the
invitation story exists.

### Direct protocol calls instead of MSAL

Microsoft recommends its libraries over hand-written requests, so this deviation is deliberate. MSAL
for Node does not perform the multi-tenant key-issuer validation above, so that code is needed either
way. What MSAL would add here is building a URL and one POST, along with a token cache this design
exists to avoid. Direct calls can also run against a fake Entra in tests.

**Revisit in Phase 1.** Calling Microsoft Graph needs token acquisition and caching, which is what
MSAL is for, and certificate credentials are easier with it.

## Consequences and known limits

- **Upstream changes lag:** disabling a user in Entra does not end their Unyzo session, which can
  last up to 8 hours. Suspending them in Unyzo takes effect immediately.
- **Sign-in events are logged, not audited:** `audit_events` requires an organization, and sign-in
  happens before one is selected.
- **No idle timeout or session list yet.**
- **Client secret:** it comes from the environment until Key Vault (UNY-007). Microsoft recommends
  certificates over secrets.
- **Federated tenants:** whether `amr` reports `mfa` when a third-party identity provider performed
  MFA is unverified. Those users may be blocked.
- **Public cloud only:** national clouds use different hosts and are not supported.
