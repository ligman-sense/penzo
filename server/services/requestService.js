'use strict';

const mongoose = require('mongoose');
const ScribeRequest = require('../models/ScribeRequest');
const RequestStatusHistory = require('../models/RequestStatusHistory');
const ConfirmedAssignment = require('../models/ConfirmedAssignment');
const Examination = require('../models/Examination');
const User = require('../models/User');
const { generateAllocationId } = require('../utils/allocationId');
const { HttpError } = require('../utils/httpError');
const { canEdit, canCancel, assertTransition, REQUEST_STATUS_LABEL } = require('./requestStateMachine');
const { notify } = require('./notificationService');
const { ensureRequestPublicId, DEFAULT_TIME_ZONE } = require('./volunteerRedactionService');

const ACTIVE_REQUEST_STATUSES = [
  'SUBMITTED',
  'PENDING_REVIEW',
  'AWAITING_VOLUNTEER',
  'MATCH_PROPOSED',
  'VOLUNTEER_ACCEPTED',
  'AWAITING_CANDIDATE_CONFIRMATION',
  'CONFIRMED',
  'REPLACEMENT_REQUIRED',
];

async function generateReference() {
  const year = new Date().getFullYear();
  let candidateRef;
  let exists = true;
  let attempts = 0;
  const count = await ScribeRequest.countDocuments();
  let seqNum = count + 1;

  while (exists && attempts < 25) {
    const seq = String(seqNum).padStart(5, '0');
    candidateRef = `REQ-${year}-${seq}`;
    exists = await ScribeRequest.exists({ reference: candidateRef });
    if (exists) {
      seqNum++;
      attempts++;
    }
  }

  if (exists) {
    const crypto = require('crypto');
    candidateRef = `REQ-${year}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  }

  return candidateRef;
}

async function listRequests(candidateId, scope = 'all') {
  const filter = { candidateId };

  if (scope === 'active') {
    filter.status = { $nin: ['COMPLETED', 'CANCELLED', 'REJECTED'] };
  } else if (scope === 'past') {
    filter.status = { $in: ['COMPLETED', 'CANCELLED', 'REJECTED'] };
  }

  const items = await ScribeRequest.find(filter)
    .populate('examinationId', 'name title slug authority locations sessions startsOn endsOn')
    .sort({ createdAt: -1 });

  return Promise.all(items.map(async (r) => {
    const exam = r.examinationId;
    let session = null;
    if (exam && exam.sessions && r.sessionId) {
      session = exam.sessions.id(r.sessionId) || exam.sessions.find(s => s._id.toString() === r.sessionId.toString());
    }
    let allocationId = null;
    if (r.status === 'CONFIRMED') {
      const a = await ConfirmedAssignment.findOne({ requestId: r._id, status: 'CONFIRMED' }).select('allocationId');
      allocationId = a?.allocationId || null;
    }
    const examTitle = r.examinationName || exam?.name || exam?.title || null;
    const examStartsOn = r.examDate || r.slotStart || session?.startsAt || exam?.startsOn || null;
    const examEndsOn = r.slotEnd || session?.endsAt || exam?.endsOn || null;
    return {
      id: r._id.toString(),
      publicId: r.publicId || null,
      reference: r.reference,
      allocationId,
      status: r.status,
      statusLabel: REQUEST_STATUS_LABEL[r.status] || r.status,
      language: r.language,
      city: r.city,
      examDate: examStartsOn,
      slotStart: r.slotStart || session?.startsAt || exam?.startsOn || null,
      slotEnd: examEndsOn,
      timeZone: r.timeZone || DEFAULT_TIME_ZONE,
      requirements: r.requirements,
      createdAt: r.createdAt,
      submittedAt: r.submittedAt,
      cancelReason: r.cancelReason,
      examinationName: examTitle,
      examination: (exam || examTitle) ? {
        id: exam ? exam._id.toString() : null,
        name: examTitle,
        authority: exam?.authority || '',
        slug: exam?.slug || null,
        startsOn: examStartsOn,
        endsOn: examEndsOn,
      } : null,
      session: session ? {
        id: session._id.toString(),
        label: session.label || session.name,
        startsAt: session.startsAt,
        endsAt: session.endsAt,
      } : (r.slotStart ? {
        id: 'custom',
        label: 'Scheduled Slot',
        startsAt: r.slotStart,
        endsAt: r.slotEnd || r.slotStart,
      } : null),
    };
  }));
}

async function createRequest(candidateId, data) {
  const user = await User.findById(candidateId);
  if (!user || !user.profileComplete) {
    throw HttpError.profileIncomplete('Please complete your candidate profile before submitting a request.');
  }

  let exam = null;
  if (data.examinationId) {
    if (!mongoose.Types.ObjectId.isValid(data.examinationId)) {
      throw HttpError.badRequest('Invalid examination identifier.');
    }
    exam = await Examination.findById(data.examinationId);
    if (!exam) throw HttpError.notFound('Examination not found.');
  }

  const rawExamName =
    (typeof data.examinationName === 'string' && data.examinationName.trim()) ||
    (typeof data.examName === 'string' && data.examName.trim()) ||
    (typeof data.examinationTitle === 'string' && data.examinationTitle.trim()) ||
    (exam ? (exam.name || exam.title || '').trim() : '');

  if (!rawExamName || rawExamName.length < 2) {
    throw HttpError.badRequest('Examination name is required.');
  }

  const v = data.venue || {};
  const centreName = v.centreName || data.venueCentreName || null;
  const address = v.address || data.venueAddress || null;
  const area = v.area || data.venueArea || null;
  const venueCity = v.city || data.venueCity || data.city || null;
  const state = v.state || data.venueState || null;
  const pincode = v.pincode || data.venuePincode || null;
  const landmark = v.landmark || data.venueLandmark || null;
  const mapLink = v.mapLink || data.venueMapLink || null;

  const city = (typeof data.city === 'string' && data.city.trim()) || (typeof venueCity === 'string' && venueCity.trim()) || '';
  if (!city) {
    throw HttpError.badRequest('Examination location (city) is required.');
  }

  const language = typeof data.language === 'string' ? data.language.trim() : '';
  if (!language) {
    throw HttpError.badRequest('Required scribe language is required.');
  }

  let session = null;
  if (exam && exam.sessions && data.sessionId) {
    session = exam.sessions.id(data.sessionId) || exam.sessions.find((s) => s._id.toString() === String(data.sessionId));
    if (!session) {
      throw HttpError.badRequest('Selected examination session was not found.');
    }
  } else if (exam && exam.sessions && exam.sessions.length === 1) {
    session = exam.sessions[0];
  }

  let slotStart = data.slotStart ? new Date(data.slotStart) : null;
  let slotEnd = data.slotEnd ? new Date(data.slotEnd) : null;
  let examDate = data.examDate ? new Date(data.examDate) : null;

  if (slotStart && isNaN(slotStart.getTime())) {
    throw HttpError.badRequest('Invalid examination start time.');
  }
  if (slotEnd && isNaN(slotEnd.getTime())) {
    throw HttpError.badRequest('Invalid examination end time.');
  }
  if (examDate && isNaN(examDate.getTime())) {
    throw HttpError.badRequest('Invalid examination date.');
  }

  if (!slotStart && session?.startsAt) slotStart = new Date(session.startsAt);
  if (!slotEnd && session?.endsAt) slotEnd = new Date(session.endsAt);
  if (!slotStart && exam?.startsOn) slotStart = new Date(exam.startsOn);
  if (!slotEnd && exam?.endsOn) slotEnd = new Date(exam.endsOn);
  if (!slotStart && examDate) slotStart = new Date(examDate);
  if (!examDate && slotStart) examDate = new Date(slotStart);
  if (slotStart && !slotEnd) {
    slotEnd = new Date(slotStart.getTime() + 3.5 * 60 * 60 * 1000);
  }

  if (slotStart && slotEnd && slotEnd <= slotStart) {
    throw HttpError.badRequest('Examination end time must be after start time.');
  }

  const timeZone =
    (typeof data.timeZone === 'string' && data.timeZone.trim()) || DEFAULT_TIME_ZONE;

  // Prevent duplicate active request for this candidate and examination (or custom title + slot)
  if (exam) {
    const existing = await ScribeRequest.findOne({
      candidateId,
      examinationId: exam._id,
      status: { $in: ACTIVE_REQUEST_STATUSES },
    });
    if (existing) {
      throw HttpError.conflict('You already have an active request for this examination.');
    }
  } else if (slotStart) {
    const existingCustom = await ScribeRequest.findOne({
      candidateId,
      examinationName: rawExamName,
      slotStart,
      status: { $in: ACTIVE_REQUEST_STATUSES },
    });
    if (existingCustom) {
      throw HttpError.conflict('You already have an active request for this examination and time slot.');
    }
  }

  const reference = await generateReference();
  const publicId = ScribeRequest.generatePublicRequestId();
  let request;
  try {
    request = await ScribeRequest.create({
      candidateId,
      examinationId: exam ? exam._id : null,
      examinationName: rawExamName,
      sessionId: session ? session._id : (data.sessionId || null),
      publicId,
      reference,
      status: 'SUBMITTED',
      openForVolunteerInterest: true,
      language,
      city,
      examDate,
      slotStart,
      slotEnd,
      timeZone,
      requirements: data.requirements || null,
      venue: {
        centreName,
        address,
        area,
        city: venueCity || city,
        state,
        pincode,
        landmark,
        mapLink,
        confirmed: false,
        confirmedAt: null,
        confirmedBy: null,
      },
      submittedAt: new Date(),
    });
  } catch (err) {
    if (err.code === 11000) {
      throw HttpError.conflict('You already have an active request for this examination.');
    }
    throw err;
  }

  await RequestStatusHistory.create({
    requestId: request._id,
    fromStatus: null,
    toStatus: 'SUBMITTED',
    actorType: 'CANDIDATE',
    actorUserId: candidateId,
    reason: 'Initial request submission',
  });

  await notify({
    userId: candidateId,
    type: 'REQUEST_SUBMITTED',
    title: 'Scribe Request Submitted',
    body: `Your request ${reference} for ${rawExamName} has been submitted.`,
    linkPath: `/candidate/request-details.html?id=${request._id}`,
    requestId: request._id,
  });

  return getRequest(candidateId, request._id.toString());
}

async function getRequest(candidateId, requestId) {
  if (!mongoose.Types.ObjectId.isValid(requestId)) {
    throw HttpError.notFound('Request not found.');
  }

  const request = await ScribeRequest.findOne({ _id: requestId, candidateId })
    .populate('examinationId')
    .populate('candidateId', 'mobileE164 email status');

  if (!request) throw HttpError.notFound('Request not found.');

  const history = await RequestStatusHistory.find({ requestId })
    .sort({ createdAt: 1 })
    .populate('actorAdminId', 'name');

  const exam = request.examinationId;
  let session = null;
  if (exam && exam.sessions && request.sessionId) {
    session = exam.sessions.id(request.sessionId) || exam.sessions.find(s => s._id.toString() === request.sessionId.toString());
  }

  // Fetch confirmed allocation details if confirmed (Privacy safe: no volunteer personal data)
  let activeAssignment = null;
  if (request.status === 'CONFIRMED') {
    activeAssignment = await ConfirmedAssignment.findOne({
      requestId: request._id,
      status: 'CONFIRMED',
    });
    if (activeAssignment && !activeAssignment.allocationId) {
      activeAssignment.allocationId = await generateAllocationId();
      await activeAssignment.save();
    }
  }

  const examTitle = request.examinationName || exam?.name || exam?.title || null;
  const examStartsOn = request.examDate || request.slotStart || session?.startsAt || exam?.startsOn || null;
  const examEndsOn = request.slotEnd || session?.endsAt || exam?.endsOn || null;

  return {
    id: request._id.toString(),
    publicId: request.publicId || null,
    reference: request.reference,
    status: request.status,
    statusLabel: REQUEST_STATUS_LABEL[request.status] || request.status,
    allocation: activeAssignment ? {
      allocationId: activeAssignment.allocationId,
      status: activeAssignment.status,
      reportingTime: activeAssignment.reportingTime || null,
      meetingPoint: activeAssignment.meetingPoint || null,
      reportingInstructions: activeAssignment.reportingInstructions || null,
      reportingDetailsUpdatedAt: activeAssignment.reportingDetailsUpdatedAt || null,
      confirmedAt: activeAssignment.confirmedAt,
    } : null,
    language: request.language,
    city: request.city,
    examDate: examStartsOn,
    slotStart: request.slotStart || session?.startsAt || exam?.startsOn || null,
    slotEnd: examEndsOn,
    timeZone: request.timeZone || DEFAULT_TIME_ZONE,
    venue: request.venue || null,
    requirements: request.requirements,
    cancelReason: request.cancelReason,
    createdAt: request.createdAt,
    submittedAt: request.submittedAt,
    examinationName: examTitle,
    examination: (exam || examTitle) ? {
      id: exam ? exam._id.toString() : null,
      name: examTitle,
      authority: exam?.authority || '',
      slug: exam?.slug || null,
      startsOn: examStartsOn,
      endsOn: examEndsOn,
      locations: exam?.locations || [],
      scribeEligibilityInfo: exam?.scribeEligibilityInfo || null,
      scribeRequestInstructions: exam?.scribeRequestInstructions || null,
      requiredDocuments: exam?.requiredDocuments || null,
    } : null,
    session: session ? {
      id: session._id.toString(),
      label: session.label || session.name,
      startsAt: session.startsAt,
      endsAt: session.endsAt,
    } : (request.slotStart ? {
      id: 'custom',
      label: 'Scheduled Slot',
      startsAt: request.slotStart,
      endsAt: request.slotEnd || request.slotStart,
    } : null),
    history: history.map((h) => ({
      id: h._id.toString(),
      fromStatus: h.fromStatus,
      toStatus: h.toStatus,
      fromLabel: h.fromStatus ? REQUEST_STATUS_LABEL[h.fromStatus] : null,
      toLabel: REQUEST_STATUS_LABEL[h.toStatus],
      actor: h.actorType === 'ADMIN' ? (h.actorAdminId?.name || 'Administrator') : h.actorType,
      reason: h.reason,
      createdAt: h.createdAt,
    })),
  };
}

async function updateRequest(candidateId, requestId, data) {
  if (!mongoose.Types.ObjectId.isValid(requestId)) {
    throw HttpError.notFound('Request not found.');
  }

  const request = await ScribeRequest.findOne({ _id: requestId, candidateId });
  if (!request) throw HttpError.notFound('Request not found.');

  if (!canEdit(request.status)) {
    throw HttpError.badRequest('This request cannot be modified in its current status.');
  }

  if (data.examinationName !== undefined) {
    const trimmed = String(data.examinationName || '').trim();
    if (!trimmed || trimmed.length < 2) {
      throw HttpError.badRequest('Examination name cannot be blank.');
    }
    request.examinationName = trimmed;
  }
  if (data.language !== undefined) {
    const trimmedLang = String(data.language || '').trim();
    if (!trimmedLang) throw HttpError.badRequest('Required scribe language cannot be blank.');
    request.language = trimmedLang;
  }
  if (data.city !== undefined) {
    const trimmedCity = String(data.city || '').trim();
    if (!trimmedCity) throw HttpError.badRequest('Examination location (city) cannot be blank.');
    request.city = trimmedCity;
  }
  if (data.examDate !== undefined) {
    const d = data.examDate ? new Date(data.examDate) : null;
    if (d && isNaN(d.getTime())) throw HttpError.badRequest('Invalid examination date.');
    request.examDate = d;
  }
  if (data.slotStart !== undefined) {
    const d = data.slotStart ? new Date(data.slotStart) : null;
    if (d && isNaN(d.getTime())) throw HttpError.badRequest('Invalid start time.');
    request.slotStart = d;
  }
  if (data.slotEnd !== undefined) {
    const d = data.slotEnd ? new Date(data.slotEnd) : null;
    if (d && isNaN(d.getTime())) throw HttpError.badRequest('Invalid end time.');
    request.slotEnd = d;
  }
  if (request.slotStart && request.slotEnd && request.slotEnd <= request.slotStart) {
    throw HttpError.badRequest('Examination end time must be after start time.');
  }
  if (data.timeZone !== undefined && data.timeZone) {
    request.timeZone = String(data.timeZone).trim();
  }
  if (data.requirements !== undefined) request.requirements = data.requirements;
  if (data.sessionId !== undefined) request.sessionId = data.sessionId;
  if (data.venue && typeof data.venue === 'object') {
    request.venue = {
      ...(request.venue?.toObject ? request.venue.toObject() : (request.venue || {})),
      ...data.venue,
    };
  }

  await request.save();
  return getRequest(candidateId, requestId);
}

async function cancelRequest(candidateId, requestId, reason) {
  if (!mongoose.Types.ObjectId.isValid(requestId)) {
    throw HttpError.notFound('Request not found.');
  }

  const request = await ScribeRequest.findOne({ _id: requestId, candidateId });
  if (!request) throw HttpError.notFound('Request not found.');

  if (!canCancel(request.status)) {
    throw HttpError.badRequest('This request cannot be cancelled in its current status.');
  }

  assertTransition(request.status, 'CANCELLED');
  const prevStatus = request.status;
  request.status = 'CANCELLED';
  request.openForVolunteerInterest = false;
  request.cancelReason = reason || null;
  await request.save();

  // If there was an active confirmed allocation, cancel it and notify volunteer (REDACTED: NO exam name)
  const activeAssignment = await ConfirmedAssignment.findOne({
    requestId: request._id,
    status: 'CONFIRMED',
  });
  if (activeAssignment) {
    activeAssignment.status = 'CANCELLED';
    activeAssignment.cancelledAt = new Date();
    activeAssignment.cancelledBy = candidateId;
    activeAssignment.cancelReason = reason || 'Request cancelled by candidate';
    await activeAssignment.save();

    const publicId = await ensureRequestPublicId(request);

    await notify({
      userId: activeAssignment.volunteerId,
      type: 'ASSIGNMENT_CANCELLED',
      title: 'Scribe Assignment Cancelled',
      body: `The scribe allocation for Opportunity ${publicId || ''} has been cancelled by the candidate. Your commitment has been released.`.replace(/\s+/g, ' ').trim(),
      linkPath: '/volunteer/commitments.html',
      requestId: request._id,
    });
  }

  await RequestStatusHistory.create({
    requestId: request._id,
    fromStatus: prevStatus,
    toStatus: 'CANCELLED',
    actorType: 'CANDIDATE',
    actorUserId: candidateId,
    reason: reason || 'Cancelled by candidate',
  });

  await notify({
    userId: candidateId,
    type: 'REQUEST_CANCELLED',
    title: 'Request Cancelled',
    body: `Your scribe request (${request.reference}) has been cancelled.`,
    linkPath: '/candidate/requests.html',
    requestId: request._id,
  });

  return getRequest(candidateId, requestId);
}

module.exports = {
  listRequests,
  createRequest,
  getRequest,
  updateRequest,
  cancelRequest,
};
