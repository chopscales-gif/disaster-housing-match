# Administrator screen

Where an administrator of one disaster gives and takes away the reviewer and caseworker roles. Built 2026-11-24 (migration 029). Synthetic data only. Never run against a real identity provider.

## Why it is safer than the command line it joins

Before this, access was given only with `npm run auth:grant`, on the database owner's login, which can read and change everything. The administrator screen runs on a login that can become one role, `dlth_admin`, and nothing else. That role:

- reads the disaster, its grants, the accounts that hold them and its own sessions;
- writes audit entries;
- gives or takes away a role only through two database functions, `admin_grant_role` and `admin_revoke_role`, which act on the disaster set for the transaction and on the reviewer and caseworker roles only, and refuse unless the account named as acting holds the administrator role there;
- reads the sign-ins the staff screen turned away through a third function, and no other audit entry;
- reads no unit, record, household, landlord, placement or delivery, and cannot become `dlth_app`.

The screen refuses to start on a login that can become `dlth_app` too, and the staff and owner screens refuse a login that can become `dlth_admin` (`assertRestrictedConnection`).

## Who can do what

| Role | Given by | Opens |
|---|---|---|
| Administrator | The owner's login only (`npm run auth:grant -- --role administrator`) | The administrator screen |
| Reviewer, caseworker | The owner's login, or an administrator on this screen | The staff screen |

- **No administrator can make or remove an administrator,** on the screen or through the database role. A screen that was taken over cannot add administrators or remove the ones who would notice.
- **An administrator cannot give themselves a role.** Checked in the database.
- **A session belongs to one screen** (`staff_sessions.screen`). A session begun on the administrator screen is never accepted by the staff screen, and the other way round. An administrator who is also a reviewer signs in to each screen.
- **Taking away a role** ends the person's staff screen sessions if it was their last staff role on the disaster. It needs a tick to say the administrator means it.

## Owner accounts' unit limits

The page also sets how many units an owner account may offer on the owner screen, for a manager with more than the screen's own limit (migration 030, `src/manager/README.md`). The administrator gives the account number the owner's screen shows, the number, and who the manager is and how they know. For this the role can read owner account numbers and write limits, and nothing else of the owner side.

## The page

One page: who has access now, with a button beside each reviewer and caseworker role to take it away; a form to give a role (the identity provider, the person's identifier there, the name to record their decisions under, the role); the people the staff screen turned away recently, with the identifiers to give them access; and access taken away before.

Every change is recorded in the audit log under the administrator's name and account, and in the grant itself (`granted_by`, `revoked_by`) as `<name> (staff <account id>)`, with the database login it ran on.

## Commands

```
SERVICE_LOGIN_PASSWORD=... npm run db:service-login -- --name dlth_access --admin     # local development only
npm run auth:grant -- --disaster DR-0000 --role administrator --issuer ... --subject ... --name "..." --by "..."
ADMIN_DATABASE_URL=... npm run admin:serve -- --disaster DR-0000 --issuer <provider> --client-id <id> [--acr ...]
npm run admin:a11y      # accessibility scan, in a throwaway database
```

## What is not built

- **A second administrator's approval** for a grant. One administrator acts alone.
- **Changing the name on record** for an account, from the screen.
- **Roles beyond the three,** and roles narrower than "every decision a reviewer can make".
- **Use against a real identity provider,** and use on a network. Like the other screens it listens on this machine only and expects a proxy in front that ends TLS.

How this can go wrong is in `docs/ASSUMPTIONS.md` under "Staff sign-in".
