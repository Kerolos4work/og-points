import { sanitizeError } from './utils.js';
import { appleWalletStatus, syncAttendeeApple } from './wallet-apple.js';
import { googleWalletStatus, syncAttendeeGoogle } from './wallet-google.js';

export async function syncAttendee(store, attendeeId, providers = ['apple', 'google']) {
  if (!store.getAttendee(attendeeId)) throw new Error('Attendee not found');
  const jobs = [];
  if (providers.includes('apple')) jobs.push(['apple', syncAttendeeApple(store, attendeeId)]);
  if (providers.includes('google')) jobs.push(['google', syncAttendeeGoogle(store, attendeeId)]);
  const results = await Promise.allSettled(jobs.map(([, promise]) => promise));
  const output = {};
  const failures = [];
  results.forEach((result, index) => {
    const provider = jobs[index][0];
    if (result.status === 'fulfilled') output[provider] = result.value;
    else {
      output[provider] = { provider, synced: false, error: sanitizeError(result.reason, 400) };
      failures.push(`${provider}: ${sanitizeError(result.reason, 300)}`);
    }
  });
  if (failures.length > 0) throw Object.assign(new Error(failures.join('; ')), { results: output });
  return output;
}

function retryAt(attempts) {
  const delaySeconds = Math.min(15 * 60, 30 * 2 ** Math.max(0, attempts - 1));
  return new Date(Date.now() + delaySeconds * 1000).toISOString();
}

let processing = false;

export async function processOutbox(store, { limit = 50 } = {}) {
  if (processing) return { processed: 0, failed: 0, skipped: true };
  processing = true;
  const counts = { processed: 0, failed: 0 };
  try {
    const pending = store.pendingOutbox(limit);
    const grouped = new Map();
    for (const event of pending) {
      const events = grouped.get(event.attendee_id) || [];
      events.push(event);
      grouped.set(event.attendee_id, events);
    }

    for (const [attendeeId, events] of grouped) {
      const outboxIds = events.map((event) => event.id);
      // A later event may already have synchronized a newer version. Syncing current DB state is always safe.
      if (!store.getAttendee(attendeeId)) {
        store.markOutboxProcessed(outboxIds);
        counts.processed += outboxIds.length;
        continue;
      }
      try {
        await syncAttendee(store, attendeeId);
        store.markOutboxProcessed(outboxIds);
        counts.processed += outboxIds.length;
      } catch (error) {
        const attempts = Math.max(...events.map((event) => Number(event.attempts || 0))) + 1;
        store.markOutboxFailed(outboxIds, sanitizeError(error, 500), attempts, retryAt(attempts));
        counts.failed += outboxIds.length;
      }
    }
  } finally {
    processing = false;
  }
  return counts;
}

export async function syncAllWallets(store) {
  const attendees = store.db.prepare('SELECT id FROM attendees ORDER BY created_at ASC').all();
  const results = [];
  const failures = [];
  for (const attendee of attendees) {
    try { results.push({ attendeeId: attendee.id, result: await syncAttendee(store, attendee.id) }); }
    catch (error) { failures.push({ attendeeId: attendee.id, error: sanitizeError(error, 500), results: error.results || null }); }
  }
  // Reconciliation is also a retry of older outbox events.
  await processOutbox(store, { limit: 500 }).catch(() => {});
  return { attendees: attendees.length, results, failures };
}

export function walletStatus() {
  return { apple: appleWalletStatus(), google: googleWalletStatus() };
}

let worker = null;

export function startWalletWorker(store, { intervalMs = 30_000 } = {}) {
  if (worker) return worker;
  const run = () => { void processOutbox(store).catch(() => {}); };
  worker = setInterval(run, intervalMs);
  worker.unref?.();
  return worker;
}

export function stopWalletWorker() {
  if (worker) clearInterval(worker);
  worker = null;
}

export function triggerWalletSync(store) {
  void processOutbox(store).catch(() => {});
}
