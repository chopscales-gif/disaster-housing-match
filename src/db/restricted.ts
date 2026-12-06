import type pg from 'pg';

/**
 * Refuses a database connection that row-level security does not hold back.
 *
 * Every query the application makes goes through withDisaster(), which becomes
 * dlth_app and is then confined to one disaster. That confinement is the
 * second line of defence only if the login itself has no way around it. A
 * superuser, a role with BYPASSRLS, and the role that owns the tables all read
 * every disaster whatever the policies say.
 *
 * Call this when a long-running service starts. There is no way to switch it
 * off: a service that cannot pass must be given a proper login (a member of
 * dlth_service, see db/migrations/011_service_role.sql).
 */
export async function assertRestrictedConnection(pool: pg.Pool, as: 'dlth_app' | 'dlth_admin' = 'dlth_app'): Promise<void> {
  const other = as === 'dlth_app' ? 'dlth_admin' : 'dlth_app';
  const result = await pool.query<{
    login: string; superuser: boolean; bypass_rls: boolean; create_role: boolean; owns_tables: boolean; reads_tables: boolean; can_become_app: boolean; can_become_other: boolean;
  }>(
    `SELECT current_user::text AS login,
            r.rolsuper AS superuser,
            r.rolbypassrls AS bypass_rls,
            r.rolcreaterole AS create_role,
            EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND pg_has_role(current_user, c.relowner, 'USAGE')) AS owns_tables,
            EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
                       -- PostGIS's own reference table is readable by every login and holds none of our data.
                       AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
                       AND has_table_privilege(current_user, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')) AS reads_tables,
            pg_has_role(current_user, $1, 'SET') AS can_become_app,
            -- Before migration 029 there is no dlth_admin, and so nothing to become.
            (EXISTS (SELECT FROM pg_roles WHERE rolname = $2) AND pg_has_role(current_user, $2, 'SET')) AS can_become_other
       FROM pg_roles r WHERE r.rolname = current_user`,
    [as, other],
  );
  const row = result.rows[0];
  if (!row) throw new Error('Could not read the rights of the database login.');
  const problems: string[] = [];
  if (row.superuser) problems.push('it is a superuser');
  if (row.bypass_rls) problems.push('it bypasses row-level security');
  if (row.create_role) problems.push('it can create roles');
  if (row.owns_tables) problems.push('it owns tables');
  // Rights held directly would be used outside withDisaster(), where no disaster is set.
  if (!row.owns_tables && !row.superuser && row.reads_tables) problems.push('it has rights on tables without becoming dlth_app');
  if (!row.can_become_app) problems.push(`it cannot become ${as}`);
  // Each screen's login can act as its own role only: a staff screen cannot change access, and the administrator screen reads no housing data.
  if (row.can_become_other) problems.push(`it can also become ${other}`);
  if (problems.length > 0) {
    throw new Error(
      `The database login "${row.login}" must not run this service: ${problems.join(', ')}. ` +
        `Connect as a login that is a member of ${as === 'dlth_app' ? 'dlth_service' : 'dlth_admin_service'} and nothing more.`,
    );
  }
}

/** The id of the disaster with this declaration number, or null. Works for a service login, which cannot read the disasters table directly. */
export async function findDisasterId(pool: pg.Pool, declarationNumber: string): Promise<string | null> {
  const result = await pool.query<{ id: string | null }>('SELECT disaster_id_for($1) AS id', [declarationNumber]);
  return result.rows[0]?.id ?? null;
}
