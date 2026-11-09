import pg from 'pg';

export interface BootstrapOptions {
  /** Superuser connection used only to provision roles and the database. */
  adminUrl: string;
  databaseName: string;
  migratorPassword: string;
  appPassword: string;
  workerPassword: string;
}

/**
 * Creates the least-privilege login roles and the application database. No role is a superuser or
 * has BYPASSRLS. Idempotent. In hosted environments this belongs to IaC.
 */
export async function bootstrapDatabase(options: BootstrapOptions): Promise<void> {
  if (!/^[a-z_][a-z0-9_]*$/.test(options.databaseName)) {
    throw new Error('Database name must be a simple lowercase identifier');
  }
  const client = new pg.Client({ connectionString: options.adminUrl });
  await client.connect();
  try {
    await ensureRole(client, 'unyzo_migrator', options.migratorPassword);
    await ensureRole(client, 'unyzo_app', options.appPassword);
    await ensureRole(client, 'unyzo_worker', options.workerPassword);
    const existing = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      options.databaseName,
    ]);
    if (existing.rowCount === 0) {
      await client.query(`CREATE DATABASE ${options.databaseName} OWNER unyzo_migrator`);
    }
    await client.query(`REVOKE ALL ON DATABASE ${options.databaseName} FROM PUBLIC`);
    await client.query(
      `GRANT CONNECT ON DATABASE ${options.databaseName} TO unyzo_app, unyzo_worker`,
    );
  } finally {
    await client.end();
  }
}

async function ensureRole(client: pg.Client, role: string, password: string): Promise<void> {
  const attributes = 'LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT';
  const secret = client.escapeLiteral(password);
  const existing = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  const verb = existing.rowCount === 0 ? 'CREATE' : 'ALTER';
  await client.query(`${verb} ROLE ${role} WITH ${attributes} PASSWORD ${secret}`);
}
