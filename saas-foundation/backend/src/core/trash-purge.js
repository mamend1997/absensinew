import { pool } from '../db.js';

export async function purgeExpiredTrash(now = new Date()) {
  const timestamp = now.toISOString().replace('T', ' ').replace('Z', '');
  const [result] = await pool.execute(
    'DELETE FROM school_trash WHERE expires_at <= ?',
    [timestamp],
  );
  return result.affectedRows;
}

export function startTrashPurgeWorker() {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await purgeExpiredTrash();
    } catch (error) {
      console.error('Pembersihan data kedaluwarsa di kotak sampah gagal:', error);
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(() => void run(), 60 * 60 * 1000);
  timer.unref();
}
