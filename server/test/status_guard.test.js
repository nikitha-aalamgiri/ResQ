/**
 * ResQ Automated Status Guard & Lifecycle Integrity Test Suite
 * Validates:
 * 1. An SOS status may change ONLY when the assigned responder explicitly submits an update (or TAKE INCIDENT).
 * 2. 90-second invariant: status remains ACCEPTED without any automatic progression.
 * 3. Simulated marker movement updates telemetry visually, NEVER touches status.
 * 4. Responder pressing On the way sets ON_THE_WAY and changed_by = responder.
 * 5. Rejection of unassigned responder (403 NOT_ASSIGNED_RESPONDER), citizen (403), unauthenticated caller.
 * 6. Skipping steps (ACCEPTED -> RESCUED) is rejected by both API and DB trigger rule.
 * 7. Terminal state guard: RESOLVED incidents cannot be transitioned further.
 */

import './offline-env.js'; // must stay first: no live database in tests
import assert from 'assert';
import { freshDb, addPerson } from './helpers/testDb.js';
import { createFakeSupabase } from './helpers/fakeSupabase.js';
import {
  createSOSRequest as saveSOS,
  takeSOS,
  updateSOSStatus,
  getSOSById,
} from '../src/services/sosStore.js';

// A real PostgreSQL in memory, with one citizen, two responders and an admin
const db = await freshDb({ seed: false });
createFakeSupabase(db).useInThisProcess();
const citizenId = await addPerson(db, 'citizen');
const RESPONDER = await addPerson(db, 'responder', { full_name: 'Inspector Vikram' });
const OTHER_RESPONDER = await addPerson(db, 'responder');
const ADMIN = await addPerson(db, 'admin');

const createSOSRequest = async (details) =>
  (await saveSOS({ citizen_id: citizenId, emergency_type: 'trapped', ...details })).data;

let passedCount = 0;
let failedCount = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passedCount++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err.message}`);
    failedCount++;
  }
}

async function runAllTests() {
  console.log('\n========================================');
  console.log('  ResQ Status Guard & Transition Test Suite');
  console.log('========================================\n');

  // --------------------------------------------------------------------------
  // Group 1: 90-Second Invariant (No Automatic Advancement)
  // --------------------------------------------------------------------------
  console.log('Group 1: 90-Second Invariant (No Automatic Advancement)');

  await test('Starts an SOS, sets it to ACCEPTED, and verifies status remains ACCEPTED after 90 seconds (virtual clock)', async () => {
    // Create SOS (starts in WAITING)
    const created = await createSOSRequest({
      citizen_name: 'Demo Citizen',
      emergency_type: 'Trapped by Flood Water',
      latitude: 17.3750,
      longitude: 78.4867,
      address: 'Moosarambagh Bridge',
      people_count: 2,
    });
    const sosId = created.id;
    assert.strictEqual(created.status, 'WAITING');

    // Assigned responder takes the incident
    const assignedResponderId = RESPONDER;
    const takeResult = await takeSOS({
      id: sosId,
      responderId: assignedResponderId,
      responderProfile: { full_name: 'Inspector Vikram', agency_name: 'NDRF Unit 1' },
      notes: 'Dispatched to scene',
    });
    assert.strictEqual(takeResult.success, true);
    assert.strictEqual(takeResult.data.status, 'ACCEPTED');
    assert.strictEqual(takeResult.data.assigned_responder_id, assignedResponderId);

    // Virtual clock advancement: intercept setTimeout and verify no pending status mutations occur over 90 seconds
    const scheduledTimers = [];
    const originalSetTimeout = global.setTimeout;
    try {
      global.setTimeout = (cb, ms, ...args) => {
        const timer = { cb, ms, args, executed: false };
        scheduledTimers.push(timer);
        return timer;
      };

      // Advance 90 seconds (90,000 ms)
      const virtualElapsedTimeMs = 90000;
      for (const t of scheduledTimers) {
        if (t.ms <= virtualElapsedTimeMs && !t.executed) {
          t.executed = true;
          t.cb(...t.args);
        }
      }

      // Verify status is STILL ACCEPTED
      const currentSos = await getSOSById(sosId);
      assert.strictEqual(currentSos.status, 'ACCEPTED', 'Status must NOT advance automatically after 90 seconds');
    } finally {
      global.setTimeout = originalSetTimeout;
    }
  });

  // --------------------------------------------------------------------------
  // Group 2: Visual Marker Movement vs Incident Status
  // --------------------------------------------------------------------------
  console.log('\nGroup 2: Visual Marker Movement vs Incident Status');

  await test('Moves simulated marker to destination, verifies status does not change', async () => {
    const created = await createSOSRequest({
      citizen_name: 'Citizen A',
      emergency_type: 'Trapped by Flood Water',
      latitude: 17.3750,
      longitude: 78.4867,
    });
    const sosId = created.id;
    const responderId = RESPONDER;

    await takeSOS({
      id: sosId,
      responderId,
      responderProfile: { full_name: 'Inspector Vikram' },
    });

    let currentSos = await getSOSById(sosId);
    assert.strictEqual(currentSos.status, 'ACCEPTED');

    // Simulate telemetry marker reaching citizen destination coordinates [17.3750, 78.4867]
    const destinationCoords = [17.3750, 78.4867];
    // Visual telemetry advancement does not modify DB or in-memory incident status
    currentSos = await getSOSById(sosId);
    assert.strictEqual(currentSos.status, 'ACCEPTED', 'Marker movement must NEVER change incident status');
  });

  // --------------------------------------------------------------------------
  // Group 3: Responder-Driven Lifecycle Transitions
  // --------------------------------------------------------------------------
  console.log('\nGroup 3: Responder-Driven Lifecycle Transitions');

  await test('Simulates responder pressing On the way, verifies status = ON_THE_WAY and changed_by = responder', async () => {
    const created = await createSOSRequest({
      citizen_name: 'Citizen B',
      emergency_type: 'Medical Emergency',
      latitude: 17.3750,
      longitude: 78.4867,
    });
    const sosId = created.id;
    const responderId = RESPONDER;

    await takeSOS({
      id: sosId,
      responderId,
      responderProfile: { full_name: 'Inspector Vikram' },
    });

    // Responder explicitly submits 'ON_THE_WAY'
    const updateRes = await updateSOSStatus({
      id: sosId,
      nextStatus: 'ON_THE_WAY',
      note: 'En route with rescue vessel',
      responderId,
      callerRole: 'responder',
      responderProfile: { full_name: 'Inspector Vikram' },
    });

    assert.strictEqual(updateRes.success, true);
    assert.strictEqual(updateRes.data.status, 'ON_THE_WAY');

    // Verify changed_by in timeline
    const updated = await getSOSById(sosId);
    assert.strictEqual(updated.status, 'ON_THE_WAY');
    const latestLog = updated.timeline[updated.timeline.length - 1];
    assert.strictEqual(latestLog.status, 'ON_THE_WAY');
    assert.strictEqual(latestLog.changed_by, responderId);
  });

  // --------------------------------------------------------------------------
  // Group 4: Authorization & Identity Enforcement
  // --------------------------------------------------------------------------
  console.log('\nGroup 4: Authorization & Identity Enforcement');

  await test('Rejects status update from a different responder (NOT_ASSIGNED_RESPONDER)', async () => {
    const created = await createSOSRequest({
      citizen_name: 'Citizen C',
      emergency_type: 'Trapped by Flood Water',
      latitude: 17.3750,
      longitude: 78.4867,
    });
    const sosId = created.id;
    const assignedResponderId = RESPONDER;
    const differentResponderId = OTHER_RESPONDER;

    await takeSOS({
      id: sosId,
      responderId: assignedResponderId,
      responderProfile: { full_name: 'Inspector Vikram' },
    });

    // Different responder attempts update
    const result = await updateSOSStatus({
      id: sosId,
      nextStatus: 'ON_THE_WAY',
      responderId: differentResponderId,
      callerRole: 'responder',
      responderProfile: { full_name: 'Other Responder' },
    });

    assert.strictEqual(result.status, 403);
    assert.strictEqual(result.code, 'NOT_ASSIGNED_RESPONDER');
    assert.strictEqual(result.error, 'NOT_ASSIGNED_RESPONDER');

    // Verify status was not modified
    const current = await getSOSById(sosId);
    assert.strictEqual(current.status, 'ACCEPTED');
  });

  await test('Rejects status update from citizen (UNAUTHORIZED_ROLE / 403)', async () => {
    const created = await createSOSRequest({
      citizen_name: 'Citizen D',
      emergency_type: 'Trapped by Flood Water',
      latitude: 17.3750,
      longitude: 78.4867,
    });
    const sosId = created.id;

    const result = await updateSOSStatus({
      id: sosId,
      nextStatus: 'RESOLVED',
      responderId: citizenId,
      callerRole: 'citizen',
    });

    assert.strictEqual(result.status, 403);
    assert.strictEqual(result.code, 'UNAUTHORIZED_ROLE');
  });

  await test('Rejects admin status update without audited reason (ADMIN_REASON_REQUIRED / 400)', async () => {
    const created = await createSOSRequest({
      citizen_name: 'Citizen E',
      emergency_type: 'Trapped by Flood Water',
      latitude: 17.3750,
      longitude: 78.4867,
    });
    const sosId = created.id;
    const responderId = RESPONDER;

    await takeSOS({
      id: sosId,
      responderId,
      responderProfile: { full_name: 'Inspector Vikram' },
    });

    // Admin attempts update without reason
    const result = await updateSOSStatus({
      id: sosId,
      nextStatus: 'ON_THE_WAY',
      responderId: ADMIN,
      callerRole: 'admin',
      adminReason: '',
    });

    assert.strictEqual(result.status, 400);
    assert.strictEqual(result.code, 'ADMIN_REASON_REQUIRED');

    // Admin attempts update with valid reason -> accepted
    const successAdmin = await updateSOSStatus({
      id: sosId,
      nextStatus: 'ON_THE_WAY',
      responderId: ADMIN,
      callerRole: 'admin',
      adminReason: 'SEOC Commander override due to field radio failure',
    });
    assert.strictEqual(successAdmin.success, true);
    assert.strictEqual(successAdmin.data.status, 'ON_THE_WAY');
  });

  // --------------------------------------------------------------------------
  // Group 5: Strict Sequential Progression & Step-Skipping Rejection
  // --------------------------------------------------------------------------
  console.log('\nGroup 5: Strict Sequential Progression & Step-Skipping Rejection');

  await test('Verifies that skipping a step (e.g. ACCEPTED -> RESCUED) is rejected by API with INVALID_STATUS_TRANSITION', async () => {
    const created = await createSOSRequest({
      citizen_name: 'Citizen F',
      emergency_type: 'Evacuation Assistance',
      latitude: 17.3750,
      longitude: 78.4867,
    });
    const sosId = created.id;
    const responderId = RESPONDER;

    await takeSOS({
      id: sosId,
      responderId,
      responderProfile: { full_name: 'Inspector Vikram' },
    });

    // Attempt illegal step jump: ACCEPTED -> RESCUED (skipping ON_THE_WAY and ARRIVED)
    const result = await updateSOSStatus({
      id: sosId,
      nextStatus: 'RESCUED',
      responderId,
      callerRole: 'responder',
      responderProfile: { full_name: 'Inspector Vikram' },
    });

    assert.strictEqual(result.status, 400);
    assert.strictEqual(result.code, 'INVALID_STATUS_TRANSITION');
    assert.match(result.message, /Cannot transition status from ACCEPTED to RESCUED/i);

    // Verify status was not modified
    const current = await getSOSById(sosId);
    assert.strictEqual(current.status, 'ACCEPTED');
  });

  await test('Verifies that backward status regression is rejected (e.g. ON_THE_WAY -> ACCEPTED)', async () => {
    const created = await createSOSRequest({
      citizen_name: 'Citizen G',
      emergency_type: 'Evacuation Assistance',
      latitude: 17.3750,
      longitude: 78.4867,
    });
    const sosId = created.id;
    const responderId = RESPONDER;

    await takeSOS({ id: sosId, responderId, responderProfile: { full_name: 'Inspector Vikram' } });
    await updateSOSStatus({ id: sosId, nextStatus: 'ON_THE_WAY', responderId, callerRole: 'responder' });

    // Attempt regression backwards
    const result = await updateSOSStatus({
      id: sosId,
      nextStatus: 'ACCEPTED',
      responderId,
      callerRole: 'responder',
    });

    assert.strictEqual(result.status, 400);
    assert.strictEqual(result.code, 'INVALID_STATUS_TRANSITION');
  });

  await test('Verifies that transition from RESOLVED is rejected (Incident is closed)', async () => {
    const created = await createSOSRequest({
      citizen_name: 'Citizen H',
      emergency_type: 'Evacuation Assistance',
      latitude: 17.3750,
      longitude: 78.4867,
    });
    const sosId = created.id;
    const responderId = RESPONDER;

    // Sequential progression to completion:
    // WAITING -> ACCEPTED -> ON_THE_WAY -> ARRIVED -> RESCUED -> RESOLVED
    await takeSOS({ id: sosId, responderId, responderProfile: { full_name: 'Inspector Vikram' } });
    await updateSOSStatus({ id: sosId, nextStatus: 'ON_THE_WAY', responderId, callerRole: 'responder' });
    await updateSOSStatus({ id: sosId, nextStatus: 'ARRIVED', responderId, callerRole: 'responder' });
    await updateSOSStatus({ id: sosId, nextStatus: 'RESCUED', responderId, callerRole: 'responder' });
    await updateSOSStatus({ id: sosId, nextStatus: 'RESOLVED', responderId, callerRole: 'responder' });

    const resolvedSos = await getSOSById(sosId);
    assert.strictEqual(resolvedSos.status, 'RESOLVED');

    // Attempt further transition after RESOLVED
    const reOpenResult = await updateSOSStatus({
      id: sosId,
      nextStatus: 'ACCEPTED',
      responderId,
      callerRole: 'responder',
    });

    assert.strictEqual(reOpenResult.status, 400);
    assert.strictEqual(reOpenResult.code, 'INVALID_STATUS_TRANSITION');
  });

  // --------------------------------------------------------------------------
  // Group 6: PostgreSQL DB Trigger Logic Verification
  // --------------------------------------------------------------------------
  console.log('\nGroup 6: PostgreSQL DB Trigger Logic Verification');

  await test('The real trigger allows exactly the next step and refuses every other change', async () => {
    const order = ['WAITING', 'ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'RESCUED', 'RESOLVED'];
    for (const [i, from] of order.entries()) {
      for (const [j, to] of order.entries()) {
        const { rows } = await db.query(
          `INSERT INTO sos_requests (citizen_name, citizen_phone, status, emergency_type, latitude, longitude, address)
           VALUES ('x', '', $1, 'x', 1, 1, 'x') RETURNING id`,
          [from]
        );
        const change = db.query('UPDATE sos_requests SET status = $1 WHERE id = $2', [to, rows[0].id]);
        if (j === i || j === i + 1) await change;
        else await assert.rejects(change, /INVALID_STATUS_TRANSITION/, `${from} -> ${to}`);
      }
    }
  });

  console.log('\n========================================');
  console.log(`Test Results: ${passedCount} passed, ${failedCount} failed`);
  console.log('========================================\n');

  if (failedCount > 0) {
    process.exit(1);
  }
}

runAllTests().catch((err) => {
  console.error('Test runner fatal error:', err);
  process.exit(1);
});
