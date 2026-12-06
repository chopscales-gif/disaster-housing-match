# Staff sign-in

Who is using a staff screen, proved by an outside identity provider, and whether an administrator has let them into this disaster.

This layer holds no passwords and checks none. It covers staff. Owners sign in with the same OpenID Connect code to their own screen (`src/owner/README.md`), with sessions of their own and no grant.

## How it works

1. **An administrator gives a person access** to one disaster in one role, reviewer or caseworker, on the administrator screen (`src/admin/README.md`) or with `npm run auth:grant -- --role ...` on the owner's login. The administrator role itself is given only on the command line. The person is named by what their identity provider calls them: its issuer address and their subject there. Never by email, which can be reassigned. The administrator also gives the name their decisions will be recorded under, and by doing so vouches that this subject is that person.
2. **The person signs in at the identity provider.** The screen sends them there with OpenID Connect (authorization code flow, PKCE with S256, a state and a nonce) and asks that the sign-in be no older than the session limit.
3. **The provider sends them back** and the screen checks what it says: signature, issuer, audience, expiry, nonce, when the person signed in, and (if the screen was started with `--acr`) how strongly. The protocol checks are the `openid-client` library's work. Nothing here verifies a signature by hand. The library is told to check the identity token's signature against the provider's published keys (`enableNonRepudiationChecks`); by default it would not, because the token arrives straight from the provider over TLS.
   A provider that gives the time of sign-in only in its userinfo response, as Login.gov documents, is read there instead when the screen is started with `--auth-time-from-userinfo` (`authTimeFromUserInfo`): the library asks userinfo for the same subject, `max_age` is not sent, and the age is checked here.
   A return is accepted once, and only for a sign-in this screen started in the last 10 minutes. Anything else is answered without asking the provider and without writing a record.
4. **If that issuer and subject have a standing grant on this disaster**, a session starts. Otherwise the person is turned away, shown their issuer and subject to pass to an administrator, and the refusal is recorded.
5. **Every request checks the session again**: that it has not ended, has been used in the last 30 minutes, began no more than 12 hours after the person signed in at the provider, and that the grant still stands. A session that fails is ended in the database, with the reason. For anything that changes something, the check runs inside the same transaction as the change.

Nothing the provider says decides what a person may do. It says who they are. Access is the grant.

## What is recorded

Every decision a signed-in person makes is recorded under `<name the administrator gave> (staff <account id>)`. The account id never changes and tells apart two people with the same name.

| Audit action | When | Recorded under |
|---|---|---|
| `auth.access_granted` | An administrator gives access. | `administrator: <their name>` |
| `auth.access_revoked` | An administrator takes it away. Open sessions end at once, each with its own `auth.session_ended` entry. | `administrator: <their name>` |
| `auth.signed_in` | A session starts. | The person |
| `auth.sign_in_refused` | A sign-in did not complete, or the person has no access. Carries the issuer, subject, email and name the provider gave, when it gave any. | `system: sign-in` |
| `auth.session_ended` | Signed out, idle, expired, access revoked, or replaced by a new sign-in in the same browser. | The person, `system: sign-in` when the screen ended it, or the administrator who revoked |
| `auth.ended_session_presented` | A cookie for a session that had already ended came back. Usually a second tab; possibly a copied cookie. | `system: sign-in` |
| `auth.form_refused` | A signed-in browser sent a form without the right form token. | The person |

The administrator's name is what they typed. Every administrator entry also carries the database login the command ran on (`databaseLogin`), and the grant and account rows record it too; a trigger sets it, so it cannot be typed.

No token, code or key is ever written to the audit log or to a page. Text from the address a browser came back on is never recorded: of a provider's error only a code of lower-case letters and underscores is kept.

## Sessions and cookies

- The session token is 256 random bits. The database holds only its SHA-256, so a copy of the database signs no one in.
- A session is never deleted, and once ended it cannot be changed, by the application or the owner (a trigger refuses). Accounts and grants are never deleted either: an account's issuer and subject cannot change, and the only change a grant allows is being taken away, once.
- The cookie is `HttpOnly`, `SameSite=Lax`, `Path=/`, and carries no lifetime: the limits are enforced on the server at every request. Over https it is also `Secure` and named `__Host-dlth_session`, which stops any other host name setting it.
- Forms carry a token worked out from the session token (HMAC-SHA-256). It cannot be turned back into the session token, and one session's form token is refused in another.
- Signing in again ends the session the browser had. Signing out ends the session here and then sends the person to the provider's sign-out page, if it publishes one.

The limits are settings (`policy.ts`), 30 minutes unused and 12 hours since sign-in by default. The basis is in that file and in `docs/research/sign-in-verification.md`.

## Commands

```
# as the owner (DATABASE_URL)
npm run auth:grant  -- --disaster <number> --role <reviewer or caseworker> --issuer <provider address> --subject <their identifier there> --name "Their Name" --by "Your Name"
npm run auth:revoke -- --disaster <number> --account <account id> --by "Your Name"
npm run auth:list   -- --disaster <number>     # who has or had access, and the latest sign-ins turned away

# local development only: a stand-in provider that asks for no password
npm run auth:local-provider
```

Granting and revoking run on the owner's login. The login a screen runs under can read accounts and grants and cannot change them, so a fault in a screen cannot let anyone in.

## The stand-in provider

`local-identity-provider.ts` is a small OpenID Connect provider for development and tests. Whoever opens it picks one of a few made-up people. It listens on `127.0.0.1` only, sends people back only to addresses it was told about, and insists on PKCE. The screen accepts a provider without https only when the provider is on this machine. It is not a model of any real provider's behaviour.

## Files

| File | What it does |
|---|---|
| `policy.ts` | The two session limits and their basis. |
| `identity-provider.ts` | Connects to an OpenID Connect provider; starts and completes a sign-in. |
| `sessions.ts` | Accounts, starting a session, checking it on each request, ending it. Runs as the application role inside one disaster. |
| `cookies.ts` | The session cookie and the sign-in-in-progress cookie. Text handling only. |
| `admin.ts` | Giving, taking away and listing access. Runs as the owner. |
| `local-identity-provider.ts` | The stand-in provider. It has a userinfo endpoint, and a mode that leaves the time of sign-in out of the identity token, as Login.gov documents. |
| `web.ts` | What the staff and owner screens share: their address, the check that a form came from their own pages, the headers they send, and the sign-ins in progress. |
| `db/migrations/014_staff_sign_in.sql` | `staff_accounts`, `staff_grants`, `staff_sessions` and their rules. |
| `scripts/auth/` | The commands above. |

## What is not built

- **Sign-in for feeds and other sources.** A feed's record is still taken as that feed's word. Owners sign in on the owner screen (`src/owner/README.md`).
- **Roles other than reviewer, caseworker and administrator.** The administrator screen is built (migration 029, `src/admin/README.md`). A session belongs to the screen it was begun on (`staff_sessions.screen`).
- **Limits on repeated sign-in attempts by address.** The screen keeps at most 10,000 sign-ins in progress and forgets the oldest past that; it does not count attempts per caller. That belongs to the proxy in front of it. See `docs/ASSUMPTIONS.md`.
- **SAML.** Only OpenID Connect.

How this can go wrong, and what has not been tested, is in `docs/ASSUMPTIONS.md` under "Staff sign-in".
