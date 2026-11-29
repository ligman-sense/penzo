'use strict';

const VolunteerInterest = require('../models/VolunteerInterest');
const ScribeRequest = require('../models/ScribeRequest');
const ConfirmedAssignment = require('../models/ConfirmedAssignment');
const User = require('../models/User');
const {
  checkVolunteerConflict,
  getExamTimeRange,
  findVolunteerScheduleConflict,
  hasScheduleOverlap,
} = require('../utils/conflictChecker');
const { escapeRegex } = require('../utils/regex');
const { HttpError } = require('../utils/httpError');
const { notify } = require('./notificationService');
const {
  OPEN_OPPORTUNITY_STATUSES,
  ensureRequestPublicId,
  resolveRedactedScheduleAndLocation,
  toVolunteerOpportunityDTO,
  toVolunteerInterestDTO,
} = require('./volunteerRedactionService');

const REQUEST_REDACTED_PROJECTION =
  '_id publicId status openForVolunteerInterest language city examDate slotStart slotEnd timeZone sessionId examinationId venue.area venue.city venue.state';

const EXAM_TIMING_ONLY_PROJECTION = 'startsOn endsOn sessions';

/**
 * List open candidate scribe requests as strictly redacted volunteer opportunities.
 * Filters ONLY by location, language, and date range (never by exam name or candidate PII).
 */
async function listOpenOpportunities(
  volunteerId,
  { page = 1, pageSize = 20, location, city, language, dateFrom, dateTo } = {}
) {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safePageSize = Math.min(50, Math.max(1, parseInt(pageSize, 10) || 20));

  const query = {
    status: { $in: OPEN_OPPORTUNITY_STATUSES },
    openForVolunteerInterest: { $ne: false },
  };

  const locFilter = (city || location || '').trim();
  if (locFilter) {
    const locRegex = new RegExp(escapeRegex(locFilter), 'i');
    query.$or = [
      { city: locRegex },
      { 'venue.city': locRegex },
      { 'venue.area': locRegex },
      { 'venue.state': locRegex },
    ];
  }

  if (language && typeof language === 'string' && language.trim()) {
    query.language = new RegExp(escapeRegex(language.trim()), 'i');
  }

  if (dateFrom || dateTo) {
    const dateRange = {};
    if (dateFrom) {
      const from = new Date(dateFrom);
      if (!isNaN(from.getTime())) dateRange.$gte = from;
    }
    if (dateTo) {
      const to = new Date(dateTo);
      if (!isNaN(to.getTime())) {
        to.setHours(23, 59, 59, 999);
        dateRange.$lte = to;
      }
    }
    if (Object.keys(dateRange).length > 0) {
      query.$and = query.$and || [];
      query.$and.push({
        $or: [{ slotStart: dateRange }, { examDate: dateRange }],
      });
    }
  }

  const [openCount, total, requests] = await Promise.all([
    ScribeRequest.countDocuments({
      status: { $in: OPEN_OPPORTUNITY_STATUSES },
      openForVolunteerInterest: { $ne: false },
    }),
    ScribeRequest.countDocuments(query),
    ScribeRequest.find(query)
      .select(REQUEST_REDACTED_PROJECTION)
      .populate('examinationId', EXAM_TIMING_ONLY_PROJECTION)
      .sort({ examDate: 1, slotStart: 1, createdAt: -1 })
      .skip((safePage - 1) * safePageSize)
      .limit(safePageSize),
  ]);

  if (!requests.length) {
    return { items: [], total, openCount };
  }

  await Promise.all(requests.map((r) => ensureRequestPublicId(r)));

  const reqIds = requests.map((r) => r._id);
  const [myInterests, myCancelledForRequests, myConfirmedAssignments] = await Promise.all([
    VolunteerInterest.find({ volunteerId, requestId: { $in: reqIds } }),
    ConfirmedAssignment.find({
      volunteerId,
      requestId: { $in: reqIds },
      status: 'CANCELLED',
    }).select('requestId'),
    ConfirmedAssignment.find({ volunteerId, status: 'CONFIRMED' }).select('startsAt endsAt confirmedAt'),
  ]);

  const interestByReqId = new Map(myInterests.map((i) => [i.requestId.toString(), i]));
  const excludedReqIds = new Set(myCancelledForRequests.map((a) => a.requestId.toString()));

  const items = requests.map((req) => {
    const exam = req.examinationId || null;
    const sched = resolveRedactedScheduleAndLocation(req, exam);
    const interest = interestByReqId.get(req._id.toString()) || null;
    const isExcluded = excludedReqIds.has(req._id.toString());

    let hasConflict = false;
    if (sched.slotStart && sched.slotEnd && myConfirmedAssignments.length > 0) {
      hasConflict = myConfirmedAssignments.some((a) => {
        const aStart = a.startsAt ? new Date(a.startsAt) : (a.confirmedAt ? new Date(a.confirmedAt) : null);
        const aEnd = a.endsAt ? new Date(a.endsAt) : (aStart ? new Date(aStart.getTime() + 4 * 60 * 60 * 1000) : null);
        return hasScheduleOverlap(sched.slotStart, sched.slotEnd, aStart, aEnd);
      });
    }

    return toVolunteerOpportunityDTO(req, {
      exam,
      interest,
      isExcluded,
      hasConflict,
    });
  });

  return { items, total, openCount };
}

/**
 * List volunteer's own expressed interests using strictly redacted DTOs.
 * Never returns examination name, title, authority, or candidate PII.
 */
async function listInterests(volunteerId) {
  const items = await VolunteerInterest.find({ volunteerId })
    .populate({
      path: 'requestId',
      select: REQUEST_REDACTED_PROJECTION,
      populate: { path: 'examinationId', select: EXAM_TIMING_ONLY_PROJECTION },
    })
    .populate('examinationId', EXAM_TIMING_ONLY_PROJECTION)
    .sort({ updatedAt: -1 });

  await Promise.all(
    items.map((i) => (i.requestId ? ensureRequestPublicId(i.requestId) : Promise.resolve(null)))
  );

  return items.map((i) => {
    const req = i.requestId || null;
    const exam = req?.examinationId || i.examinationId || null;
    return toVolunteerInterestDTO(i, req, exam);
  });
}

/**
 * Record volunteer's expression of interest in a specific open candidate opportunity (by publicId).
 * Records interest only — does NOT assign or finalize a match, and never leaks exam title.
 */
async function expressRequestInterest(volunteerId, publicRequestId, data = {}) {
  const cleanPublicId = typeof publicRequestId === 'string' ? publicRequestId.trim() : '';
  if (!cleanPublicId) {
    throw HttpError.badRequest('Request ID is required.');
  }

  const volunteer = await User.findById(volunteerId).select('role status');
  if (!volunteer || volunteer.role !== 'VOLUNTEER' || volunteer.status !== 'ACTIVE') {
    throw HttpError.forbidden('Only active volunteer accounts can express interest.');
  }

  const req = await ScribeRequest.findOne({ publicId: cleanPublicId }).populate(
    'examinationId',
    'name title startsOn endsOn sessions'
  );
  if (!req) {
    throw HttpError.notFound('Open opportunity not found.');
  }

  if (!OPEN_OPPORTUNITY_STATUSES.includes(req.status) || req.openForVolunteerInterest === false) {
    throw HttpError.badRequest('This opportunity is no longer open for new volunteer interest.');
  }

  const previouslyWithdrawn = await ConfirmedAssignment.exists({
    requestId: req._id,
    volunteerId,
    status: 'CANCELLED',
  });
  if (previouslyWithdrawn) {
    throw HttpError.forbidden(
      'You previously withdrew from this request and cannot re-apply for replacement allocation.'
    );
  }

  const existing = await VolunteerInterest.findOne({ volunteerId, requestId: req._id });
  if (existing) {
    if (existing.status === 'ACTIVE') {
      throw HttpError.conflict('You have already expressed interest in this opportunity.');
    }
    if (existing.status === 'APPROVED') {
      throw HttpError.conflict('Your interest for this opportunity has already been approved.');
    }
    if (existing.status === 'REJECTED') {
      throw HttpError.conflict('Your previous interest for this opportunity was not selected by an administrator.');
    }
  }

  const exam = req.examinationId || null;
  let session = null;
  if (exam && exam.sessions && req.sessionId) {
    session =
      exam.sessions.id?.(req.sessionId) ||
      exam.sessions.find((s) => s._id.toString() === req.sessionId.toString()) ||
      null;
  }

  const { startsAt, endsAt } = getExamTimeRange(exam, session, req);
  if (startsAt && endsAt) {
    const scheduleConflict = await findVolunteerScheduleConflict(volunteerId, { startsAt, endsAt });
    if (scheduleConflict.hasConflict) {
      throw HttpError.conflict(
        'Cannot express interest: You already have a conflicting confirmed assignment or accepted invitation during this time slot.'
      );
    }
  }

  const conflict = await checkVolunteerConflict(volunteerId, exam, session, null, req);
  if (conflict.hasConflict) {
    throw HttpError.conflict(
      'Cannot express interest: You already have a confirmed scribe assignment overlapping this time slot.'
    );
  }

  const interest = await VolunteerInterest.findOneAndUpdate(
    { volunteerId, requestId: req._id },
    {
      $set: {
        volunteerId,
        requestId: req._id,
        examinationId: exam ? exam._id : null,
        status: 'ACTIVE',
        notes: data.notes ? String(data.notes).trim() : null,
        languagesConfirmed: Boolean(data.languagesConfirmed),
        availabilityConfirmed: Boolean(data.availabilityConfirmed),
        locationConfirmed: Boolean(data.locationConfirmed),
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

  // Redacted notification to volunteer (NO exam name, NO candidate PII)
  await notify({
    userId: volunteerId,
    type: 'INTEREST_RECORDED',
    title: 'Interest Recorded — Pending Admin Review',
    body: `Your interest in Opportunity ${req.publicId} (${req.city || 'Location TBD'}, Language: ${req.language || 'Specified'}) has been recorded and is pending administrator review.`,
    linkPath: '/volunteer/interests.html',
    requestId: req._id,
  });

  // Full notification to administrators
  const adminExamLabel = req.examinationName || exam?.name || exam?.title || 'Examination';
  await notify({
    adminAlert: true,
    type: 'VOLUNTEER_INTEREST_SUBMITTED',
    title: 'New Volunteer Interest Received',
    body: `A volunteer expressed interest in request ${req.reference || req.publicId} for ${adminExamLabel}. Review language, location, and time-slot compatibility to approve or reject.`,
    linkPath: `/admin/requests.html?id=${req._id}`,
    requestId: req._id,
  });

  return toVolunteerInterestDTO(interest, req, exam, session);
}

/**
 * Withdraw volunteer's pending/active interest on a specific opportunity (by publicId).
 */
async function withdrawRequestInterest(volunteerId, publicRequestId) {
  const cleanPublicId = typeof publicRequestId === 'string' ? publicRequestId.trim() : '';
  const req = await ScribeRequest.findOne({ publicId: cleanPublicId }).select(REQUEST_REDACTED_PROJECTION);
  if (!req) {
    throw HttpError.notFound('Opportunity not found.');
  }

  const interest = await VolunteerInterest.findOne({ volunteerId, requestId: req._id });
  if (!interest) {
    throw HttpError.notFound('Interest record not found.');
  }

  if (interest.status === 'APPROVED') {
    throw HttpError.badRequest(
      'Approved commitments cannot be withdrawn via interest withdrawal. Please cancel the confirmed commitment instead.'
    );
  }

  if (interest.status === 'WITHDRAWN') {
    throw HttpError.badRequest('Interest is already withdrawn.');
  }

  interest.status = 'WITHDRAWN';
  await interest.save();

  return {
    id: interest._id.toString(),
    requestId: req.publicId,
    status: 'WITHDRAWN',
    statusLabel: 'Withdrawn',
  };
}

/**
 * Legacy exam-scoped interest endpoint — intentionally disabled to prevent volunteers
 * from probing examination IDs or discovering examination names.
 */
async function setInterest() {
  throw HttpError.forbidden(
    'Direct interest by examination is disabled to protect examination privacy. Please express interest on an open redacted opportunity using its Request ID.'
  );
}

async function withdrawInterest() {
  throw HttpError.forbidden(
    'Direct withdrawal by examination is disabled. Please withdraw interest using the opportunity Request ID.'
  );
}

module.exports = {
  listOpenOpportunities,
  listInterests,
  expressRequestInterest,
  withdrawRequestInterest,
  setInterest,
  withdrawInterest,
};
