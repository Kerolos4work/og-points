import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../lib/db.js';
import { createStore } from '../lib/store.js';
import { csvDocument, csvEscape } from '../lib/utils.js';

function makeStore() { return createStore(createDatabase(':memory:')); }
function makeAttendee(store, name = 'Ada Lovelace') { return store.createAttendee({ name, email: `${name.replace(/\W+/g, '.').toLowerCase()}@example.com` }, 'test'); }
function makeEvent(store, pointsValue = 3) { return store.createEvent({ title: 'Weekly meeting', pointsValue }, 'test'); }

test('check-in inserts attendance and points atomically and returns current balance', () => {
  const store = makeStore(); const attendee = makeAttendee(store); const event = makeEvent(store, 4);
  const result = store.checkIn({ attendeeId: attendee.id, eventId: event.id, actor: 'test' });
  assert.equal(result.status, 'checked_in'); assert.equal(result.pointsAwarded, 4); assert.equal(result.balance, 4);
  const current = store.getAttendee(attendee.id); assert.equal(current.points_balance, 4); assert.equal(current.attendance_count, 1);
  const points = store.listPoints(); assert.equal(points.length, 1); assert.equal(points[0].delta, 4); assert.equal(points[0].type, 'attendance');
  assert.equal(store.listEventAttendance(event.id).length, 1);
});

test('duplicate check-in returns already_checked_in without awarding points again', async () => {
  const store = makeStore(); const attendee = makeAttendee(store); const event = makeEvent(store, 5);
  const first = store.checkIn({ attendeeId: attendee.id, eventId: event.id }); const second = store.checkIn({ attendeeId: attendee.id, eventId: event.id });
  assert.equal(first.status, 'checked_in'); assert.equal(second.status, 'already_checked_in'); assert.equal(second.pointsAwarded, 0); assert.equal(second.balance, 5); assert.equal(store.listPoints().length, 1);
  const concurrentStore = makeStore(); const concurrentAttendee = makeAttendee(concurrentStore); const concurrentEvent = makeEvent(concurrentStore, 2);
  const results = await Promise.all(Array.from({ length: 12 }, () => Promise.resolve().then(() => concurrentStore.checkIn({ attendeeId: concurrentAttendee.id, eventId: concurrentEvent.id }))));
  assert.equal(results.filter((result) => result.status === 'checked_in').length, 1); assert.equal(results.filter((result) => result.status === 'already_checked_in').length, 11); assert.equal(concurrentStore.getAttendee(concurrentAttendee.id).points_balance, 2); assert.equal(concurrentStore.listPoints().length, 1);
});

test('check-in by member accepts raw and QR-payload member numbers', () => {
  const store = makeStore(); const attendee = makeAttendee(store); const event = makeEvent(store);
  const result = store.checkInByMember({ memberNumber: `OGPOINTS:MEMBER:${attendee.member_number}`, eventId: event.id });
  assert.equal(result.attendeeId, attendee.id); assert.equal(store.getAttendee(attendee.id).points_balance, event.points_value);
});

test('check-in on zero-point events still records attendance', () => { const store=makeStore(); const attendee=makeAttendee(store); const event=makeEvent(store,0); const result=store.checkIn({attendeeId:attendee.id,eventId:event.id}); assert.equal(result.pointsAwarded,0); assert.equal(store.getAttendee(attendee.id).attendance_count,1); assert.equal(store.listPoints().length,0); });

test('positive and negative point adjustments are append-only and idempotent', () => {
  const store=makeStore(); const attendee=makeAttendee(store); store.addPoints(attendee.id,{delta:5,reason:'Volunteer bonus'},'admin'); store.addPoints(attendee.id,{delta:-2,reason:'Correction',idempotencyKey:'correction-1'},'admin'); assert.equal(store.balance(attendee.id),3); assert.equal(store.listPoints().length,2); const repeat=store.addPoints(attendee.id,{delta:-2,reason:'Correction',idempotencyKey:'correction-1'},'admin'); assert.equal(repeat.status,'already_processed'); assert.equal(store.balance(attendee.id),3); assert.equal(store.listPoints().length,2); assert.throws(()=>store.addPoints(attendee.id,{delta:0,reason:'No change'}),/nonzero|must not be zero/); assert.throws(()=>store.addPoints(attendee.id,{delta:1.5,reason:'Fraction'}),/integer/); assert.throws(()=>store.addPoints(attendee.id,{delta:-4,reason:'Too far'}),/negative/); assert.throws(()=>store.addPoints(attendee.id,{delta:1,reason:''}),/reason/);
});

test('cancelling check-in adds a reversal rather than rewriting history', () => {
  const store=makeStore(); const attendee=makeAttendee(store); const event=makeEvent(store,7); const checkedIn=store.checkIn({attendeeId:attendee.id,eventId:event.id}); const checkInId=checkedIn.checkIn.id; const cancelled=store.cancelCheckIn(checkInId,'admin'); assert.equal(cancelled.status,'cancelled'); assert.equal(cancelled.balance,0); assert.equal(cancelled.reversal.delta,-7); assert.equal(store.listPoints().length,2); assert.equal(store.listPoints().filter((point)=>point.type==='attendance').length,1); assert.equal(store.listPoints().filter((point)=>point.type==='reversal').length,1); assert.equal(store.getAttendee(attendee.id).attendance_count,0); const attendance=store.db.prepare('SELECT status FROM attendance WHERE id=?').get(checkInId); assert.equal(attendance.status,'cancelled');
});

test('check-in cancellation reverses only the unreversed attendance award', () => { const store=makeStore(); const attendee=makeAttendee(store); const event=makeEvent(store,2); const checkedIn=store.checkIn({attendeeId:attendee.id,eventId:event.id}); store.cancelCheckIn(checkedIn.checkIn.id); assert.equal(store.cancelCheckIn(checkedIn.checkIn.id).status,'not_checked_in'); assert.equal(store.balance(attendee.id),0); assert.equal(store.listPoints().filter((point)=>point.type==='reversal').length,1); });

test('a cancelled check-in can be rechecked without erasing the reversal', () => { const store=makeStore(); const attendee=makeAttendee(store); const event=makeEvent(store,2); const first=store.checkIn({attendeeId:attendee.id,eventId:event.id}); store.cancelCheckIn(first.checkIn.id); const second=store.checkIn({attendeeId:attendee.id,eventId:event.id}); assert.equal(second.status,'checked_in'); assert.equal(second.balance,2); assert.equal(store.listPoints().filter((point)=>point.type==='attendance').length,2); assert.equal(store.listPoints().filter((point)=>point.type==='reversal').length,1); store.cancelCheckIn(first.checkIn.id); assert.equal(store.balance(attendee.id),0); assert.equal(store.listPoints().filter((point)=>point.type==='reversal').length,2); });

test('summary totals, recent check-ins, top attendees, and event rosters reflect committed entries', () => { const store=makeStore(); const a=makeAttendee(store,'Ada'); const b=makeAttendee(store,'Grace'); const event=makeEvent(store,3); store.checkIn({attendeeId:a.id,eventId:event.id}); store.checkIn({attendeeId:a.id,eventId:event.id}); store.addPoints(b.id,{delta:4,reason:'Bonus'}); const summary=store.summary(); assert.equal(summary.total_attendees,2); assert.equal(summary.total_events,1); assert.equal(summary.total_check_ins,1); assert.equal(summary.current_points,7); assert.equal(summary.points_awarded,7); assert.equal(summary.top_attendees[0].id,b.id); assert.equal(summary.recent_check_ins[0].event_title,event.title); assert.equal(store.listEvents()[0].checked_in_count,1); });

test('attendee creation, updating, validation, uniqueness, and outbox changes', () => { const store=makeStore(); const attendee=makeAttendee(store); assert.match(attendee.member_number,/^M-\d+/); assert.throws(()=>store.createAttendee({name:'Another',memberNumber:attendee.member_number}),/already exists/); const other=store.createAttendee({name:'Grace Hopper',memberNumber:'G-1'}); assert.throws(()=>store.updateAttendee(other.id,{memberNumber:attendee.member_number}),/already exists/); const updated=store.updateAttendee(other.id,{name:'Grace',email:'GRACE@example.com'}); assert.equal(updated.name,'Grace'); assert.equal(updated.email,'grace@example.com'); assert.ok(store.listOutbox().some((event)=>event.reason==='attendee_profile_changed')); assert.throws(()=>store.createAttendee({name:'Bad',email:'nope'}),/email/); });

test('CSV escaping handles commas, quotes, newlines, unicode, nulls, and spreadsheet formula injection', () => { assert.equal(csvEscape('a,b'),'"a,b"'); assert.equal(csvEscape('a"b'),'"a""b"'); assert.equal(csvEscape('a\nb'),'"a\nb"'); assert.equal(csvEscape('=1+1'),"'=1+1"); assert.equal(csvEscape('+1'),"'+1"); assert.equal(csvEscape('-1'),'-1'); assert.equal(csvEscape('-1+1'),"'-1+1"); assert.equal(csvEscape('@x'),"'@x"); assert.equal(csvEscape('café'),'café'); assert.equal(csvEscape(null),''); assert.equal(csvDocument(['name','note'],[{name:'Ada',note:'=HYPERLINK(1)'}]),'name,note\r\nAda,\'=HYPERLINK(1)\r\n'); });
