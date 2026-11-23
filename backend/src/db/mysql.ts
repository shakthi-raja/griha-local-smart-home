import mysql from "mysql2/promise";
import type { PoolConnection, ResultSetHeader } from "mysql2/promise";
import { config } from "../config";

/**
 * MySQL pool. The server timezone is +05:30 (Asia/Kolkata) and the
 * mysql2 driver is left on its default "local" timezone so DATETIME
 * values round-trip with the host clock correctly.
 */
export const pool = mysql.createPool({
  host: config.MYSQL_HOST,
  port: config.MYSQL_PORT,
  user: config.MYSQL_USER,
  password: config.MYSQL_PASSWORD,
  database: config.MYSQL_DATABASE,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 200,
  charset: "utf8mb4",
  supportBigNumbers: true,
  dateStrings: false,
});

/** SELECT helper. */
export async function rows<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const [result] = await pool.query(sql, params);
  return result as T[];
}

/** INSERT/UPDATE/DELETE helper. */
export async function exec(sql: string, params: unknown[] = []): Promise<ResultSetHeader> {
  const [result] = await pool.query(sql, params);
  return result as ResultSetHeader;
}

/** Run a function inside a transaction (commit on success, rollback on error). */
export async function withTransaction<T>(fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      /* ignore rollback failure */
    }
    throw err;
  } finally {
    conn.release();
  }
}

export async function pingMysql(): Promise<void> {
  await pool.query("SELECT 1");
}

export async function closeMysql(): Promise<void> {
  await pool.end();
}
