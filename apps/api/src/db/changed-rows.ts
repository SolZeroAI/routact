/**
 * Compares the rows a rollup worked out with the ones it stored last time, so it writes only what
 * changed rather than deleting and inserting them all again: D1 bills every row written, and its
 * indexes' rows too. `changed` holds the rows that are new or differ in any compared field, `gone`
 * the stored rows whose key no longer comes up.
 */
export function changedRows<T extends object>(
  stored: T[],
  found: T[],
  key: (row: T) => string,
  fields: (keyof T)[],
) {
  const before = new Map(stored.map((row) => [key(row), row]));

  const changed = found.filter((row) => {
    const id = key(row);
    const was = before.get(id);
    before.delete(id);

    return !was || fields.some((field) => was[field] !== row[field]);
  });

  return { changed, gone: [...before.values()] };
}

/**
 * Statements that each bind up to `size` rows as one JSON parameter, after `binds`, for SQL that
 * reads them with json_each: a few thousand rows per D1 query. None when there are no rows.
 */
export function jsonStatements(
  d1: D1Database,
  query: string,
  rows: unknown[],
  binds: unknown[],
  size = 2000,
) {
  const statements: D1PreparedStatement[] = [];

  for (let i = 0; i < rows.length; i += size)
    statements.push(d1.prepare(query).bind(...binds, JSON.stringify(rows.slice(i, i + size))));

  return statements;
}
