-- The login that runs the migrations, and makes disasters and their setup,
-- does that work as dlth_app (SET LOCAL ROLE, src/registry/repository.ts).
-- A superuser may take any role, which is why this was never needed on the
-- local database. On a host where the owner is not a superuser (Neon, for the
-- hosted demo), PostgreSQL 16 and later give the creator of a role the right
-- to administer it but not to take it, so SET ROLE was refused. This gives the
-- migrating login membership of the two roles it acts as, and nothing more.
GRANT dlth_app TO CURRENT_USER;
GRANT dlth_admin TO CURRENT_USER;
