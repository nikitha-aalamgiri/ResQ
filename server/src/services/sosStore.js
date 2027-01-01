import { randomUUID } from 'node:crypto';
import { supabase } from '../config/supabase.js';
import { getNearestOpenShelter, incrementShelterOccupancy } from './shelterStore.js';

/**
 * SOS requests and their history live in PostgreSQL only. Nothing is kept in memory.
 * Every write goes through a database function that saves the SOS and its history row
 * together (see supabase/migrations/006 and 007).
 *
 * If the database cannot be reached or refuses, these functions THROW a DatabaseError.
 * Expected answers such as "already taken" are returned as { error, code, status }.
 */
export const SOS_STATUSES = ['WAITING', 'ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'RESCUED', 'RESOLVED'];
export const PRIORITIES = ['critical', 'high', 'medium', 'low'];
const SIDE_OUTCOMES = ['NEED_SUPPORT', 'COULD_NOT_LOCATE', 'CONVERTED_TO_SHELTER'];

const PHOTO_BUCKET = 'sos-photos';
const PHOTO_TIMEOUT_MS = 20_000;
const PAGE_SIZE = 1000; // Supabase returns at most 1000 rows at a time
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const SELECT_SOS = `*,
  timeline:sos_status_log(id,sos_id,status,message,changed_by,photo_url,responder_info,created_at),
  responder:profiles!sos_requests_assigned_responder_id_fkey(full_name,agency_name,phone)`;

export class DatabaseError extends Error {
  constructor(action, cause) {
    super(`${action}: ${cause?.code || ''} ${cause?.message || 'unknown error'}`);
    this.name = 'DatabaseError';
    this.code = cause?.code;
  }
}

/** Supabase returns errors instead of throwing them. This makes sure none is missed. */
const run = async (action, query) => {
  let result;
  try {
    result = await query;
  } catch (err) {
    throw new DatabaseError(action, err);
  }
  if (result.error) throw new DatabaseError(action, result.error);
  return result.data;
};

const callFunction = async (name, params) => {
  const answer = await run(name, supabase.rpc(name, params));
  if (!answer?.result) throw new DatabaseError(name, { message: 'unexpected answer' });
  return answer;
};

/** Only facts we really have. Unknown details stay null and are never made up. */
const describeResponder = (profile) =>
  profile
    ? { lead: profile.full_name || null, unit: profile.agency_name || null, phone: profile.phone || null }
    : null;

const nameOf = (profile) =>
  [profile?.full_name || 'Responder', profile?.agency_name && `(${profile.agency_name})`].filter(Boolean).join(' ');

/**
 * The table does not allow an empty latitude. When the person gave no pin, only words,
 * the row holds NaN ("not a number"), which can never be mistaken for a real place.
 * Outside this file it is always null.
 */
const NO_PIN = 'NaN';
const readPin = ({ latitude, longitude }) =>
  Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } : { latitude: null, longitude: null };

const suggestShelter = (row) => {
  const sos = { ...row, ...readPin(row) };
  if (sos.latitude === null) return null; // nearest to what? Better none than a wrong one
  return getNearestOpenShelter({ lat: sos.latitude, lng: sos.longitude, minCapacity: sos.people_count }) || null;
};

/**
 * Older versions saved this text as the address when nobody typed one, even for a person
 * trapped in water. It is not an address and it is not true, so nobody gets to see it.
 */
export const realAddress = (text) => (/^\s*Safe Zone \(/i.test(text || '') ? null : text?.trim() || null);
const NO_ADDRESS = 'Address not given';

const toSos = (row) => ({
  ...row,
  ...readPin(row),
  address: realAddress(row.address) || NO_ADDRESS,
  timeline: row.timeline || [],
  responder: describeResponder(row.responder),
  ...(row.status === 'RESCUED' ? { recommended_shelter: suggestShelter(row) } : {}),
});

/** SOS rows with their history (oldest first) and the assigned responder's details. */
const selectSos = () =>
  supabase.from('sos_requests').select(SELECT_SOS).order('created_at', { referencedTable: 'timeline' });

const notFound = (id) => ({ error: 'Not Found', code: 'SOS_NOT_FOUND', message: `Incident ${id} not found`, status: 404 });
const refuse = (status, code, message, extra = {}) => ({ error: code, code, message, status, ...extra });

// ---------------------------------------------------------------------------
// Photos
// ---------------------------------------------------------------------------

const withTimeout = (promise, ms) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/** Uploads one photo. Returns its link, or null when it could not be saved. */
export const uploadSOSPhoto = async (photoData, sosId) => {
  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(photoData || '');
  if (!match) {
    console.error(`[SOS] ${sosId}: photo not saved, it is not a JPEG, PNG or WebP image`);
    return null;
  }
  const [, type, base64] = match;
  // A random name, so a link cannot be guessed from the SOS number
  const path = `${sosId}/${randomUUID()}.${type === 'jpeg' ? 'jpg' : type}`;
  try {
    const bucket = supabase.storage.from(PHOTO_BUCKET);
    const { data, error } = await withTimeout(
      bucket.upload(path, Buffer.from(base64, 'base64'), { contentType: `image/${type}` }),
      PHOTO_TIMEOUT_MS
    );
    if (error) throw error;
    return bucket.getPublicUrl(data.path).data.publicUrl;
  } catch (err) {
    console.error(`[SOS] ${sosId}: photo not saved:`, err.message);
    return null;
  }
};

/** Adds the citizen's photo to an SOS that is already safe in the database. */
const attachPhoto = async (sosId, photoData) => {
  const photoUrl = await uploadSOSPhoto(photoData, sosId);
  if (!photoUrl) return null;
  try {
    await run('save photo link', supabase.from('sos_requests').update({ photo_url: photoUrl }).eq('id', sosId));
    return photoUrl;
  } catch (err) {
    console.error(`[SOS] ${sosId}: ${err.message}`);
    return null;
  }
};

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export const getCitizenSOSRequests = async (citizenId) => {
  const rows = await run(
    'read own SOS',
    selectSos().eq('citizen_id', citizenId).order('created_at', { ascending: false })
  );
  return rows.map(toSos);
};

export const getSOSById = async (id) => {
  const row = await run('read SOS', selectSos().eq('id', id).maybeSingle());
  return row ? toSos(row) : null;
};

/**
 * May this person open this SOS? The one who sent it: yes. An admin: always.
 * A responder: only while it waits for somebody, or when it is theirs.
 * The database has the same rule for direct reads (supabase/rls.sql).
 */
export const canSeeSOS = (sos, profile, userId) => {
  if (!sos || !userId) return false;
  if (profile.role === 'admin' || sos.citizen_id === userId) return true;
  return profile.role === 'responder' && (sos.status === 'WAITING' || sos.assigned_responder_id === userId);
};

const distanceKm = (lat1, lng1, lat2, lng2) => {
  if (![lat1, lng1, lat2, lng2].every(Number.isFinite)) return null;
  const rad = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lng2 - lng1) * rad) / 2) ** 2;
  return Number((6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))).toFixed(1));
};

/**
 * The SOS list, most urgent first. onlyFor = a responder's ID: just the waiting ones and
 * their own. The distance is null unless a real starting place is given.
 */
export const getAllSOS = async ({ status, priority, q, fromLat, fromLng, onlyFor = null } = {}) => {
  if (onlyFor !== null && !UUID.test(onlyFor)) return [];
  const wantedStatus = status && status !== 'all' ? String(status).toUpperCase() : null;
  const wantedPriority = priority && priority !== 'all' ? String(priority).toLowerCase() : null;
  if (wantedStatus && !SOS_STATUSES.includes(wantedStatus)) return [];
  if (wantedPriority && !PRIORITIES.includes(wantedPriority)) return [];

  const rows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    let query = selectSos();
    if (onlyFor) query = query.or(`status.eq.WAITING,assigned_responder_id.eq.${onlyFor}`);
    if (wantedStatus) query = query.eq('status', wantedStatus);
    if (wantedPriority) query = query.eq('priority', wantedPriority);
    const page = await run(
      'read SOS list',
      query.order('created_at', { ascending: false }).order('id').range(from, from + PAGE_SIZE - 1)
    );
    rows.push(...page);
    if (page.length < PAGE_SIZE) break;
  }

  const search = String(q || '').trim().toLowerCase();
  return rows
    .filter(
      (row) =>
        !search ||
        [row.id, row.emergency_type, row.citizen_name, row.address, row.landmark].some((text) =>
          String(text || '').toLowerCase().includes(search)
        )
    )
    .map((row) => ({
      ...toSos(row),
      distance_km: distanceKm(Number.parseFloat(fromLat), Number.parseFloat(fromLng), row.latitude, row.longitude),
    }))
    // The rows are already newest first, and sort() keeps that order within a priority
    .sort((a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority));
};

/** Real responder accounts an admin can assign. */
export const getResponderAccounts = async () =>
  run(
    'read responders',
    supabase
      .from('profiles')
      .select('id,full_name,agency_name,phone,is_available')
      .eq('role', 'responder')
      .order('full_name')
  );

/** After a change was saved: a failed re-read must not look like a failed save. */
const readBack = async (sos) => {
  try {
    return (await getSOSById(sos.id)) || toSos(sos);
  } catch (err) {
    console.error(`[SOS] ${sos.id} was saved, but reading it back failed: ${err.message}`);
    return toSos(sos);
  }
};

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/**
 * Saves a new SOS. The phone makes client_request_id, so sending the same SOS again
 * gives back the row that is already there ("repeated") instead of a second one.
 * The photo comes after the SOS is safe, and photo_saved tells how that went
 * (null = there was no photo).
 */
export const createSOSRequest = async ({ client_request_id, photo_data, ...sos }) => {
  const answer = await callFunction('create_sos', {
    p_client_request_id: client_request_id || randomUUID(),
    p_citizen_id: sos.citizen_id,
    p_citizen_name: sos.citizen_name || 'Resident Citizen',
    p_citizen_phone: sos.citizen_phone || '', // empty when unknown; the column does not allow NULL
    p_priority: sos.priority || 'high',
    p_emergency_type: sos.emergency_type,
    p_people_count: sos.people_count || 1,
    p_anyone_injured: Boolean(sos.anyone_injured),
    p_special_needs: sos.special_needs || null,
    p_latitude: sos.latitude ?? NO_PIN,
    p_longitude: sos.longitude ?? NO_PIN,
    p_address: sos.address || NO_ADDRESS,
    p_landmark: sos.landmark || null,
    p_location_source: sos.location_source || 'unknown',
  });

  if (answer.result === 'REQUEST_ID_IN_USE') {
    return refuse(409, 'REQUEST_ID_IN_USE', 'This SOS request ID belongs to another account. Please send a new SOS.');
  }

  let photo_saved = null;
  if (photo_data) {
    photo_saved = Boolean(answer.sos.photo_url || (await attachPhoto(answer.sos.id, photo_data)));
  }
  return {
    success: true,
    repeated: answer.result === 'ALREADY_SAVED',
    photo_saved,
    data: await readBack(answer.sos),
  };
};

/** A responder claims a waiting SOS. The database lets exactly one responder win. */
export const takeSOS = async ({ id, responderId, responderProfile, notes }) => {
  const answer = await callFunction('claim_sos', {
    p_sos_id: id,
    p_responder_id: responderId,
    p_notes: notes || `Accepted by ${nameOf(responderProfile)}`,
    p_message: `Incident claimed by ${nameOf(responderProfile)}`,
    p_responder_info: describeResponder(responderProfile),
  });

  if (answer.result === 'NOT_FOUND') return notFound(id);
  if (answer.result === 'CONFLICT') {
    // An admin already gave this SOS to this responder, so for them "take" means "accept"
    if (answer.sos.status === 'WAITING' && answer.sos.assigned_responder_id === responderId) {
      return updateSOSStatus({ id, nextStatus: 'ACCEPTED', note: notes, responderId, responderProfile });
    }
    return refuse(409, 'SOS_ALREADY_TAKEN', 'This incident has already been assigned to another responder unit.', {
      conflict: true,
      assigned_to: answer.sos.assigned_responder_id,
      current_status: answer.sos.status,
    });
  }
  return { success: true, data: await readBack(answer.sos) };
};

const DEFAULT_MESSAGES = {
  ACCEPTED: 'Incident accepted by the assigned responder.',
  ON_THE_WAY: 'Rescue team is on the way.',
  ARRIVED: 'Rescue team arrived on site.',
  RESCUED: 'Civilians rescued.',
  RESOLVED: 'Incident resolved.',
  NEED_SUPPORT: 'Field unit asked for support',
  COULD_NOT_LOCATE: 'Could not find the people at this location, still searching',
  CONVERTED_TO_SHELTER: 'Location is being used as a shelter',
};

/**
 * Moves an SOS exactly one step forward, or adds a side outcome (support needed, could
 * not locate, converted to shelter) to the history without changing the status.
 * Only the assigned responder may do this, or an admin who gives a reason.
 */
export const updateSOSStatus = async ({
  id,
  nextStatus,
  note = '',
  photo = null,
  shelterId = null,
  responderId,
  responderProfile,
  callerRole = 'responder',
  adminReason = '',
}) => {
  if (callerRole !== 'responder' && callerRole !== 'admin') {
    return refuse(403, 'UNAUTHORIZED_ROLE', 'Only assigned responders or authorized administrators may update status.');
  }
  const isAdmin = callerRole === 'admin';
  const reason = String(adminReason || '').trim();
  if (isAdmin && !reason) {
    return refuse(400, 'ADMIN_REASON_REQUIRED', 'Admin status override requires an audited reason field.');
  }

  const next = String(nextStatus).toUpperCase().replace(/[\s-]/g, '_');
  const isSideOutcome = SIDE_OUTCOMES.includes(next);
  if (!isSideOutcome && !SOS_STATUSES.includes(next)) {
    return refuse(400, 'UNKNOWN_STATUS', `Unknown status '${nextStatus}'. Valid statuses are: ${SOS_STATUSES.join(', ')}`);
  }

  const text = String(note || '').trim();
  let message = text || DEFAULT_MESSAGES[next] || `Status changed to ${next}.`;
  if (isSideOutcome && text) message = `${DEFAULT_MESSAGES[next]}: ${text}`;
  if (isAdmin && reason !== text) message = `${message} (Admin reason: ${reason})`;

  let photoUrl = null;
  if (photo) {
    // The photo is part of the history row, so it is uploaded first. Check who is asking before that.
    const current = await getSOSById(id);
    if (!current) return notFound(id);
    if (isAdmin || current.assigned_responder_id === responderId) photoUrl = await uploadSOSPhoto(photo, id);
  }

  const { result, sos } = await callFunction('update_sos_status', {
    p_sos_id: id,
    p_next_status: isSideOutcome ? null : next,
    p_changed_by: responderId,
    p_is_admin: isAdmin,
    p_message: message,
    p_photo_url: photoUrl,
    p_responder_info: isAdmin ? null : describeResponder(responderProfile),
  });

  if (result === 'NOT_FOUND') return notFound(id);
  if (result === 'NOT_ASSIGNED') {
    return refuse(403, 'NOT_ASSIGNED_RESPONDER', 'You are not the assigned responder for this incident.');
  }
  if (result === 'NO_RESPONDER') {
    return refuse(409, 'NO_RESPONDER', 'Nobody is assigned to this incident yet. Assign a responder first.');
  }
  if (result === 'CLOSED') {
    return refuse(400, 'INVALID_STATUS_TRANSITION', `Incident ${id} is already RESOLVED and cannot be transitioned further.`);
  }
  if (result === 'INVALID_TRANSITION') {
    const valid = SOS_STATUSES[SOS_STATUSES.indexOf(sos.status) + 1];
    return refuse(
      400,
      'INVALID_STATUS_TRANSITION',
      `Cannot transition status from ${sos.status} to ${next}. Next valid step is ${valid}.`
    );
  }

  // The change is saved. Only now touch the shelter numbers, which still live in memory.
  let updatedShelter = null;
  if (next === 'RESOLVED' || next === 'CONVERTED_TO_SHELTER') {
    const shelter = shelterId || suggestShelter(sos)?.id;
    const counted = shelter ? await incrementShelterOccupancy(shelter, sos.people_count) : null;
    if (counted?.success) updatedShelter = counted.shelter;
  }

  const data = await readBack(sos);
  return {
    success: true,
    outcome: next,
    photo_saved: photo ? Boolean(photoUrl) : null,
    data: { ...data, latest_log: data.timeline.at(-1) || null, updated_shelter: updatedShelter },
    recommended_shelter: data.recommended_shelter || null,
    updated_shelter: updatedShelter,
  };
};

/**
 * Admin: assign, reassign, or unassign (responderId null). The status does not change:
 * the assigned responder still has to accept. Nobody else can claim it meanwhile.
 * expectedResponderId is who the admin saw on the screen (null = nobody).
 */
export const assignSOSByAdmin = async ({ id, responderId, expectedResponderId = null, adminId, notes = '' }) => {
  if (responderId !== null && !UUID.test(responderId)) {
    return refuse(400, 'RESPONDER_NOT_FOUND', 'Choose a responder from the list.');
  }
  if (expectedResponderId !== null && !UUID.test(expectedResponderId)) {
    return refuse(409, 'ASSIGNMENT_CHANGED', 'This incident changed in the meantime. Reload and try again.');
  }

  let responder = null;
  if (responderId) {
    responder = await run(
      'read responder',
      supabase.from('profiles').select('full_name,agency_name,phone').eq('id', responderId).eq('role', 'responder').maybeSingle()
    );
    if (!responder) return refuse(400, 'RESPONDER_NOT_FOUND', 'This person is not a responder.');
  }

  let message = `Admin assigned this incident to ${nameOf(responder)}`;
  if (!responder) message = 'Admin removed the assigned responder';
  else if (expectedResponderId) message = `Admin reassigned this incident to ${nameOf(responder)}`;
  const text = String(notes || '').trim();
  if (text) message = `${message}: ${text}`;

  const { result, sos } = await callFunction('assign_sos', {
    p_sos_id: id,
    p_responder_id: responderId,
    p_expected_responder_id: expectedResponderId,
    p_admin_id: adminId,
    p_notes: responder ? text || `Assigned to ${nameOf(responder)}` : null,
    p_message: message,
    p_responder_info: describeResponder(responder),
  });

  if (result === 'NOT_FOUND') return notFound(id);
  if (result === 'RESPONDER_NOT_FOUND') return refuse(400, result, 'This person is not a responder.');
  if (result === 'CLOSED') return refuse(409, 'SOS_CLOSED', `Incident ${id} is already resolved.`);
  if (result === 'CONFLICT') {
    return refuse(409, 'ASSIGNMENT_CHANGED', 'Someone else claimed or reassigned this incident in the meantime. Reload and try again.', {
      assigned_to: sos.assigned_responder_id,
      current_status: sos.status,
    });
  }
  if (result === 'ALREADY_ACCEPTED') {
    return refuse(409, 'ALREADY_ACCEPTED', 'The responder has already accepted. Reassign it to someone else instead of removing them.');
  }
  return { success: true, changed: result === 'OK', data: await readBack(sos) };
};

/**
 * Admin: change the priority of many SOS, or assign many that nobody has yet.
 * Statuses cannot be changed in bulk. "failed" names every SOS that was not changed.
 */
export const bulkUpdateSOS = async ({ ids, action, value, adminId }) => {
  const incidents = [];
  const failed = [];

  if (action === 'priority') {
    const priority = String(value).toLowerCase();
    if (!PRIORITIES.includes(priority)) return refuse(400, 'UNKNOWN_PRIORITY', `Priority must be one of: ${PRIORITIES.join(', ')}`);
    incidents.push(...(await run('change priority', supabase.from('sos_requests').update({ priority }).in('id', ids).select('id,priority'))));
    const changed = new Set(incidents.map((row) => row.id));
    failed.push(...ids.filter((id) => !changed.has(id)).map((id) => ({ id, code: 'SOS_NOT_FOUND', message: `Incident ${id} not found` })));
  } else if (action === 'assign') {
    for (const id of ids) {
      try {
        const answer = await assignSOSByAdmin({ id, responderId: value, adminId });
        if (answer.success) incidents.push(answer.data);
        else failed.push({ id, code: answer.code, message: answer.message });
      } catch (err) {
        console.error(`[SOS] ${id}: ${err.message}`);
        failed.push({ id, code: 'NOT_SAVED', message: 'The database did not save this change.' });
      }
    }
  } else {
    return refuse(400, 'UNKNOWN_ACTION', 'Only priority and assign can be changed in bulk.');
  }

  return { success: failed.length === 0, updated_count: incidents.length, incidents, failed };
};
