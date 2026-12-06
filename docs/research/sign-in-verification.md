# Staff sign-in: what the sources say

Read 2026-11-21. Internal note. Each line is what a primary source says, followed by what the build does about it. Where a source could not be found to say something, that is stated.

## Session limits

| Source | What it says | What the build does |
|---|---|---|
| NIST SP 800-63B Revision 3, section 4.2.3 (AAL2) | Reauthentication SHALL be repeated at least once per 12 hours, and after inactivity lasting 30 minutes or longer. Revision 3 was superseded on 2025-08-01. | Defaults: 12 hours since sign-in at the provider, 30 minutes unused. |
| NIST SP 800-63B-4, section 2.2.3 (AAL2) | An overall timeout SHALL be set and SHOULD be no more than 24 hours. The inactivity timeout SHOULD be no more than 1 hour. | The defaults are inside both. |
| NIST SP 800-63B-4, section 5.2 | The agency documents its session limits. | They are settings (`src/auth/policy.ts`). FEMA's system security plan sets the real values. |
| DHS 4300A, version 13.3 | A 15-minute workstation lock. We found no application session limit in it. | Nothing. A workstation lock is the workstation's job. |

## Session secrets and cookies

| Source | What it says | What the build does |
|---|---|---|
| SP 800-63B-4, section 5.1 | Session secrets carry at least 64 bits of entropy. | 256 random bits. |
| SP 800-63B-4, section 5.1.1 | Cookies SHALL be marked Secure. They SHOULD be HttpOnly, SHOULD use SameSite, and SHOULD use the `__Host-` prefix. Cookie expiry SHALL NOT be relied on for session timeouts. | Secure and `__Host-` whenever the screen is reached over https; HttpOnly and SameSite=Lax always. The cookie carries no lifetime; limits are checked on the server at every request. Over plain http, which the screen accepts only on the loopback address, the cookie is not Secure. |
| Either revision | Neither says, in words we could find, that session secrets must not appear in URLs. | The token is never put in an address anyway. |

## The sign-in protocol

| Source | What it says | What the build does |
|---|---|---|
| RFC 9700, section 2.1.1 | Clients use PKCE with the authorization code flow. | PKCE with S256 on every sign-in. The screen will not start against a provider that publishes its methods and leaves S256 out. |
| OpenID Connect Core, section 3.1.3.7 | How an ID token is validated: issuer, audience, signature, expiry, nonce, and `auth_time` when a maximum age was asked for. | Done by `openid-client` 6.8.9. The signature is checked only because the build calls the library's `enableNonRepudiationChecks`; without that call the library accepts a token from the token endpoint unverified, as section 3.1.3.7 step 6 permits (read in the library source, `build/index.js`, 2026-11-22). Its author has certified, under the OpenID Foundation's certification programme, that it conforms to the Basic Relying Party profile (the library's README; the programme is self-certification against the Foundation's test suite, not an audit by the Foundation). Tested here with tokens altered one claim at a time and with a token signed by a key the provider does not publish (`test/integration/sign-in.test.ts`). The wrong-key test was seen to fail with the call removed. |
| OMB M-22-09 | Agency staff use phishing-resistant multi-factor authentication. | The screen can require an assurance level (`--acr`) and refuses a sign-in the provider does not say met it. Which value FEMA's provider uses for a PIV sign-in is not known to us. |

## Login.gov, from its developer documentation

- `private_key_jwt` is "preferred for web apps". Built: `--client-key`.
- `nonce` and `state` of at least 22 characters. The library's are 43.
- `acr_values` is required. Values include `urn:acr.login.gov:auth-only`, `http://idmanagement.gov/ns/assurance/aal/2`, the same with `?phishing_resistant=true`, and with `?hspd12=true`. Built: `--acr`, any number.
- `prompt`, if sent, must be `select_account`. Built: `--prompt`.
- Sign-out is `/openid_connect/logout` with `client_id`, `post_logout_redirect_uri` and an optional `state`. That is what the build sends.

**Not established:** that FEMA staff may use Login.gov for an internal system, or that this project could get the interagency agreement Login.gov requires. None of the above has been run against Login.gov, its sandbox included.

## How FEMA staff sign in today

FEMA privacy impact assessments from 2018 to 2022 describe staff signing in with a PIV card through FEMA's single sign-on (FEIMS, and the Authentication and Provisioning Service). We did not find a statement of whether that service offers OpenID Connect or only SAML. If it is SAML only, this build's sign-in would need a SAML path or a broker in front of it. That is an open question for FEMA, recorded in `docs/ASSUMPTIONS.md`.

## NIST SP 800-53 Revision 5 controls this touches

Listed so an assessor knows where to look. This is not a claim that any control is met.

AC-2 (account management), AC-7 (unsuccessful logon attempts: not built), AC-11 and AC-12 (session lock and termination), AU-2 (event logging), IA-2 with enhancements (1), (2), (8) and (12) (identification and authentication of staff, multi-factor, replay resistance, PIV), IA-8 (non-organizational users: not built), IA-11 (re-authentication), SC-23 (session authenticity).
