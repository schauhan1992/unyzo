import { PERMISSIONS, ROLES } from '@unyzo/authorization';
import { schema } from '@unyzo/database';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { afterAll, describe, expect, it } from 'vitest';
import { Fixtures, uuidSequence } from '../support/fixtures.js';

const fixtures = new Fixtures(uuidSequence('a1000000'));

afterAll(() => fixtures.close());

const POSTGRES_TYPE: Record<string, string> = {
  uuid: 'uuid',
  text: 'text',
  jsonb: 'jsonb',
  'timestamp with time zone': 'timestamp with time zone',
  'text[]': 'ARRAY',
  'uuid[]': 'ARRAY',
  'char(3)': 'character',
  'numeric(14, 4)': 'numeric',
  'numeric(18, 4)': 'numeric',
};

describe('Drizzle definitions match the migrated database', () => {
  const tables = Object.values(schema).filter((value) => value instanceof PgTable);

  it('covers the tables it defines', () => {
    expect(tables.length).toBeGreaterThanOrEqual(11);
  });

  it.each(tables.map((table) => [getTableConfig(table).name, table] as const))(
    '%s',
    async (name, table) => {
      const { rows } = await fixtures.admin.query<{
        column_name: string;
        data_type: string;
        is_nullable: string;
      }>(
        `SELECT column_name, data_type, is_nullable FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1`,
        [name],
      );
      const actual = rows
        .map((row) => ({
          name: row.column_name,
          type: row.data_type,
          notNull: row.is_nullable === 'NO',
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const expected = getTableConfig(table)
        .columns.map((column) => ({
          name: column.name,
          type: POSTGRES_TYPE[column.getSQLType()] ?? column.getSQLType(),
          notNull: column.notNull,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      expect(actual).toEqual(expected);
    },
  );
});

describe('the database catalog matches the permission registry', () => {
  it('has exactly the registered permissions', async () => {
    const { rows } = await fixtures.admin.query<{ code: string }>('SELECT code FROM permissions');
    expect(rows.map((row) => row.code).sort()).toEqual([...PERMISSIONS].sort());
  });

  it('has exactly the registered roles, scopes and role permissions', async () => {
    const { rows: roleRows } = await fixtures.admin.query<{ code: string; scope: string }>(
      'SELECT code, scope FROM roles',
    );
    const { rows: pairs } = await fixtures.admin.query<{ role: string; permission: string }>(
      `SELECT r.code AS role, p.code AS permission FROM role_permissions rp
       JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id`,
    );
    const registry = Object.entries(ROLES);

    expect(roleRows.map((r) => `${r.code}:${r.scope}`).sort()).toEqual(
      registry.map(([code, role]) => `${code}:${role.scope}`).sort(),
    );
    expect(pairs.map((p) => `${p.role}:${p.permission}`).sort()).toEqual(
      registry
        .flatMap(([code, role]) =>
          (role.permissions as readonly string[]).map((permission) => `${code}:${permission}`),
        )
        .sort(),
    );
  });
});
