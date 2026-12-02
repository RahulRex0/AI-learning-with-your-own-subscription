import { storageTransaction } from './db.js';

const sessionBatchSize = 500;
const guestBatchSize = 100;

export function purgeExpiredAccounts() {
  return storageTransaction(async (db) => {
    const sessions = await db.query(`
      DELETE FROM login_sessions WHERE token_hash IN (
        SELECT token_hash FROM login_sessions
        WHERE expires_at <= now()
        ORDER BY expires_at
        LIMIT $1 FOR UPDATE SKIP LOCKED
      )`, [sessionBatchSize]);

    const guests = await db.query(`
      DELETE FROM users WHERE id IN (
        SELECT u.id FROM users u
        WHERE u.email IS NULL AND u.chatgpt_subject IS NULL AND u.created_at <= now() - interval '30 days'
          AND NOT EXISTS (
            SELECT 1 FROM login_sessions s WHERE s.user_id = u.id AND s.expires_at > now()
          )
        ORDER BY u.created_at
        LIMIT $1 FOR UPDATE OF u SKIP LOCKED
      )`, [guestBatchSize]);

    return { expiredSessions: sessions.rowCount ?? 0, expiredGuests: guests.rowCount ?? 0 };
  });
}
