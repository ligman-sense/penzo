'use strict';

const ScribeRequest = require('../models/ScribeRequest');

const OPEN_OPPORTUNITY_STATUSES = [
  'SUBMITTED',
  'PENDING_REVIEW',
  'AWAITING_VOLUNTEER',
  'REPLACEMENT_REQUIRED',
];

const DEFAULT_TIME_ZONE = 'Asia/Kolkata';

/**
 * Ensure a non-sequential public-safe identifier exists for a request
 * without altering historical examination titles or candidate fields.
 */
async function ensureRequestPublicId(request) {
  if (!request) return null;
  if (request.publicId) return request.publicId;

  const publicId = ScribeRequest.generatePublicRequestId();
  await ScribeRequest.updateOne(
    { _id: request._id, $or: [{ publicId: null }, { publicId: { $exists: false } }] },
    { $set: { publicId } }
  );
  request.publicId = publicId;
  return publicId;
}

function parseLanguagesList(languageValue) {
  if (!languageValue) return [];
  if (Array.isArray(languageValue)) {
    return languageValue.map((l) => String(l || '').trim()).filter(Boolean);
  }
  return String(languageValue)
    .split(',')
    .map((l) => l.trim())
    .filter(Boolean);
}

/**
 * Extract slot dates and redacted city/state location from a request (and optional exam/session).
 * Never puts examination title/name or candidate identity into any returned property.
 */
function resolveRedactedScheduleAndLocation(request, exam = null, session = null) {
  let targetSession = session;
  if (!targetSession && exam && Array.isArray(exam.sessions) && request?.sessionId) {
    targetSession =
      exam.sessions.id?.(request.sessionId) ||
      exam.sessions.find((s) => s._id.toString() === request.sessionId.toString()) ||
      null;
  }
  if (!targetSession && exam && Array.isArray(exam.sessions) && exam.sessions.length === 1) {
    targetSession = exam.sessions[0];
  }

  const slotStart =
    request?.slotStart ||
    targetSession?.startsAt ||
    targetSession?.date ||
    exam?.startsOn ||
    null;

  let slotEnd =
    request?.slotEnd ||
    targetSession?.endsAt ||
    exam?.endsOn ||
    null;

  if (slotStart && !slotEnd) {
    slotEnd = new Date(new Date(slotStart).getTime() + 3.5 * 60 * 60 * 1000);
  }

  const examDate = request?.examDate || slotStart || null;
  const timeZone = request?.timeZone || DEFAULT_TIME_ZONE;

  const city = request?.city || request?.venue?.city || null;
  const state = request?.venue?.state || null;
  const area = request?.venue?.area || null;
  const locationParts = [area, city, state].filter(Boolean);
  const location = locationParts.length > 0 ? locationParts.join(', ') : (city || 'Location TBD');

  const languages = parseLanguagesList(request?.language);
  const language = languages.join(', ') || (request?.language ? String(request.language).trim() : null);

  return {
    city,
    state,
    area,
    location,
    language,
    languages,
    examDate,
    slotStart,
    slotEnd,
    timeZone,
  };
}

/**
 * Redacted Volunteer Opportunity DTO (for browsing open candidate requests).
 * Strictly allow-lists ONLY:
 *  - requestId (non-sequential SRQ-... identifier)
 *  - location (city/area/state; NEVER exact centre name or candidate address)
 *  - required language(s)
 *  - examination date, time slot, timeZone
 *  - minimal status label and volunteer action state
 */
function toVolunteerOpportunityDTO(
  request,
  { exam = null, session = null, interest = null, isExcluded = false, hasConflict = false } = {}
) {
  const sched = resolveRedactedScheduleAndLocation(request, exam, session);
  const interestStatus = interest?.status || null;

  let status = 'AVAILABLE';
  let statusLabel = 'Available';
  let actionState = 'AVAILABLE';
  let canExpressInterest = true;
  let canWithdrawInterest = false;

  if (isExcluded) {
    status = 'EXCLUDED';
    statusLabel = 'Unavailable';
    actionState = 'EXCLUDED';
    canExpressInterest = false;
  } else if (interestStatus === 'APPROVED') {
    status = 'APPROVED';
    statusLabel = 'Approved';
    actionState = 'APPROVED';
    canExpressInterest = false;
  } else if (interestStatus === 'ACTIVE') {
    status = 'PENDING_ADMIN_REVIEW';
    statusLabel = 'Pending admin review';
    actionState = 'INTERESTED';
    canExpressInterest = false;
    canWithdrawInterest = true;
  } else if (interestStatus === 'REJECTED') {
    status = 'REJECTED';
    statusLabel = 'Not selected';
    actionState = 'REJECTED';
    canExpressInterest = false;
  } else if (interestStatus === 'WITHDRAWN') {
    status = 'WITHDRAWN';
    statusLabel = 'Available (withdrawn earlier)';
    actionState = 'WITHDRAWN';
    canExpressInterest = !hasConflict;
  } else if (hasConflict) {
    status = 'CONFLICT';
    statusLabel = 'Schedule conflict';
    actionState = 'CONFLICT';
    canExpressInterest = false;
  }

  return {
    requestId: request.publicId,
    label: 'Scribe Request',
    location: sched.location,
    city: sched.city,
    state: sched.state,
    language: sched.language,
    languages: sched.languages,
    examDate: sched.examDate,
    slotStart: sched.slotStart,
    slotEnd: sched.slotEnd,
    timeZone: sched.timeZone,
    status,
    statusLabel,
    actionState,
    interestStatus,
    canExpressInterest,
    canWithdrawInterest,
  };
}

/**
 * Redacted Volunteer Interest DTO.
 * Never returns examination name, title, authority, slug, or candidate PII.
 */
function toVolunteerInterestDTO(interest, request = null, exam = null, session = null) {
  const sched = request ? resolveRedactedScheduleAndLocation(request, exam, session) : {
    location: null,
    city: null,
    state: null,
    language: null,
    languages: [],
    examDate: exam?.startsOn || null,
    slotStart: exam?.startsOn || null,
    slotEnd: exam?.endsOn || null,
    timeZone: DEFAULT_TIME_ZONE,
  };

  const statusLabels = {
    ACTIVE: 'Pending admin review',
    WITHDRAWN: 'Withdrawn',
    APPROVED: 'Approved',
    REJECTED: 'Not selected',
  };

  return {
    id: interest._id.toString(),
    requestId: request?.publicId || null,
    label: 'Scribe Request',
    location: sched.location,
    city: sched.city,
    state: sched.state,
    language: sched.language,
    languages: sched.languages,
    examDate: sched.examDate,
    slotStart: sched.slotStart,
    slotEnd: sched.slotEnd,
    timeZone: sched.timeZone,
    status: interest.status,
    statusLabel: statusLabels[interest.status] || interest.status,
    notes: interest.notes || null,
    adminDecisionReason: interest.status === 'REJECTED' ? (interest.adminDecisionReason || null) : null,
    registeredAt: interest.createdAt,
    createdAt: interest.createdAt,
    updatedAt: interest.updatedAt,
  };
}

/**
 * Redacted Volunteer Invitation DTO (when proposal awaits volunteer acceptance).
 * Never exposes examination name, title, authority, or candidate identity.
 */
function toVolunteerInvitationDTO(proposal, request = null, exam = null, session = null) {
  const sched = request ? resolveRedactedScheduleAndLocation(request, exam, session) : {};
  const v = request?.venue || null;

  return {
    id: proposal._id.toString(),
    matchReference: proposal.matchReference,
    requestId: request?.publicId || null,
    label: 'Scribe Opportunity',
    status: proposal.status,
    adminNote: proposal.adminNote || null,
    reportingTime: proposal.reportingTime || null,
    meetingPoint: proposal.meetingPoint || null,
    reportingInstructions: proposal.reportingInstructions || null,
    invitedAt: proposal.invitedAt,
    location: sched.location || null,
    city: sched.city || null,
    language: sched.language || null,
    languages: sched.languages || [],
    examDate: sched.examDate || null,
    slotStart: sched.slotStart || null,
    slotEnd: sched.slotEnd || null,
    timeZone: sched.timeZone || DEFAULT_TIME_ZONE,
    venue: v ? {
      centreName: v.centreName || null,
      address: v.address || null,
      area: v.area || null,
      city: v.city || null,
      state: v.state || null,
      pincode: v.pincode || null,
      landmark: v.landmark || null,
      mapLink: v.mapLink || null,
    } : null,
  };
}

/**
 * Redacted Volunteer Assignment / Commitment DTO.
 * Even after admin approval and confirmation, examination name and candidate PII remain hidden.
 */
function toVolunteerAssignmentDTO(assignment, request = null, exam = null, session = null) {
  const sched = request ? resolveRedactedScheduleAndLocation(request, exam, session) : {
    location: request?.city || null,
    city: request?.city || null,
    state: null,
    language: request?.language || null,
    languages: parseLanguagesList(request?.language),
    examDate: assignment.startsAt || null,
    slotStart: assignment.startsAt || null,
    slotEnd: assignment.endsAt || null,
    timeZone: DEFAULT_TIME_ZONE,
  };

  const startsAtTime = assignment.startsAt
    ? new Date(assignment.startsAt).getTime()
    : (sched.slotStart ? new Date(sched.slotStart).getTime() : null);
  const lockDeadlineTime = assignment.lockDeadline
    ? new Date(assignment.lockDeadline).getTime()
    : (startsAtTime ? startsAtTime - 5 * 24 * 60 * 60 * 1000 : null);
  const isLocked = lockDeadlineTime ? Date.now() >= lockDeadlineTime : false;

  const v = request?.venue || null;

  return {
    id: assignment._id.toString(),
    allocationId: assignment.allocationId || null,
    requestId: request?.publicId || null,
    label: 'Confirmed Scribe Assignment',
    status: assignment.status,
    location: sched.location,
    city: sched.city,
    state: sched.state,
    language: sched.language,
    languages: sched.languages,
    examDate: sched.examDate || assignment.startsAt,
    startsAt: sched.slotStart || assignment.startsAt,
    endsAt: sched.slotEnd || assignment.endsAt,
    timeZone: sched.timeZone || DEFAULT_TIME_ZONE,
    lockDeadline: lockDeadlineTime ? new Date(lockDeadlineTime) : null,
    isLocked,
    reportingTime: assignment.reportingTime || null,
    meetingPoint: assignment.meetingPoint || null,
    reportingInstructions: assignment.reportingInstructions || null,
    reportingDetailsUpdatedAt: assignment.reportingDetailsUpdatedAt || null,
    venue: v ? {
      centreName: v.centreName || null,
      address: v.address || null,
      area: v.area || null,
      city: v.city || null,
      state: v.state || null,
      pincode: v.pincode || null,
      landmark: v.landmark || null,
      mapLink: v.mapLink || null,
    } : null,
    confirmedAt: assignment.confirmedAt,
    completedAt: assignment.completedAt,
    cancelledAt: assignment.cancelledAt,
    cancelReason: assignment.cancelReason || assignment.cancellationReason || null,
    isEmergencyCancelled: Boolean(assignment.isEmergencyCancelled),
    cancellationReason: assignment.cancellationReason || null,
    cancellationExplanation: assignment.cancellationExplanation || null,
    termsAccepted: assignment.termsAccepted,
    termsVersion: assignment.termsVersion,
    termsAcceptedAt: assignment.termsAcceptedAt,
  };
}

module.exports = {
  OPEN_OPPORTUNITY_STATUSES,
  DEFAULT_TIME_ZONE,
  ensureRequestPublicId,
  parseLanguagesList,
  resolveRedactedScheduleAndLocation,
  toVolunteerOpportunityDTO,
  toVolunteerInterestDTO,
  toVolunteerInvitationDTO,
  toVolunteerAssignmentDTO,
};
