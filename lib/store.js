import {
  HttpError,
  id,
  isValidEmail,
  memberCheckInPayload,
  normalizeMemberNumber,
  nowIso,
  optionalString,
  parseInteger,
  sanitizeError,
  trimString,
} from './utils.js';
import { transaction } from './db.js';

const MEMBER_NUMBER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const EVENT_STATUSES = new Set(['draft', 'scheduled', 'completed', 'cancelled']);

function parseTimestamp(value, name) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') throw new HttpError(400, `${name} must be an ISO timestamp`, 'VALIDATION');
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new HttpError(400, `${name} must be a valid timestamp`, 'VALIDATION');
  return date.toISOString();
}

function memberNumberValue(value, { required = false } = {}) {
  const memberNumber = normalizeMemberNumber(trimString(value, 'memberNumber', { required, max: 60 }));
  if (!memberNumber) return required ? (() => { throw new HttpError(400, 'memberNumber is required', 'VALIDATION'); })() : null;
  if (!MEMBER_NUMBER_PATTERN.test(memberNumber)) {
    throw new HttpError(400, 'memberNumber may contain letters, numbers, dots, underscores, and hyphens only', 'VALIDATION');
  }
  return memberNumber;
}

function generatedMemberNumber(db) {
  const row = db.prepare('SELECT COUNT(*) AS count FROM attendees').get();
  let sequence = Number(row?.count || 0) + 1;
  let candidate;
  do {
    candidate = `M-${String(sequence).padStart(4, '0')}`;
    sequence += 1;
  } while (db.prepare('SELECT 1 FROM attendees WHERE member_number = ? COLLATE NOCASE').get(candidate));
  return candidate;
}

function getRawAttendee(db, attendeeId) {
  return db.prepare('SELECT * FROM attendees WHERE id = ?').get(attendeeId);
}

function requireAttendee(db, attendeeId) {
  const attendee = getRawAttendee(db, attendeeId);
  if (!attendee) throw new HttpError(404, 'Attendee not found', 'NOT_FOUND');
  return attendee;
}

function requireEvent(db, eventId) {
  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId);
  if (!event) throw new HttpError(404, 'Event not found', 'NOT_FOUND');
  return event;
}

function recordAudit(db, { actor = 'admin', action, targetType, targetId, before = null, after = null }) {
  db.prepare(`
    INSERT INTO audit_log (id, actor, action, target_type, target_id, before_json, after_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id(),
    actor || 'admin',
    action,
    targetType,
    targetId || null,
    before == null ? null : JSON.stringify(before),
    after == null ? null : JSON.stringify(after),
    nowIso(),
  );
}

function queueWalletSyncInTransaction(db, attendeeId, reason) {
  db.prepare(`
    INSERT INTO wallet_outbox (id, attendee_id, reason, created_at, next_attempt_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(id(), attendeeId, reason, nowIso(), nowIso());
}

function insertPoint(db, {
  attendeeId,
  eventId = null,
  delta,
  type,
  reason,
  createdBy = 'admin',
  idempotencyKey = id(),
  reversalOf = null,
}) {
  const point = {
    id: id(),
    attendee_id: attendeeId,
    event_id: eventId,
    delta,
    type,
    reason,
    created_by: createdBy,
    created_at: nowIso(),
    idempotency_key: idempotencyKey,
    reversal_of: reversalOf,
  };
  db.prepare(`
    INSERT INTO point_entries
      (id, attendee_id, event_id, delta, type, reason, created_by, created_at, idempotency_key, reversal_of)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    point.id,
    point.attendee_id,
    point.event_id,
    point.delta,
    point.type,
    point.reason,
    point.created_by,
    point.created_at,
    point.idempotency_key,
    point.reversal_of,
  );
  return point;
}

function balance(db, attendeeId) {
  const row = db.prepare('SELECT COALESCE(SUM(delta), 0) AS balance FROM point_entries WHERE attendee_id = ?').get(attendeeId);
  return Number(row?.balance || 0);
}

function attendanceCount(db, attendeeId) {
  const row = db.prepare("SELECT COUNT(*) AS count FROM attendance WHERE attendee_id = ? AND status = 'attended'").get(attendeeId);
  return Number(row?.count || 0);
}

function lastCheckIn(db, attendeeId) {
  const row = db.prepare("SELECT MAX(checked_in_at) AS last_check_in FROM attendance WHERE attendee_id = ? AND status = 'attended'").get(attendeeId);
  return row?.last_check_in || null;
}

function attendeeProjection(db, attendee) {
  return {
    ...attendee,
    points_balance: balance(db, attendee.id),
    attendance_count: attendanceCount(db, attendee.id),
    last_check_in: lastCheckIn(db, attendee.id),
  };
}

function updateAttendeeShape(row) {
  return row ? { ...row } : row;
}

export function createStore(db) {
  function createAttendee(input = {}, actor = 'admin') {
    const name = trimString(input.name, 'name', { required: true, max: 120 });
    const emailRaw = optionalString(input.email, 'email', 180);
    const email = emailRaw ? emailRaw.toLowerCase() : null;
    if (!isValidEmail(email)) throw new HttpError(400, 'email must be valid', 'VALIDATION');
    const memberNumber = memberNumberValue(input.memberNumber, {}) || generatedMemberNumber(db);
    const timestamp = nowIso();
    const attendee = {
      id: id(),
      name,
      email,
      member_number: memberNumber,
      created_at: timestamp,
      updated_at: timestamp,
    };
    try {
      db.prepare(`
        INSERT INTO attendees (id, name, email, member_number, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(attendee.id, attendee.name, attendee.email, attendee.member_number, attendee.created_at, attendee.updated_at);
    } catch (error) {
      if (String(error?.message || '').includes('UNIQUE')) throw new HttpError(409, 'memberNumber or email already exists', 'CONFLICT');
      throw error;
    }
    recordAudit(db, { actor, action: 'attendee.created', targetType: 'attendee', targetId: attendee.id, after: attendee });
    return attendeeProjection(db, attendee);
  }

  function updateAttendee(attendeeId, input = {}, actor = 'admin') {
    return transaction(db, () => {
      const before = requireAttendee(db, attendeeId);
      const updates = {};
      if (Object.hasOwn(input, 'name')) updates.name = trimString(input.name, 'name', { required: true, max: 120 });
      if (Object.hasOwn(input, 'email')) {
        const emailRaw = optionalString(input.email, 'email', 180);
        const email = emailRaw ? emailRaw.toLowerCase() : null;
        if (!isValidEmail(email)) throw new HttpError(400, 'email must be valid', 'VALIDATION');
        updates.email = email;
      }
      if (Object.hasOwn(input, 'memberNumber')) updates.member_number = memberNumberValue(input.memberNumber, { required: true });
      if (Object.keys(updates).length === 0) return attendeeProjection(db, before);

      const merged = { ...before, ...updates, updated_at: nowIso() };
      try {
        db.prepare(`
          UPDATE attendees SET name = ?, email = ?, member_number = ?, updated_at = ? WHERE id = ?
        `).run(merged.name, merged.email, merged.member_number, merged.updated_at, attendeeId);
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE')) throw new HttpError(409, 'memberNumber or email already exists', 'CONFLICT');
        throw error;
      }
      recordAudit(db, { actor, action: 'attendee.updated', targetType: 'attendee', targetId: attendeeId, before, after: merged });
      if (updates.name != null || updates.member_number != null) queueWalletSyncInTransaction(db, attendeeId, 'attendee_profile_changed');
      return attendeeProjection(db, merged);
    });
  }

  function listAttendees(search = '') {
    const q = `%${String(search || '').trim().replace(/[!%_]/g, (match) => `!${match}`)}%`;
    const attendees = db.prepare(`
      SELECT * FROM attendees
      WHERE name LIKE ? ESCAPE '!' OR email LIKE ? ESCAPE '!' OR member_number LIKE ? ESCAPE '!'
      ORDER BY created_at DESC
      LIMIT 500
    `).all(q, q, q);
    return attendees.map((attendee) => attendeeProjection(db, attendee));
  }

  function getAttendee(attendeeId) {
    const attendee = getRawAttendee(db, attendeeId);
    return attendee ? attendeeProjection(db, attendee) : null;
  }

  function getAttendeeByMemberNumber(memberNumber) {
    const normalized = normalizeMemberNumber(memberNumber);
    if (!normalized) return null;
    const attendee = db.prepare('SELECT * FROM attendees WHERE member_number = ? COLLATE NOCASE').get(normalized);
    return attendee ? attendeeProjection(db, attendee) : null;
  }

  function getAttendeeDetail(attendeeId) {
    const attendee = getAttendee(attendeeId);
    if (!attendee) return null;
    const attendance = db.prepare(`
      SELECT a.*, e.title AS event_title, e.starts_at AS event_starts_at, e.location AS event_location, e.points_value AS event_points_value
      FROM attendance a JOIN events e ON e.id = a.event_id
      WHERE a.attendee_id = ?
      ORDER BY a.checked_in_at DESC
      LIMIT 200
    `).all(attendeeId);
    const pointEntries = db.prepare(`
      SELECT p.*, e.title AS event_title
      FROM point_entries p LEFT JOIN events e ON e.id = p.event_id
      WHERE p.attendee_id = ?
      ORDER BY p.created_at DESC
      LIMIT 300
    `).all(attendeeId);
    const walletPasses = db.prepare('SELECT provider, status, last_synced_at, last_error, created_at, updated_at FROM wallet_passes WHERE attendee_id = ?').all(attendeeId);
    return { ...attendee, attendance, point_entries: pointEntries, wallet_passes: walletPasses };
  }

  function createEvent(input = {}, actor = 'admin') {
    const title = trimString(input.title, 'title', { required: true, max: 180 });
    const startsAt = parseTimestamp(input.startsAt, 'startsAt');
    const endsAt = parseTimestamp(input.endsAt, 'endsAt');
    if (startsAt && endsAt && new Date(endsAt) < new Date(startsAt)) throw new HttpError(400, 'endsAt must be after startsAt', 'VALIDATION');
    const location = optionalString(input.location, 'location', 240);
    const pointsValue = parseInteger(input.pointsValue ?? input.points_value ?? 1, 'pointsValue', { min: 0, max: 10000, defaultValue: 1 });
    const status = input.status == null || input.status === '' ? 'scheduled' : String(input.status);
    if (!EVENT_STATUSES.has(status)) throw new HttpError(400, 'status is invalid', 'VALIDATION');
    const timestamp = nowIso();
    const event = {
      id: id(),
      title,
      starts_at: startsAt,
      ends_at: endsAt,
      location,
      points_value: pointsValue,
      status,
      created_at: timestamp,
      updated_at: timestamp,
    };
    db.prepare(`
      INSERT INTO events (id, title, starts_at, ends_at, location, points_value, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(event.id, event.title, event.starts_at, event.ends_at, event.location, event.points_value, event.status, event.created_at, event.updated_at);
    recordAudit(db, { actor, action: 'event.created', targetType: 'event', targetId: event.id, after: event });
    return event;
  }

  function updateEvent(eventId, input = {}, actor = 'admin') {
    const before = requireEvent(db, eventId);
    const updates = {};
    if (Object.hasOwn(input, 'title')) updates.title = trimString(input.title, 'title', { required: true, max: 180 });
    if (Object.hasOwn(input, 'startsAt')) updates.starts_at = parseTimestamp(input.startsAt, 'startsAt');
    if (Object.hasOwn(input, 'endsAt')) updates.ends_at = parseTimestamp(input.endsAt, 'endsAt');
    if (Object.hasOwn(input, 'location')) updates.location = optionalString(input.location, 'location', 240);
    if (Object.hasOwn(input, 'pointsValue')) updates.points_value = parseInteger(input.pointsValue, 'pointsValue', { min: 0, max: 10000 });
    if (Object.hasOwn(input, 'points_value')) updates.points_value = parseInteger(input.points_value, 'points_value', { min: 0, max: 10000 });
    if (Object.hasOwn(input, 'status')) {
      if (!EVENT_STATUSES.has(String(input.status))) throw new HttpError(400, 'status is invalid', 'VALIDATION');
      updates.status = String(input.status);
    }
    const merged = { ...before, ...updates, updated_at: nowIso() };
    if (merged.starts_at && merged.ends_at && new Date(merged.ends_at) < new Date(merged.starts_at)) {
      throw new HttpError(400, 'endsAt must be after startsAt', 'VALIDATION');
    }
    db.prepare(`
      UPDATE events SET title=?, starts_at=?, ends_at=?, location=?, points_value=?, status=?, updated_at=? WHERE id=?
    `).run(merged.title, merged.starts_at, merged.ends_at, merged.location, merged.points_value, merged.status, merged.updated_at, eventId);
    recordAudit(db, { actor, action: 'event.updated', targetType: 'event', targetId: eventId, before, after: merged });
    return merged;
  }

  function listEvents() {
    return db.prepare(`
      SELECT e.*,
        (SELECT COUNT(*) FROM attendance a WHERE a.event_id=e.id AND a.status='attended') AS checked_in_count
      FROM events e
      ORDER BY COALESCE(e.starts_at, e.created_at) DESC
      LIMIT 300
    `).all();
  }

  function getEvent(eventId) {
    return db.prepare('SELECT * FROM events WHERE id=?').get(eventId) || null;
  }

  function listEventAttendance(eventId) {
    requireEvent(db, eventId);
    return db.prepare(`
      SELECT a.*, at.name AS attendee_name, at.member_number, at.email
      FROM attendance a JOIN attendees at ON at.id=a.attendee_id
      WHERE a.event_id=? AND a.status='attended'
      ORDER BY a.checked_in_at ASC
    `).all(eventId);
  }

  function checkIn(input = {}) {
    const attendeeId = trimString(input.attendeeId ?? input.attendee_id, 'attendeeId', { required: true, max: 100 });
    const eventId = trimString(input.eventId ?? input.event_id, 'eventId', { required: true, max: 100 });
    const actor = trimString(input.actor ?? input.createdBy ?? 'admin', 'actor', { max: 120 }) || 'admin';
    const source = trimString(input.source || 'admin', 'source', { max: 50 }) || 'admin';
    const requestedIdempotencyKey = optionalString(input.idempotencyKey, 'idempotencyKey', 200);

    return transaction(db, () => {
      const attendee = requireAttendee(db, attendeeId);
      const event = requireEvent(db, eventId);
      const existing = db.prepare('SELECT * FROM attendance WHERE attendee_id=? AND event_id=?').get(attendeeId, eventId);

      if (existing?.status === 'attended') {
        return { status: 'already_checked_in', checkIn: existing, check_in: existing, attendeeId, eventId, balance: balance(db, attendeeId), pointsAwarded: 0 };
      }

      const checkInId = existing?.id || id();
      const checkedInAt = nowIso();
      if (existing) {
        db.prepare("UPDATE attendance SET checked_in_at=?, checked_in_by=?, source=?, status='attended' WHERE id=?")
          .run(checkedInAt, actor, source, checkInId);
      } else {
        db.prepare(`
          INSERT INTO attendance (id, attendee_id, event_id, checked_in_at, checked_in_by, source, status)
          VALUES (?, ?, ?, ?, ?, ?, 'attended')
        `).run(checkInId, attendeeId, eventId, checkedInAt, actor, source);
      }

      let pointEntry = null;
      if (Number(event.points_value) > 0) {
        let pointIdempotencyKey = requestedIdempotencyKey || id();
        if (requestedIdempotencyKey && db.prepare('SELECT 1 FROM point_entries WHERE idempotency_key=?').get(pointIdempotencyKey)) {
          pointIdempotencyKey = `${requestedIdempotencyKey}:${id()}`;
        }
        pointEntry = insertPoint(db, {
          attendeeId,
          eventId,
          delta: Number(event.points_value),
          type: 'attendance',
          reason: `Attendance: ${event.title}`,
          createdBy: actor,
          idempotencyKey: pointIdempotencyKey,
        });
      }

      const checkInRecord = db.prepare('SELECT * FROM attendance WHERE id=?').get(checkInId);
      recordAudit(db, {
        actor,
        action: existing ? 'attendance.rechecked' : 'attendance.checked_in',
        targetType: 'attendance',
        targetId: checkInId,
        before: existing,
        after: checkInRecord,
      });
      queueWalletSyncInTransaction(db, attendeeId, 'check_in');
      return {
        status: 'checked_in',
        checkIn: checkInRecord,
        check_in: checkInRecord,
        attendeeId,
        eventId,
        attendeeName: attendee.name,
        eventTitle: event.title,
        pointEntry,
        point_entry: pointEntry,
        pointsAwarded: pointEntry?.delta || 0,
        points_awarded: pointEntry?.delta || 0,
        balance: balance(db, attendeeId),
      };
    });
  }

  function checkInByMember(input = {}) {
    const rawMemberNumber = trimString(input.memberNumber ?? input.member_number, 'memberNumber', { required: true, max: 80 });
    const memberNumber = normalizeMemberNumber(rawMemberNumber);
    const attendee = db.prepare('SELECT * FROM attendees WHERE member_number=? COLLATE NOCASE').get(memberNumber);
    if (!attendee) throw new HttpError(404, 'Attendee not found for member number', 'NOT_FOUND');
    return checkIn({ ...input, attendeeId: attendee.id });
  }

  function cancelCheckIn(checkInId, actor = 'admin') {
    return transaction(db, () => {
      const checkInRecord = db.prepare('SELECT * FROM attendance WHERE id=?').get(checkInId);
      if (!checkInRecord) throw new HttpError(404, 'Check-in not found', 'NOT_FOUND');
      if (checkInRecord.status !== 'attended') return { status: 'not_checked_in', checkIn: checkInRecord, balance: balance(db, checkInRecord.attendee_id) };
      const attendeeId = checkInRecord.attendee_id;

      db.prepare("UPDATE attendance SET status='cancelled' WHERE id=?").run(checkInId);

      // Reverse the most recent unreversed attendance award for this attendee/event.
      const originalPoint = db.prepare(`
        SELECT p.* FROM point_entries p
        WHERE p.attendee_id=? AND p.event_id=? AND p.type='attendance' AND p.delta > 0
          AND NOT EXISTS (SELECT 1 FROM point_entries r WHERE r.reversal_of=p.id)
        ORDER BY p.created_at DESC
        LIMIT 1
      `).get(attendeeId, checkInRecord.event_id);

      let reversal = null;
      if (originalPoint) {
        reversal = insertPoint(db, {
          attendeeId,
          eventId: checkInRecord.event_id,
          delta: -Number(originalPoint.delta),
          type: 'reversal',
          reason: 'Attendance check-in cancelled',
          createdBy: actor,
          idempotencyKey: `reversal:${originalPoint.id}`,
          reversalOf: originalPoint.id,
        });
      }

      const after = db.prepare('SELECT * FROM attendance WHERE id=?').get(checkInId);
      recordAudit(db, { actor, action: 'attendance.check_in_cancelled', targetType: 'attendance', targetId: checkInId, before: checkInRecord, after });
      queueWalletSyncInTransaction(db, attendeeId, 'check_in_cancelled');
      return { status: 'cancelled', checkIn: after, check_in: after, reversal, balance: balance(db, attendeeId) };
    });
  }

  function addPoints(attendeeId, input = {}, actor = 'admin') {
    requireAttendee(db, attendeeId);
    const delta = parseInteger(input.delta, 'delta', { min: -1000000, max: 1000000 });
    if (delta === 0) throw new HttpError(400, 'delta must not be zero', 'VALIDATION');
    const reason = trimString(input.reason, 'reason', { required: true, max: 500 });
    const eventId = input.eventId || input.event_id || null;
    if (eventId) requireEvent(db, eventId);
    const type = input.type == null || input.type === '' ? 'adjustment' : String(input.type);
    if (type !== 'adjustment' && type !== 'bonus') throw new HttpError(400, 'type must be adjustment or bonus', 'VALIDATION');
    const createdBy = trimString(input.createdBy ?? actor, 'createdBy', { max: 120 }) || actor;
    const idempotencyKey = optionalString(input.idempotencyKey, 'idempotencyKey', 200) || id();

    return transaction(db, () => {
      const existing = db.prepare('SELECT * FROM point_entries WHERE idempotency_key=?').get(idempotencyKey);
      if (existing) return { status: 'already_processed', pointEntry: existing, point_entry: existing, balance: balance(db, attendeeId) };

      const current = balance(db, attendeeId);
      if (current + delta < 0) throw new HttpError(409, 'Point adjustment would make balance negative', 'NEGATIVE_BALANCE', { current, delta });
      const pointEntry = insertPoint(db, { attendeeId, eventId, delta, type, reason, createdBy, idempotencyKey });
      recordAudit(db, { actor, action: 'points.added', targetType: 'attendee', targetId: attendeeId, before: { balance: current }, after: { balance: current + delta, pointEntry } });
      queueWalletSyncInTransaction(db, attendeeId, 'points_changed');
      return { status: 'added', pointEntry, point_entry: pointEntry, balance: current + delta };
    });
  }

  function listPoints(search = '') {
    const q = `%${String(search || '').trim().replace(/[!%_]/g, (match) => `!${match}`)}%`;
    return db.prepare(`
      SELECT p.*, a.name AS attendee_name, a.member_number, e.title AS event_title
      FROM point_entries p
      JOIN attendees a ON a.id=p.attendee_id
      LEFT JOIN events e ON e.id=p.event_id
      WHERE a.name LIKE ? ESCAPE '!' OR a.member_number LIKE ? ESCAPE '!' OR p.reason LIKE ? ESCAPE '!'
      ORDER BY p.created_at DESC
      LIMIT 500
    `).all(q, q, q);
  }

  function recentCheckIns(limit = 20) {
    return db.prepare(`
      SELECT a.*, at.name AS attendee_name, at.member_number, e.title AS event_title, e.points_value
      FROM attendance a
      JOIN attendees at ON at.id=a.attendee_id
      JOIN events e ON e.id=a.event_id
      WHERE a.status='attended'
      ORDER BY a.checked_in_at DESC
      LIMIT ?
    `).all(limit);
  }

  function summary() {
    const attendeeRow = db.prepare('SELECT COUNT(*) AS count FROM attendees').get();
    const eventRow = db.prepare('SELECT COUNT(*) AS count FROM events').get();
    const checkInRow = db.prepare("SELECT COUNT(*) AS count FROM attendance WHERE status='attended'").get();
    const pointRow = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN delta > 0 THEN delta ELSE 0 END), 0) AS points_awarded,
        COALESCE(SUM(delta), 0) AS current_points
      FROM point_entries
    `).get();
    const totals = db.prepare('SELECT attendee_id, COALESCE(SUM(delta),0) AS points FROM point_entries GROUP BY attendee_id').all();
    const pointsByAttendee = new Map(totals.map((row) => [row.attendee_id, Number(row.points)]));
    const attendees = db.prepare('SELECT id, name, member_number FROM attendees').all();
    const topAttendees = attendees
      .map((attendee) => ({ ...attendee, points_balance: pointsByAttendee.get(attendee.id) || 0, attendance_count: attendanceCount(db, attendee.id) }))
      .sort((a, b) => b.points_balance - a.points_balance || a.name.localeCompare(b.name))
      .slice(0, 8);
    const walletFailures = db.prepare("SELECT COUNT(*) AS count FROM wallet_passes WHERE status='failed'").get();
    const outboxFailures = db.prepare('SELECT COUNT(*) AS count FROM wallet_outbox WHERE processed_at IS NULL AND last_error IS NOT NULL').get();
    return {
      total_attendees: Number(attendeeRow?.count || 0),
      total_events: Number(eventRow?.count || 0),
      total_check_ins: Number(checkInRow?.count || 0),
      points_awarded: Number(pointRow?.points_awarded || 0),
      current_points: Number(pointRow?.current_points || 0),
      wallet_sync_failures: Number(walletFailures?.count || 0) + Number(outboxFailures?.count || 0),
      recent_check_ins: recentCheckIns(12),
      top_attendees: topAttendees,
    };
  }

  function getWalletPass(provider, attendeeId) {
    return db.prepare('SELECT * FROM wallet_passes WHERE provider=? AND attendee_id=?').get(provider, attendeeId) || null;
  }

  function ensureWalletPass(provider, attendeeId, providerObjectId, serialNumber, authenticationTokenEncrypted = null) {
    requireAttendee(db, attendeeId);
    const timestamp = nowIso();
    db.prepare(`
      INSERT OR IGNORE INTO wallet_passes
        (id, provider, attendee_id, provider_object_id, serial_number, authentication_token_encrypted, created_at, updated_at, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    `).run(id(), provider, attendeeId, providerObjectId, serialNumber, authenticationTokenEncrypted, timestamp, timestamp);
    return getWalletPass(provider, attendeeId);
  }

  function updateWalletPass(provider, attendeeId, patch = {}) {
    const allowed = ['provider_object_id', 'serial_number', 'authentication_token_encrypted', 'pass_updated_at', 'last_synced_at', 'last_synced_version', 'sync_version', 'status', 'last_error'];
    const entries = Object.entries(patch).filter(([key]) => allowed.includes(key));
    if (entries.length === 0) return getWalletPass(provider, attendeeId);
    const assignments = entries.map(([key]) => `${key}=?`).join(', ');
    db.prepare(`UPDATE wallet_passes SET ${assignments}, updated_at=? WHERE provider=? AND attendee_id=?`)
      .run(...entries.map(([, value]) => value), nowIso(), provider, attendeeId);
    return getWalletPass(provider, attendeeId);
  }

  function markWalletSynced(provider, attendeeId, patch = {}) {
    return updateWalletPass(provider, attendeeId, { ...patch, status: 'synced', last_synced_at: nowIso(), last_error: null });
  }

  function markWalletFailed(provider, attendeeId, error) {
    return updateWalletPass(provider, attendeeId, { status: 'failed', last_error: sanitizeError(error, 400) });
  }

  function touchApplePass(serialNumber) {
    db.prepare(`
      UPDATE wallet_passes
      SET pass_updated_at=?, sync_version=sync_version+1, updated_at=? WHERE provider='apple' AND serial_number=?
    `).run(nowIso(), nowIso(), serialNumber);
  }

  function applePassForSerial(serialNumber) {
    return db.prepare(`
      SELECT p.*, a.id AS attendee_id FROM wallet_passes p JOIN attendees a ON a.id=p.attendee_id
      WHERE p.provider='apple' AND p.serial_number=?
    `).get(serialNumber) || null;
  }

  function pendingOutbox(limit = 50, timestamp = nowIso()) {
    return db.prepare(`
      SELECT * FROM wallet_outbox
      WHERE processed_at IS NULL AND next_attempt_at <= ?
      ORDER BY created_at ASC
      LIMIT ?
    `).all(timestamp, limit);
  }

  function markOutboxProcessed(outboxIds) {
    if (outboxIds.length === 0) return;
    const timestamp = nowIso();
    const statement = db.prepare('UPDATE wallet_outbox SET processed_at=?, last_error=NULL WHERE id=?');
    for (const outboxId of outboxIds) statement.run(timestamp, outboxId);
  }

  function markOutboxFailed(outboxIds, error, attempts = 1, nextAttemptAt = nowIso()) {
    if (outboxIds.length === 0) return;
    const message = sanitizeError(error, 400);
    const statement = db.prepare('UPDATE wallet_outbox SET attempts=?, next_attempt_at=?, last_error=? WHERE id=?');
    for (const outboxId of outboxIds) statement.run(attempts, nextAttemptAt, message, outboxId);
  }

  function queueWalletSync(attendeeId, reason) {
    requireAttendee(db, attendeeId);
    queueWalletSyncInTransaction(db, attendeeId, reason);
  }

  function listOutbox(limit = 100) {
    return db.prepare('SELECT * FROM wallet_outbox ORDER BY created_at DESC LIMIT ?').all(limit);
  }

  function listAuditLog(limit = 100) {
    return db.prepare('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT ?').all(limit);
  }

  return {
    db,
    createAttendee,
    updateAttendee,
    listAttendees,
    getAttendee,
    getAttendeeByMemberNumber,
    getAttendeeDetail,
    createEvent,
    updateEvent,
    listEvents,
    getEvent,
    listEventAttendance,
    checkIn,
    checkInByMember,
    cancelCheckIn,
    addPoints,
    listPoints,
    recentCheckIns,
    summary,
    getWalletPass,
    ensureWalletPass,
    updateWalletPass,
    markWalletSynced,
    markWalletFailed,
    touchApplePass,
    applePassForSerial,
    pendingOutbox,
    markOutboxProcessed,
    markOutboxFailed,
    queueWalletSync,
    listOutbox,
    listAuditLog,
    balance: (attendeeId) => balance(db, attendeeId),
    memberCheckInPayload,
  };
}

// Kept for tests and consumers that need a simple copied row.
export function cloneRow(row) {
  return updateAttendeeShape(row);
}
