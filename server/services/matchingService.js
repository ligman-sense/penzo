'use strict';

const mongoose = require('mongoose');
const User = require('../models/User');
const CandidateProfile = require('../models/CandidateProfile');
const VolunteerProfile = require('../models/VolunteerProfile');
const VolunteerInterest = require('../models/VolunteerInterest');
const VolunteerAvailability = require('../models/VolunteerAvailability');
const ConfirmedAssignment = require('../models/ConfirmedAssignment');
const MatchProposal = require('../models/MatchProposal');
const ScribeRequest = require('../models/ScribeRequest');
const Examination = require('../models/Examination');
const RequestStatusHistory = require('../models/RequestStatusHistory');
const VerificationRecord = require('../models/VerificationRecord');
const { writeAudit } = require('./auditService');
const { notify } = require('./notificationService');
const { assertTransition, REQUEST_STATUS_LABEL } = require('./requestStateMachine');
const {
  checkVolunteerConflict,
  getExamTimeRange,
  findVolunteerScheduleConflict,
} = require('../utils/conflictChecker');
const { HttpError } = require('../utils/httpError');
const { escapeRegex } = require('../utils/regex');
const { generateAllocationId } = require('../utils/allocationId');
const {
  ensureRequestPublicId,
  parseLanguagesList,
  resolveRedactedScheduleAndLocation,
} = require('./volunteerRedactionService');

async function generateMatchReference() {
  const crypto = require('crypto');
  const year = new Date().getFullYear();
  let candidateRef;
  let exists = true;
  let attempts = 0;

  while (exists && attempts < 25) {
    const token = crypto.randomBytes(3).toString('hex').toUpperCase();
    candidateRef = `MAT-${year}-${token}`;
    exists = await MatchProposal.exists({ matchReference: candidateRef });
    attempts++;
  }

  return candidateRef;
}

/**
 * Privacy-preserving matching engine: compares ONLY:
 * 1. Required language(s) and volunteer language capability/preferences (35 pts)
 * 2. Location compatibility (30 pts)
 * 3. Examination date/time slot against volunteer availability and existing assignment conflicts (35 pts)
 *
 * Strictly excludes examination title/name, category inference, candidate identity,
 * disability/assistance details, subjects, qualifications, and experience.
 */
function scoreVolunteer(request, exam, session, volunteer, profile, availability, assignments, isVerified) {
  let score = 0;
  const breakdown = {};
  const reasons = [];
  const matrix = {};
  let hasBlockingFailure = false;
  let blockingReason = null;
  let needsReview = false;

  const sched = resolveRedactedScheduleAndLocation(request, exam, session);
  const reqStart = sched.slotStart ? new Date(sched.slotStart) : null;
  const reqEnd = sched.slotEnd
    ? new Date(sched.slotEnd)
    : (reqStart ? new Date(reqStart.getTime() + 4 * 60 * 60 * 1000) : null);

  // 1. Mandatory check: Overlapping confirmed assignments (cannot be overridden)
  let hasOverlap = false;
  if (reqStart && reqEnd) {
    hasOverlap = assignments.some((a) => {
      if (a.status !== 'CONFIRMED') return false;
      const aStart = a.startsAt ? new Date(a.startsAt) : (a.confirmedAt ? new Date(a.confirmedAt) : null);
      const aEnd = a.endsAt ? new Date(a.endsAt) : (aStart ? new Date(aStart.getTime() + 4 * 60 * 60 * 1000) : null);
      if (!aStart || !aEnd) return false;
      return aStart < reqEnd && aEnd > reqStart;
    });

    if (hasOverlap) {
      hasBlockingFailure = true;
      blockingReason = 'Volunteer has an overlapping confirmed examination assignment during this time slot.';
      reasons.push(blockingReason);
    }
  }

  // 2. Verification status flag for administrative manual review (non-scoring)
  if (!isVerified) {
    needsReview = true;
    reasons.push('Volunteer identity verification is pending review.');
  }

  // 3. Criterion A: Required Language(s) Compatibility (35%)
  const reqLanguages = parseLanguagesList(request.language).map((l) => l.toLowerCase());
  const rawVolLangs = (profile.languages && profile.languages.length ? profile.languages : profile.preferredLanguages) || [];
  const volLanguages = rawVolLangs.map((l) => String(l).toLowerCase().trim()).filter(Boolean);

  let langScore = 0;
  let langMatch = false;
  let langReason = '';

  if (reqLanguages.length > 0 && volLanguages.length > 0) {
    const matchedLangs = reqLanguages.filter((rl) =>
      volLanguages.some((vl) => vl === rl || vl.includes(rl) || rl.includes(vl))
    );
    if (matchedLangs.length === reqLanguages.length) {
      langScore = 35;
      langMatch = true;
      langReason = `Compatible: Volunteer languages (${rawVolLangs.join(', ')}) satisfy required ${request.language}.`;
    } else if (matchedLangs.length > 0) {
      langScore = 20;
      langMatch = true;
      langReason = `Partially compatible: Volunteer matches ${matchedLangs.join(', ')} of required ${request.language}.`;
    } else {
      langScore = 0;
      langMatch = false;
      needsReview = true;
      langReason = `Incompatible: Candidate requires ${request.language}; volunteer lists ${rawVolLangs.join(', ')}.`;
    }
  } else if (reqLanguages.length === 0) {
    langScore = 35;
    langMatch = true;
    langReason = 'Compatible: No restricted language requirement specified.';
  } else {
    langScore = 0;
    langMatch = false;
    needsReview = true;
    langReason = `Incompatible: Candidate requires ${request.language}; volunteer has no languages listed.`;
  }
  reasons.push(langReason);
  breakdown.language = langScore;
  score += langScore;

  // 4. Criterion B: Location Compatibility (30%)
  const reqCityRaw = request.city || request.venue?.city || '';
  const reqCity = reqCityRaw.toLowerCase().trim();
  const volCity = (profile.city || '').toLowerCase().trim();
  const rawServLocations = (profile.serviceLocations && profile.serviceLocations.length ? profile.serviceLocations : profile.availableRegions) || [];
  const servLocations = rawServLocations.map((l) => String(l).toLowerCase().trim()).filter(Boolean);

  let locationScore = 0;
  let locationMatch = false;
  let locationReason = '';

  if (reqCity && (volCity === reqCity || servLocations.some((s) => s === reqCity || s.includes(reqCity) || reqCity.includes(s)))) {
    locationScore = 30;
    locationMatch = true;
    locationReason = `Compatible: Volunteer is located in or serves ${reqCityRaw}.`;
  } else if (!reqCity) {
    locationScore = 30;
    locationMatch = true;
    locationReason = 'Compatible: No specific city constraint specified.';
  } else if (volCity) {
    locationScore = 0;
    locationMatch = false;
    needsReview = true;
    locationReason = `Incompatible: Request city is ${reqCityRaw}; volunteer is based in ${profile.city}.`;
  } else {
    locationScore = 0;
    locationMatch = false;
    needsReview = true;
    locationReason = `Incompatible: Request city is ${reqCityRaw}; volunteer city not specified.`;
  }
  reasons.push(locationReason);
  breakdown.location = locationScore;
  score += locationScore;

  // 5. Criterion C: Examination Date / Time Slot Availability & Conflicts (35%)
  let dateTimeScore = 0;
  let timeMatch = false;
  let slotCompatible = false;
  let slotReason = '';

  if (hasOverlap) {
    dateTimeScore = 0;
    timeMatch = false;
    slotCompatible = false;
    slotReason = 'Blocked: Overlapping confirmed assignment during this examination time slot.';
  } else if (reqStart && reqEnd) {
    const isExplicitlyAvailable = availability.some((av) => {
      if (av.status !== 'OPEN') return false;
      const avStart = new Date(av.startsAt);
      const avEnd = new Date(av.endsAt);
      return avStart <= reqStart && avEnd >= reqEnd;
    });

    if (isExplicitlyAvailable) {
      dateTimeScore = 35;
      timeMatch = true;
      slotCompatible = true;
      slotReason = 'Compatible: Volunteer has an open availability slot covering the examination window.';
    } else if (availability.length > 0) {
      dateTimeScore = 0;
      timeMatch = false;
      slotCompatible = false;
      needsReview = true;
      slotReason = 'Incompatible: Volunteer defined availability slots, but none cover this examination time slot.';
    } else {
      dateTimeScore = 20;
      timeMatch = false;
      slotCompatible = true;
      slotReason = 'No schedule conflict detected; calendar availability slots not specified (verify manually).';
    }
  } else {
    dateTimeScore = 25;
    timeMatch = true;
    slotCompatible = true;
    slotReason = 'No schedule conflict detected for the examination date.';
  }
  reasons.push(slotReason);
  breakdown.dateTime = dateTimeScore;
  score += dateTimeScore;

  const criteria = {
    language: {
      compatible: langMatch,
      score: langScore,
      maxScore: 35,
      reason: langReason,
    },
    location: {
      compatible: locationMatch,
      score: locationScore,
      maxScore: 30,
      reason: locationReason,
    },
    slotAvailability: {
      compatible: slotCompatible,
      hasConflict: hasOverlap,
      score: dateTimeScore,
      maxScore: 35,
      reason: slotReason,
    },
  };

  matrix.dateMatch = !hasOverlap;
  matrix.timeMatch = timeMatch;
  matrix.slotCompatible = slotCompatible;
  matrix.locationMatch = locationMatch;
  matrix.languageMatch = langMatch;
  matrix.isVerified = isVerified;

  return {
    score: Math.min(100, Math.max(0, score)),
    scoreBreakdown: breakdown,
    criteria,
    compatibility: { reasons, matrix, criteria },
    hasBlockingFailure,
    blockingReason,
    needsReview,
    isFinal: false,
  };
}

/**
 * Retrieve interested volunteers for a candidate request using ONLY privacy-preserving criteria:
 * language, location, and date/time slot availability + conflicts.
 */
async function findPotentialMatches(requestId) {
  const request = await ScribeRequest.findById(requestId).populate('examinationId');
  if (!request) throw HttpError.notFound('Request not found.');

  await ensureRequestPublicId(request);
  const exam = request.examinationId || null;

  let session = null;
  if (exam && exam.sessions && request.sessionId) {
    session = exam.sessions.id(request.sessionId) || exam.sessions.find((s) => s._id.toString() === request.sessionId.toString());
  }
  if (!session && exam && exam.sessions?.length === 1) {
    session = exam.sessions[0];
  }

  // Backend exclusion: Find volunteers who previously had a cancelled/withdrawn assignment for THIS particular request
  const withdrawnAssignments = await ConfirmedAssignment.find({
    requestId,
    status: 'CANCELLED',
  }).select('volunteerId');
  const withdrawnVolunteerIds = new Set(withdrawnAssignments.map((a) => a.volunteerId.toString()));

  // Query active volunteer interests for THIS specific request (plus legacy exam-only records if any)
  const interestOr = [{ requestId: request._id }];
  if (exam?._id) {
    interestOr.push({ requestId: null, examinationId: exam._id });
  }
  const interests = await VolunteerInterest.find({
    status: 'ACTIVE',
    $or: interestOr,
  })
    .populate('volunteerId')
    .sort({ createdAt: 1 });

  // Deduplicate by volunteerId preferring request-specific interest
  const interestByVol = new Map();
  for (const intr of interests) {
    const vol = intr.volunteerId;
    if (!vol) continue;
    const vid = vol._id.toString();
    const existing = interestByVol.get(vid);
    if (!existing || (intr.requestId && !existing.requestId)) {
      interestByVol.set(vid, intr);
    }
  }

  const eligible = [];
  const requiresReview = [];

  for (const interest of interestByVol.values()) {
    const vol = interest.volunteerId;
    if (!vol || vol.role !== 'VOLUNTEER' || vol.status !== 'ACTIVE' || !vol.profileComplete) {
      continue;
    }

    // Backend exclusion: Exclude volunteer who previously withdrew from this specific request
    if (withdrawnVolunteerIds.has(vol._id.toString())) {
      continue;
    }

    const profile = await VolunteerProfile.findOne({ userId: vol._id });
    if (!profile) continue;

    const isVerified = vol.verificationStatus === 'VERIFIED';

    const [availability, assignments] = await Promise.all([
      VolunteerAvailability.find({ volunteerId: vol._id }),
      ConfirmedAssignment.find({ volunteerId: vol._id }),
    ]);

    const scored = scoreVolunteer(request, exam, session, vol, profile, availability, assignments, isVerified);

    const matchItem = {
      volunteerId: vol._id.toString(),
      volunteerName: profile.fullName || (profile.firstName ? `${profile.firstName} ${profile.lastName || ''}`.trim() : 'Volunteer'),
      volunteerMobile: vol.mobileE164,
      volunteerEmail: vol.email,
      volunteerCity: profile.city || '(City not set)',
      serviceLocations: profile.serviceLocations || [],
      languages: profile.languages || profile.preferredLanguages || [],
      isVerified,
      verificationStatus: vol.verificationStatus || (isVerified ? 'VERIFIED' : 'PENDING'),
      interestId: interest._id.toString(),
      interestStatus: interest.status,
      interestNotes: interest.notes,
      score: scored.score,
      scoreBreakdown: scored.scoreBreakdown,
      criteria: scored.criteria,
      compatibility: scored.compatibility,
      hasBlockingFailure: scored.hasBlockingFailure,
      blockingReason: scored.blockingReason,
      needsReview: scored.needsReview,
      isFinal: false,
      requiresAdminApproval: true,
    };

    if (!scored.hasBlockingFailure && isVerified && !scored.needsReview) {
      eligible.push(matchItem);
    } else {
      requiresReview.push(matchItem);
    }
  }

  eligible.sort((a, b) => b.score - a.score);
  requiresReview.sort((a, b) => b.score - a.score);

  const sched = resolveRedactedScheduleAndLocation(request, exam, session);
  const examTitle = request.examinationName || exam?.name || exam?.title || 'Examination';

  return {
    request: {
      id: request._id.toString(),
      publicId: request.publicId,
      reference: request.reference,
      status: request.status,
      language: request.language,
      city: request.city,
      examDate: sched.examDate,
      slotStart: sched.slotStart,
      slotEnd: sched.slotEnd,
      timeZone: sched.timeZone,
      venue: request.venue || null,
      requirements: request.requirements,
      examinationName: examTitle,
      examination: {
        id: exam ? exam._id.toString() : null,
        name: examTitle,
        authority: exam?.authority || exam?.conductingBody || '',
        startsOn: sched.examDate,
        endsOn: sched.slotEnd,
      },
      session: session ? {
        id: session._id.toString(),
        name: session.name || session.label || 'Main Session',
        label: session.label || session.name || 'Main Session',
        startsAt: session.startsAt,
        endsAt: session.endsAt,
      } : (sched.slotStart ? {
        id: 'default',
        name: 'Scheduled Slot',
        label: 'Scheduled Slot',
        startsAt: sched.slotStart,
        endsAt: sched.slotEnd,
      } : null),
    },
    eligible,
    requiresReview,
    totalInterested: interestByVol.size,
  };
}

/**
 * Administrator proposes a match between candidate request and interested volunteer.
 */
async function proposeMatch(requestId, volunteerId, adminNote, { adminId, ip, isOverride, overrideJustification, reportingTime, meetingPoint, reportingInstructions } = {}) {
  const request = await ScribeRequest.findById(requestId).populate('examinationId');
  if (!request) throw HttpError.notFound('Scribe request not found.');
  const publicId = await ensureRequestPublicId(request);

  // Validate mandatory reporting details
  if (!reportingTime || typeof reportingTime !== 'string' || !reportingTime.trim()) {
    throw HttpError.badRequest('Reporting time is required before finalizing or proposing an allocation.');
  }
  if (!meetingPoint || typeof meetingPoint !== 'string' || !meetingPoint.trim()) {
    throw HttpError.badRequest('Meeting point is required before finalizing or proposing an allocation.');
  }

  const volunteer = await User.findById(volunteerId);
  if (!volunteer || volunteer.role !== 'VOLUNTEER' || volunteer.status !== 'ACTIVE') {
    throw HttpError.badRequest('Selected volunteer is not active.');
  }

  const volProfile = await VolunteerProfile.findOne({ userId: volunteerId });
  if (!volProfile) throw HttpError.notFound('Volunteer profile not found.');

  // Backend exclusion: Verify volunteer did not withdraw from this specific request
  const previouslyWithdrawn = await ConfirmedAssignment.findOne({
    requestId,
    volunteerId,
    status: 'CANCELLED',
  });
  if (previouslyWithdrawn) {
    throw HttpError.badRequest('This volunteer previously withdrew from this request and cannot be allocated as a replacement.');
  }

  // Verify volunteer expressed interest in this request (or legacy same examination)
  const interestOr = [{ requestId: request._id }];
  if (request.examinationId?._id) {
    interestOr.push({ requestId: null, examinationId: request.examinationId._id });
  }
  const interest = await VolunteerInterest.findOne({
    volunteerId,
    status: 'ACTIVE',
    $or: interestOr,
  });
  if (!interest) {
    throw HttpError.badRequest('Volunteer has not expressed interest in this opportunity.');
  }

  // Ensure request can transition to MATCH_PROPOSED
  const allowedFrom = ['SUBMITTED', 'PENDING_REVIEW', 'AWAITING_VOLUNTEER', 'REPLACEMENT_REQUIRED', 'MATCH_PROPOSED'];
  if (!allowedFrom.includes(request.status)) {
    throw HttpError.badRequest(`Cannot propose match for a request with status ${request.status}.`);
  }

  // Requirement: Examination venue must be confirmed before sending a volunteer invitation
  if (!request.venue || !request.venue.confirmed) {
    throw HttpError.badRequest('Cannot propose match: Examination venue must be confirmed before inviting a volunteer.');
  }

  // Check if active match proposal already exists
  const existingActive = await MatchProposal.findOne({
    requestId,
    status: { $in: ['PROPOSED', 'INVITED', 'ACCEPTED'] },
  });
  if (existingActive) {
    if (existingActive.volunteerId.toString() === volunteerId.toString()) {
      throw HttpError.conflict('This volunteer has already been invited for this request.');
    }
    // Expire/withdraw prior pending proposal
    existingActive.status = 'WITHDRAWN';
    await existingActive.save();
  }

  // Calculate score & compatibility
  const exam = request.examinationId || null;
  let session = null;
  if (exam && exam.sessions && request.sessionId) {
    session = exam.sessions.id(request.sessionId) || exam.sessions.find((s) => s._id.toString() === request.sessionId.toString());
  }

  const [availability, assignments] = await Promise.all([
    VolunteerAvailability.find({ volunteerId }),
    ConfirmedAssignment.find({ volunteerId }),
  ]);

  const isVerified = volunteer.verificationStatus === 'VERIFIED';
  const scored = scoreVolunteer(
    request,
    exam,
    session,
    volunteer,
    volProfile,
    availability,
    assignments,
    isVerified
  );

  // Check conflict: double-booking must never be bypassed
  const conflict = await checkVolunteerConflict(volunteerId, exam, session, null, request);
  if (conflict.hasConflict) {
    throw HttpError.conflict('Cannot propose match: Overlapping confirmed examination assignments cannot be overridden. You already have a confirmed examination assignment during this time. You cannot accept another overlapping commitment.');
  }

  // Validate eligibility & override requirements
  if (!isOverride) {
    if (scored.hasBlockingFailure) {
      if (scored.blockingReason && scored.blockingReason.toLowerCase().includes('overlap')) {
        throw HttpError.conflict('Cannot propose match: Overlapping confirmed examination assignments cannot be overridden. You already have a confirmed examination assignment during this time. You cannot accept another overlapping commitment.');
      }
      throw HttpError.badRequest(`Cannot propose match: ${scored.blockingReason || 'Volunteer does not meet match criteria.'}`);
    }
    if (!isVerified) {
      throw HttpError.badRequest('Selected volunteer is pending verification. Administrative justification is required.');
    }
  } else {
    // Override validations
    if (scored.hasBlockingFailure && scored.blockingReason && scored.blockingReason.toLowerCase().includes('overlap')) {
      throw HttpError.conflict('Cannot propose match: Overlapping confirmed examination assignments cannot be overridden. You already have a confirmed examination assignment during this time. You cannot accept another overlapping commitment.');
    }
    if (!overrideJustification || !overrideJustification.trim()) {
      throw HttpError.badRequest('An override justification is required when proposing a volunteer requiring review.');
    }
  }

  const matchRef = await generateMatchReference();

  const proposal = await MatchProposal.create({
    requestId,
    volunteerId,
    candidateId: request.candidateId,
    examinationId: exam ? exam._id : null,
    interestId: interest._id,
    matchReference: matchRef,
    score: scored.score,
    scoreBreakdown: scored.scoreBreakdown,
    compatibility: scored.compatibility,
    hasBlockingFailure: scored.hasBlockingFailure,
    blockingReason: scored.blockingReason,
    needsReview: scored.needsReview,
    isOverride: Boolean(isOverride),
    overrideJustification: overrideJustification?.trim() || null,
    adminNote: adminNote || null,
    reportingTime: reportingTime.trim(),
    meetingPoint: meetingPoint.trim(),
    reportingInstructions: reportingInstructions ? reportingInstructions.trim() : null,
    status: 'PROPOSED',
    reviewedById: adminId,
    invitedAt: new Date(),
  });

  const prevStatus = request.status;
  request.status = 'MATCH_PROPOSED';
  request.openForVolunteerInterest = false;
  await request.save();

  await RequestStatusHistory.create({
    requestId,
    fromStatus: prevStatus,
    toStatus: 'MATCH_PROPOSED',
    actorType: 'ADMIN',
    actorAdminId: adminId,
    reason: `Match proposed with volunteer ${volProfile.fullName || 'Volunteer'} (${matchRef})${isOverride ? ' [OVERRIDE]' : ''}. Reporting Time: ${reportingTime.trim()}, Meeting Point: ${meetingPoint.trim()}. ${adminNote || ''}`.trim(),
  });

  // Notify Volunteer (STRICTLY REDACTED: NEVER expose exam name or candidate PII)
  await notify({
    userId: volunteerId,
    type: 'INVITATION_RECEIVED',
    title: 'New Scribe Invitation!',
    body: `You have been selected and invited for Opportunity ${publicId} (${request.city || 'Location specified'}). Please review the slot and reporting details to accept or decline.`,
    linkPath: '/volunteer/commitments.html',
    requestId: request._id,
  });

  // Notify Candidate
  await notify({
    userId: request.candidateId,
    type: 'MATCH_PROPOSED',
    title: 'Scribe Match Proposed',
    body: `A volunteer scribe has been invited for your request (${request.reference}). We will notify you once they accept.`,
    linkPath: `/candidate/request-details.html?id=${requestId}`,
    requestId: request._id,
  });

  await writeAudit({
    adminId,
    action: 'match.propose',
    entityType: 'MatchProposal',
    entityId: proposal._id,
    details: { requestId, volunteerId, examId: exam?._id || null, score: scored.score },
    ip,
  });

  return proposal;
}

/**
 * Volunteer accepts match invitation.
 */
async function acceptInvitation(proposalId, volunteerId, termsData = {}) {
  const proposal = await MatchProposal.findOne({
    _id: proposalId,
    volunteerId,
  }).populate('requestId');

  if (!proposal) throw HttpError.notFound('Invitation not found.');
  if (proposal.status !== 'PROPOSED' && proposal.status !== 'INVITED') {
    throw HttpError.badRequest(`Invitation cannot be accepted in status: ${proposal.status}.`);
  }

  const request = proposal.requestId;
  if (!request) throw HttpError.notFound('Linked scribe request not found.');

  // Validate Volunteer Commitment Agreement acceptance
  if (!termsData || !termsData.termsAccepted) {
    throw HttpError.badRequest('You must review and accept the Volunteer Commitment Agreement before accepting this assignment.');
  }

  // Populate examinationId on request if needed
  if (request.examinationId && !request.populated('examinationId')) {
    await request.populate('examinationId');
  }
  const exam = request.examinationId || null;
  let session = null;
  if (exam && exam.sessions && request.sessionId) {
    session = exam.sessions.id(request.sessionId) || exam.sessions.find((s) => s._id.toString() === request.sessionId.toString());
  }

  const { startsAt: rangeStartsAt, endsAt: rangeEndsAt } = getExamTimeRange(exam, session, request);
  if (rangeStartsAt && rangeEndsAt) {
    const scheduleConflict = await findVolunteerScheduleConflict(volunteerId, {
      startsAt: rangeStartsAt,
      endsAt: rangeEndsAt,
      excludeProposalId: proposal._id,
    });
    if (scheduleConflict.hasConflict) {
      throw HttpError.conflict('Cannot accept invitation: You have a scheduling conflict with an existing confirmed assignment or accepted invitation.');
    }
  }

  // Double booking prevention check with travel buffer
  const conflict = await checkVolunteerConflict(volunteerId, exam, session, null, request);
  if (conflict.hasConflict) {
    throw HttpError.conflict(conflict.message);
  }

  proposal.status = 'ACCEPTED';
  proposal.termsAccepted = true;
  proposal.termsVersion = termsData.termsVersion || '1.0';
  proposal.termsAcceptedAt = new Date();
  proposal.respondedAt = new Date();
  await proposal.save();

  // Calculate examination timing & 5-day lock deadline
  const sched = resolveRedactedScheduleAndLocation(request, exam, session);
  const startsAt = sched.slotStart || null;
  const endsAt = sched.slotEnd || null;

  let lockDeadline = null;
  if (startsAt) {
    lockDeadline = new Date(new Date(startsAt).getTime() - 5 * 24 * 60 * 60 * 1000);
  }
  const isLocked = lockDeadline ? (new Date() >= lockDeadline) : false;

  // Create ConfirmedAssignment in MongoDB with duplicate active protection
  let assignment;
  const allocationId = await generateAllocationId();
  try {
    assignment = await ConfirmedAssignment.create({
      requestId: request._id,
      matchProposalId: proposal._id,
      candidateId: request.candidateId,
      volunteerId,
      allocationId,
      reportingTime: proposal.reportingTime || null,
      meetingPoint: proposal.meetingPoint || null,
      reportingInstructions: proposal.reportingInstructions || null,
      startsAt,
      endsAt,
      lockDeadline,
      isLocked,
      termsAccepted: proposal.termsAccepted || true,
      termsVersion: proposal.termsVersion || '1.0',
      termsAcceptedAt: proposal.termsAcceptedAt || new Date(),
      status: 'CONFIRMED',
      confirmedAt: new Date(),
    });
  } catch (err) {
    if (err.code === 11000 || err.message?.includes('E11000')) {
      throw HttpError.conflict('An active confirmed scribe assignment already exists for this request.');
    }
    throw err;
  }

  const prevStatus = request.status;
  const isReplacement = prevStatus === 'REPLACEMENT_REQUIRED';
  request.status = 'CONFIRMED';
  request.openForVolunteerInterest = false;
  await request.save();

  if (proposal.interestId) {
    await VolunteerInterest.updateOne(
      { _id: proposal.interestId, status: 'ACTIVE' },
      { $set: { status: 'APPROVED', reviewedAt: new Date() } }
    );
  }

  const publicId = await ensureRequestPublicId(request);

  await RequestStatusHistory.create({
    requestId: request._id,
    fromStatus: prevStatus,
    toStatus: 'CONFIRMED',
    actorType: 'VOLUNTEER',
    actorUserId: volunteerId,
    reason: `Volunteer accepted the scribe invitation. Assignment confirmed with Allocation ID: ${allocationId}.`,
  });

  const examName = request.examinationName || (exam ? (exam.name || exam.title) : 'Examination');

  // Notify Volunteer (STRICTLY REDACTED: NO exam name, NO candidate PII)
  await notify({
    userId: volunteerId,
    type: 'ASSIGNMENT_CONFIRMED',
    title: 'Assignment Confirmed! ✅',
    body: `Your scribe commitment for Opportunity ${publicId} has been confirmed. Please report to the designated meeting point at the specified reporting time. Use your Allocation ID (${allocationId}) to identify your assigned candidate or seek assistance from an authorized examination coordinator, where available.`,
    linkPath: '/volunteer/commitments.html',
    requestId: request._id,
  });

  // Notify Candidate (Privacy-safe: no volunteer personal details)
  await notify({
    userId: request.candidateId,
    type: isReplacement ? 'REPLACEMENT_ALLOCATED' : 'SCRIBE_ALLOCATED',
    title: isReplacement ? 'Replacement Scribe Confirmed! ✅' : 'Scribe Assistance Confirmed! ✅',
    body: isReplacement
      ? `A replacement scribe allocation has been confirmed for your examination: ${examName}. Allocation ID: ${allocationId}. Please report to the designated meeting point at the specified reporting time. Use your Allocation ID to identify your assigned scribe.`
      : `Your scribe allocation has been confirmed. Please report to the designated meeting point at the specified reporting time. Use your Allocation ID (${allocationId}) to identify your assigned scribe or seek assistance from an authorized examination coordinator, where available.`,
    linkPath: `/candidate/request-details.html?id=${request._id}`,
    requestId: request._id,
  });

  return { proposal, request, assignment };
}

/**
 * Volunteer declines match invitation.
 */
async function declineInvitation(proposalId, volunteerId, reason) {
  const proposal = await MatchProposal.findOne({
    _id: proposalId,
    volunteerId,
  }).populate('requestId');

  if (!proposal) throw HttpError.notFound('Invitation not found.');
  if (proposal.status !== 'PROPOSED' && proposal.status !== 'INVITED') {
    throw HttpError.badRequest(`Invitation cannot be declined in status: ${proposal.status}.`);
  }

  const request = proposal.requestId;
  proposal.status = 'DECLINED';
  proposal.declineReason = reason || null;
  proposal.respondedAt = new Date();
  await proposal.save();

  if (request) {
    const prevStatus = request.status;
    request.status = 'AWAITING_VOLUNTEER';
    request.openForVolunteerInterest = true;
    await request.save();

    await RequestStatusHistory.create({
      requestId: request._id,
      fromStatus: prevStatus,
      toStatus: 'AWAITING_VOLUNTEER',
      actorType: 'VOLUNTEER',
      actorUserId: volunteerId,
      reason: `Volunteer declined invitation. Reason: ${reason || 'Not specified'}.`,
    });
  }

  return { proposal, request };
}

/**
 * Candidate confirms the proposed volunteer (Deprecated - auto-confirmed on volunteer acceptance).
 */
async function confirmMatch(requestId, candidateId) {
  const request = await ScribeRequest.findOne({ _id: requestId, candidateId }).populate('examinationId');
  if (!request) throw HttpError.notFound('Scribe request not found.');

  if (request.status === 'CONFIRMED') {
    throw HttpError.badRequest('Candidate confirmation of scribe allocation is no longer required. The assignment is already confirmed.');
  }

  // Handle any existing/legacy request in VOLUNTEER_ACCEPTED or AWAITING_CANDIDATE_CONFIRMATION safely
  if (request.status !== 'VOLUNTEER_ACCEPTED' && request.status !== 'AWAITING_CANDIDATE_CONFIRMATION') {
    throw HttpError.badRequest('Candidate confirmation of scribe allocation is no longer required or supported.');
  }

  const proposal = await MatchProposal.findOne({
    requestId,
    status: 'ACCEPTED',
  });
  if (!proposal) throw HttpError.notFound('No accepted volunteer match proposal found for this request.');

  const volunteerId = proposal.volunteerId;
  const exam = request.examinationId;

  let startsAt = exam?.startsOn || null;
  let endsAt = exam?.endsOn || null;

  let session = null;
  if (exam && exam.sessions && request.sessionId) {
    session = exam.sessions.id(request.sessionId) || exam.sessions.find((s) => s._id.toString() === request.sessionId.toString());
    if (session) {
      startsAt = session.startsAt || session.date || startsAt;
      endsAt = session.endsAt || session.date || endsAt;
    }
  }

  // Prevent volunteer schedule conflict at final assignment confirmation
  if (startsAt && endsAt) {
    const scheduleConflict = await findVolunteerScheduleConflict(volunteerId, {
      startsAt,
      endsAt,
      excludeProposalId: proposal._id,
    });
    if (scheduleConflict.hasConflict && scheduleConflict.conflictType === 'CONFIRMED_ASSIGNMENT') {
      throw HttpError.conflict('Cannot confirm assignment: The volunteer has a scheduling conflict with another confirmed assignment.');
    }
  }

  // Final double-booking conflict check
  const conflict = await checkVolunteerConflict(volunteerId, exam, session);
  if (conflict.hasConflict) {
    throw HttpError.conflict(conflict.message);
  }

  proposal.status = 'CANDIDATE_CONFIRMED';
  await proposal.save();

  // Calculate 5-day lock deadline relative to examination start
  let lockDeadline = null;
  if (startsAt) {
    lockDeadline = new Date(new Date(startsAt).getTime() - 5 * 24 * 60 * 60 * 1000);
  }
  const isLocked = lockDeadline ? (new Date() >= lockDeadline) : false;

  // Create ConfirmedAssignment in MongoDB with duplicate active protection
  let assignment;
  const allocationId = await generateAllocationId();
  try {
    assignment = await ConfirmedAssignment.create({
      requestId,
      matchProposalId: proposal._id,
      candidateId,
      volunteerId,
      allocationId,
      reportingTime: proposal.reportingTime || null,
      meetingPoint: proposal.meetingPoint || null,
      reportingInstructions: proposal.reportingInstructions || null,
      startsAt,
      endsAt,
      lockDeadline,
      isLocked,
      termsAccepted: proposal.termsAccepted || true,
      termsVersion: proposal.termsVersion || '1.0',
      termsAcceptedAt: proposal.termsAcceptedAt || new Date(),
      status: 'CONFIRMED',
      confirmedAt: new Date(),
    });
  } catch (err) {
    if (err.code === 11000 || err.message?.includes('E11000')) {
      throw HttpError.conflict('An active confirmed scribe assignment already exists for this request.');
    }
    throw err;
  }

  const prevStatus = request.status;
  request.status = 'CONFIRMED';
  await request.save();

  await RequestStatusHistory.create({
    requestId,
    fromStatus: prevStatus,
    toStatus: 'CONFIRMED',
    actorType: 'CANDIDATE',
    actorUserId: candidateId,
    reason: 'Candidate confirmed the scribe arrangement. Assignment is now confirmed.',
  });

  const examName = request.examinationName || (exam ? (exam.name || exam.title) : 'Examination');
  const publicId = await ensureRequestPublicId(request);

  // Notify Volunteer (REDACTED: NO exam name)
  await notify({
    userId: volunteerId,
    type: 'ASSIGNMENT_CONFIRMED',
    title: 'Assignment Confirmed! ✅',
    body: `Your scribe assignment for Opportunity ${publicId} (Allocation ID: ${allocationId}) is officially confirmed! Thank you for supporting the candidate.`,
    linkPath: '/volunteer/commitments.html',
    requestId: request._id,
  });

  // Notify Candidate (Privacy-safe: no volunteer personal details)
  await notify({
    userId: candidateId,
    type: 'SCRIBE_ALLOCATED',
    title: 'Scribe Assistance Confirmed! ✅',
    body: `Your scribe arrangement for ${examName} is confirmed. View details in your dashboard.`,
    linkPath: `/candidate/request-details.html?id=${requestId}`,
  });

  return { request, assignment, proposal };
}

/**
 * Candidate declines match (Disabled - candidates cannot reject allocated scribes).
 */
async function declineMatch(requestId, candidateId, reason) {
  throw HttpError.badRequest('Candidate rejection of scribe allocation is no longer required or supported.');
}

/**
 * Candidate declines proposed match.
 */
async function declineMatch(requestId, candidateId, reason) {
  const request = await ScribeRequest.findOne({ _id: requestId, candidateId });
  if (!request) throw HttpError.notFound('Scribe request not found.');

  const proposal = await MatchProposal.findOne({
    requestId,
    status: 'ACCEPTED',
  });

  if (proposal) {
    proposal.status = 'CANDIDATE_REJECTED';
    proposal.candidateDeclineReason = reason || null;
    await proposal.save();
  }

  const prevStatus = request.status;
  request.status = 'AWAITING_VOLUNTEER';
  await request.save();

  await RequestStatusHistory.create({
    requestId,
    fromStatus: prevStatus,
    toStatus: 'AWAITING_VOLUNTEER',
    actorType: 'CANDIDATE',
    actorUserId: candidateId,
    reason: `Candidate declined proposed volunteer. Reason: ${reason || 'Not specified'}. Replacement needed.`,
  });

  return { request, proposal };
}

/**
 * List all volunteer interests for Admin dashboard (includes full request & examination details for admin review).
 */
async function listAllVolunteerInterests({ page = 1, pageSize = 20, examinationId, requestId, status, search } = {}) {
  const query = {};
  if (examinationId) query.examinationId = examinationId;
  if (requestId) query.requestId = requestId;
  if (status) query.status = status;

  if (search && typeof search === 'string' && search.trim()) {
    const reg = new RegExp(escapeRegex(search.trim()), 'i');
    const [matchingExams, matchingUsers, matchingReqs] = await Promise.all([
      Examination.find({ $or: [{ name: reg }, { title: reg }, { authority: reg }] }).select('_id'),
      User.find({ $or: [{ mobileE164: reg }, { email: reg }] }).select('_id'),
      ScribeRequest.find({
        $or: [{ reference: reg }, { publicId: reg }, { examinationName: reg }, { city: reg }],
      }).select('_id'),
    ]);
    query.$or = [
      { examinationId: { $in: matchingExams.map((e) => e._id) } },
      { volunteerId: { $in: matchingUsers.map((u) => u._id) } },
      { requestId: { $in: matchingReqs.map((r) => r._id) } },
    ];
  }

  const [items, total] = await Promise.all([
    VolunteerInterest.find(query)
      .populate({
        path: 'requestId',
        populate: { path: 'examinationId', select: 'name title authority slug startsOn endsOn locations' },
      })
      .populate('examinationId', 'name title authority slug startsOn locations')
      .populate('volunteerId', 'mobileE164 email status verificationStatus profileComplete')
      .sort({ createdAt: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize),
    VolunteerInterest.countDocuments(query),
  ]);

  const mapped = await Promise.all(
    items.map(async (item) => {
      let profile = null;
      if (item.volunteerId) {
        profile = await VolunteerProfile.findOne({ userId: item.volunteerId._id });
      }
      const req = item.requestId;
      const exam = req?.examinationId || item.examinationId || null;
      const examTitle = req?.examinationName || exam?.name || exam?.title || null;

      return {
        id: item._id.toString(),
        status: item.status,
        notes: item.notes,
        adminDecisionReason: item.adminDecisionReason || null,
        createdAt: item.createdAt,
        request: req ? {
          id: req._id.toString(),
          publicId: req.publicId || null,
          reference: req.reference,
          status: req.status,
          city: req.city,
          language: req.language,
          examDate: req.examDate || req.slotStart || exam?.startsOn || null,
          slotStart: req.slotStart || null,
          slotEnd: req.slotEnd || null,
          examinationName: examTitle,
        } : null,
        examination: (exam || examTitle) ? {
          id: exam ? exam._id.toString() : null,
          name: examTitle,
          authority: exam?.authority || '',
          startsOn: req?.examDate || req?.slotStart || exam?.startsOn || null,
          locations: exam?.locations || [],
        } : null,
        volunteer: item.volunteerId ? {
          id: item.volunteerId._id.toString(),
          name: profile?.fullName || (profile?.firstName ? `${profile.firstName} ${profile.lastName || ''}`.trim() : 'Volunteer'),
          mobile: item.volunteerId.mobileE164,
          email: item.volunteerId.email,
          city: profile?.city || '—',
          languages: profile?.languages || profile?.preferredLanguages || [],
          verificationStatus: item.volunteerId.verificationStatus || 'UNVERIFIED',
        } : null,
      };
    })
  );

  return { items: mapped, total };
}

/**
 * List all matches and assignments for Admin.
 */
async function listAllMatches({ page = 1, pageSize = 20, status } = {}) {
  const query = {};
  if (status) query.status = status;

  const [items, total] = await Promise.all([
    MatchProposal.find(query)
      .populate({
        path: 'requestId',
        populate: { path: 'examinationId', select: 'name title authority startsOn' },
      })
      .populate('volunteerId', 'mobileE164 email verificationStatus')
      .populate('candidateId', 'mobileE164 email')
      .populate('reviewedById', 'name')
      .sort({ createdAt: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize),
    MatchProposal.countDocuments(query),
  ]);

  const mapped = await Promise.all(
    items.map(async (m) => {
      let candProfile = null;
      let volProfile = null;

      if (m.candidateId) {
        candProfile = await CandidateProfile.findOne({ userId: m.candidateId._id });
      }
      if (m.volunteerId) {
        volProfile = await VolunteerProfile.findOne({ userId: m.volunteerId._id });
      }

      let activeAssignment = null;
      if (['ACCEPTED', 'CONFIRMED', 'CANDIDATE_CONFIRMED'].includes(m.status) && m.requestId?._id) {
        activeAssignment = await ConfirmedAssignment.findOne({
          requestId: m.requestId._id,
          status: 'CONFIRMED',
        }).select('allocationId reportingTime meetingPoint reportingInstructions');
      }

      const req = m.requestId;
      const exam = req?.examinationId || null;
      const examTitle = req?.examinationName || exam?.name || exam?.title || null;

      return {
        id: m._id.toString(),
        requestId: req ? req._id.toString() : null,
        publicId: req?.publicId || null,
        reference: m.matchReference,
        allocationId: activeAssignment?.allocationId || null,
        reportingTime: activeAssignment?.reportingTime || m.reportingTime || null,
        meetingPoint: activeAssignment?.meetingPoint || m.meetingPoint || null,
        reportingInstructions: activeAssignment?.reportingInstructions || m.reportingInstructions || null,
        status: m.status,
        score: m.score,
        scoreBreakdown: m.scoreBreakdown,
        adminNote: m.adminNote,
        declineReason: m.declineReason || m.candidateDeclineReason,
        createdAt: m.createdAt,
        reviewedBy: m.reviewedById?.name || 'Administrator',
        examination: (exam || examTitle) ? {
          id: exam ? exam._id.toString() : null,
          name: examTitle,
          authority: exam?.authority || '',
          startsOn: req?.examDate || req?.slotStart || exam?.startsOn || null,
        } : null,
        candidate: m.candidateId ? {
          id: m.candidateId._id.toString(),
          name: candProfile?.fullName || 'Candidate',
          mobile: m.candidateId.mobileE164,
        } : null,
        volunteer: m.volunteerId ? {
          id: m.volunteerId._id.toString(),
          name: volProfile?.fullName || 'Volunteer',
          mobile: m.volunteerId.mobileE164,
          city: volProfile?.city,
          verificationStatus: m.volunteerId.verificationStatus || 'UNVERIFIED',
        } : null,
      };
    })
  );

  return { items: mapped, total };
}

/**
 * Super-Admin explicitly approves a volunteer's interest / match and creates the confirmed assignment.
 * Enforces privacy-preserving compatibility scoring, venue confirmation, concurrency protection,
 * audit logging, and redacted volunteer notification.
 */
async function approveMatch(
  requestId,
  volunteerId,
  {
    interestId,
    reportingTime,
    meetingPoint,
    reportingInstructions,
    adminNote,
    isOverride,
    overrideJustification,
  } = {},
  { adminId, ip } = {}
) {
  const request = await ScribeRequest.findById(requestId).populate('examinationId');
  if (!request) throw HttpError.notFound('Scribe request not found.');
  const publicId = await ensureRequestPublicId(request);

  const allowedFrom = [
    'SUBMITTED',
    'PENDING_REVIEW',
    'AWAITING_VOLUNTEER',
    'REPLACEMENT_REQUIRED',
    'MATCH_PROPOSED',
    'VOLUNTEER_ACCEPTED',
  ];
  if (!allowedFrom.includes(request.status)) {
    throw HttpError.conflict(`Cannot approve match for a request in status ${request.status}.`);
  }

  const volunteer = await User.findById(volunteerId);
  if (!volunteer || volunteer.role !== 'VOLUNTEER' || volunteer.status !== 'ACTIVE') {
    throw HttpError.badRequest('Selected volunteer is not active.');
  }

  const volProfile = await VolunteerProfile.findOne({ userId: volunteerId });
  if (!volProfile) throw HttpError.notFound('Volunteer profile not found.');

  if (!reportingTime || typeof reportingTime !== 'string' || !reportingTime.trim()) {
    throw HttpError.badRequest('Reporting time is required before approving and finalizing allocation.');
  }
  if (!meetingPoint || typeof meetingPoint !== 'string' || !meetingPoint.trim()) {
    throw HttpError.badRequest('Meeting point is required before approving and finalizing allocation.');
  }
  if (!request.venue || !request.venue.confirmed) {
    throw HttpError.badRequest('Cannot approve match: Examination venue must be confirmed before finalizing an allocation.');
  }

  // Prevent allocating a volunteer who previously withdrew from this request
  const previouslyWithdrawn = await ConfirmedAssignment.findOne({
    requestId,
    volunteerId,
    status: 'CANCELLED',
  });
  if (previouslyWithdrawn) {
    throw HttpError.badRequest('This volunteer previously withdrew from this request and cannot be allocated as a replacement.');
  }

  // Locate volunteer interest record (request-scoped preferred, legacy exam-scoped fallback)
  let interest = null;
  if (interestId) {
    interest = await VolunteerInterest.findOne({ _id: interestId, volunteerId });
  }
  if (!interest) {
    const interestOr = [{ requestId: request._id }];
    if (request.examinationId?._id) {
      interestOr.push({ requestId: null, examinationId: request.examinationId._id });
    }
    interest = await VolunteerInterest.findOne({
      volunteerId,
      status: 'ACTIVE',
      $or: interestOr,
    });
  }
  if (!interest || interest.status !== 'ACTIVE') {
    throw HttpError.conflict('No active volunteer interest found for this request (it may have been withdrawn, approved, or rejected).');
  }

  const exam = request.examinationId || null;
  let session = null;
  if (exam && exam.sessions && request.sessionId) {
    session = exam.sessions.id(request.sessionId) || exam.sessions.find((s) => s._id.toString() === request.sessionId.toString());
  }

  const [availability, assignments] = await Promise.all([
    VolunteerAvailability.find({ volunteerId }),
    ConfirmedAssignment.find({ volunteerId }),
  ]);

  const isVerified = volunteer.verificationStatus === 'VERIFIED';
  const scored = scoreVolunteer(request, exam, session, volunteer, volProfile, availability, assignments, isVerified);

  const conflict = await checkVolunteerConflict(volunteerId, exam, session, null, request);
  if (conflict.hasConflict || scored.hasBlockingFailure) {
    throw HttpError.conflict('Cannot approve match: Volunteer has an overlapping confirmed examination assignment during this time slot.');
  }

  const { startsAt: rangeStartsAt, endsAt: rangeEndsAt } = getExamTimeRange(exam, session, request);
  if (rangeStartsAt && rangeEndsAt) {
    const schedConflict = await findVolunteerScheduleConflict(volunteerId, {
      startsAt: rangeStartsAt,
      endsAt: rangeEndsAt,
    });
    if (schedConflict.hasConflict) {
      throw HttpError.conflict('Cannot approve match: Volunteer has a scheduling conflict with an existing assignment.');
    }
  }

  if (scored.needsReview && !isOverride) {
    if (!isVerified) {
      throw HttpError.badRequest('Volunteer verification is pending. Provide an administrative override justification to approve.');
    }
  }
  if (isOverride && (!overrideJustification || !overrideJustification.trim())) {
    throw HttpError.badRequest('Override justification is required when overriding review warnings.');
  }

  // Atomically claim the active VolunteerInterest so concurrent approvals cannot approve twice
  const claimedInterest = await VolunteerInterest.findOneAndUpdate(
    { _id: interest._id, status: 'ACTIVE' },
    {
      $set: {
        status: 'APPROVED',
        reviewedById: adminId || null,
        reviewedAt: new Date(),
      },
    },
    { new: true }
  );
  if (!claimedInterest) {
    throw HttpError.conflict('This volunteer interest has already been processed.');
  }

  // Withdraw any other pending proposals on this request
  await MatchProposal.updateMany(
    { requestId: request._id, status: { $in: ['PROPOSED', 'INVITED'] } },
    { $set: { status: 'WITHDRAWN' } }
  );

  const matchRef = await generateMatchReference();
  const proposal = await MatchProposal.create({
    requestId: request._id,
    volunteerId,
    candidateId: request.candidateId,
    examinationId: exam ? exam._id : null,
    interestId: interest._id,
    matchReference: matchRef,
    score: scored.score,
    scoreBreakdown: scored.scoreBreakdown,
    compatibility: scored.compatibility,
    hasBlockingFailure: false,
    needsReview: scored.needsReview,
    isOverride: Boolean(isOverride),
    overrideJustification: overrideJustification?.trim() || null,
    adminNote: adminNote || null,
    reportingTime: reportingTime.trim(),
    meetingPoint: meetingPoint.trim(),
    reportingInstructions: reportingInstructions ? reportingInstructions.trim() : null,
    status: 'CANDIDATE_CONFIRMED',
    reviewedById: adminId || null,
    invitedAt: new Date(),
    respondedAt: new Date(),
  });

  const sched = resolveRedactedScheduleAndLocation(request, exam, session);
  const startsAt = sched.slotStart || null;
  const endsAt = sched.slotEnd || null;
  let lockDeadline = null;
  if (startsAt) {
    lockDeadline = new Date(new Date(startsAt).getTime() - 5 * 24 * 60 * 60 * 1000);
  }
  const isLocked = lockDeadline ? new Date() >= lockDeadline : false;

  const allocationId = await generateAllocationId();
  let assignment;
  try {
    assignment = await ConfirmedAssignment.create({
      requestId: request._id,
      matchProposalId: proposal._id,
      candidateId: request.candidateId,
      volunteerId,
      allocationId,
      reportingTime: reportingTime.trim(),
      meetingPoint: meetingPoint.trim(),
      reportingInstructions: reportingInstructions ? reportingInstructions.trim() : null,
      startsAt,
      endsAt,
      lockDeadline,
      isLocked,
      termsAccepted: true,
      termsVersion: '1.0',
      termsAcceptedAt: new Date(),
      status: 'CONFIRMED',
      confirmedAt: new Date(),
    });
  } catch (err) {
    // Roll back claimed interest and proposal if concurrent request beat us on unique index
    await VolunteerInterest.updateOne({ _id: interest._id }, { $set: { status: 'ACTIVE' } });
    await MatchProposal.deleteOne({ _id: proposal._id });
    if (err.code === 11000 || err.message?.includes('E11000')) {
      throw HttpError.conflict('An active confirmed scribe assignment already exists for this request.');
    }
    throw err;
  }

  const prevStatus = request.status;
  const isReplacement = prevStatus === 'REPLACEMENT_REQUIRED';
  request.status = 'CONFIRMED';
  request.openForVolunteerInterest = false;
  await request.save();

  await RequestStatusHistory.create({
    requestId: request._id,
    fromStatus: prevStatus,
    toStatus: 'CONFIRMED',
    actorType: 'ADMIN',
    actorAdminId: adminId,
    reason: `Match approved by Administrator (${matchRef}). Allocation ID: ${allocationId}. Reporting Time: ${reportingTime.trim()}, Meeting Point: ${meetingPoint.trim()}`,
  });

  const examName = request.examinationName || (exam ? (exam.name || exam.title) : 'Examination');

  // Notify Volunteer (STRICTLY REDACTED: NO exam name, NO candidate PII)
  await notify({
    userId: volunteerId,
    type: 'ASSIGNMENT_CONFIRMED',
    title: 'Match Approved & Commitment Confirmed! ✅',
    body: `An administrator approved your match for Opportunity ${publicId}. Allocation ID: ${allocationId}. Reporting Time: ${reportingTime.trim()}, Meeting Point: ${meetingPoint.trim()}. Please use your Allocation ID at the venue.`,
    linkPath: '/volunteer/commitments.html',
    requestId: request._id,
  });

  // Notify Candidate (Retains exam name; NO volunteer PII)
  await notify({
    userId: request.candidateId,
    type: isReplacement ? 'REPLACEMENT_ALLOCATED' : 'SCRIBE_ALLOCATED',
    title: isReplacement ? 'Replacement Scribe Confirmed! ✅' : 'Scribe Assistance Confirmed! ✅',
    body: isReplacement
      ? `A replacement scribe allocation has been confirmed for your examination: ${examName}. Allocation ID: ${allocationId}. Reporting Time: ${reportingTime.trim()}, Meeting Point: ${meetingPoint.trim()}.`
      : `Your scribe allocation for ${examName} has been confirmed. Allocation ID: ${allocationId}. Reporting Time: ${reportingTime.trim()}, Meeting Point: ${meetingPoint.trim()}. Use your Allocation ID to identify your assigned scribe at the venue.`,
    linkPath: `/candidate/request-details.html?id=${request._id}`,
    requestId: request._id,
  });

  await writeAudit({
    adminId,
    action: 'match.approve',
    entityType: 'ConfirmedAssignment',
    entityId: assignment._id,
    details: {
      requestId: request._id.toString(),
      volunteerId: volunteerId.toString(),
      interestId: interest._id.toString(),
      allocationId,
      score: scored.score,
    },
    ip,
  });

  return { request, proposal, assignment, interest: claimedInterest };
}

/**
 * Super-Admin explicitly rejects a volunteer's interest or proposed match.
 * Preserves request & volunteer interest history and keeps/returns request to open unmatched state.
 */
async function rejectMatch(requestId, volunteerId, reason, { adminId, ip, interestId } = {}) {
  const request = await ScribeRequest.findById(requestId).populate('examinationId');
  if (!request) throw HttpError.notFound('Scribe request not found.');
  const publicId = await ensureRequestPublicId(request);

  if (['CONFIRMED', 'COMPLETED', 'CANCELLED', 'REJECTED'].includes(request.status)) {
    throw HttpError.conflict(`Cannot reject a volunteer match for a request in terminal/confirmed status ${request.status}.`);
  }

  let interest = null;
  if (interestId) {
    interest = await VolunteerInterest.findOne({ _id: interestId, volunteerId });
  }
  if (!interest) {
    const interestOr = [{ requestId: request._id }];
    if (request.examinationId?._id) {
      interestOr.push({ requestId: null, examinationId: request.examinationId._id });
    }
    interest = await VolunteerInterest.findOne({
      volunteerId,
      status: 'ACTIVE',
      $or: interestOr,
    });
  }

  if (interest && interest.status !== 'ACTIVE') {
    throw HttpError.conflict(`Volunteer interest cannot be rejected in status: ${interest.status}.`);
  }

  const rejectionReason = (typeof reason === 'string' && reason.trim()) || 'Not selected after administrative review';
  if (interest) {
    interest.status = 'REJECTED';
    interest.adminDecisionReason = rejectionReason;
    interest.reviewedById = adminId || null;
    interest.reviewedAt = new Date();
    await interest.save();
  }

  const proposal = await MatchProposal.findOne({
    requestId: request._id,
    volunteerId,
    status: { $in: ['PROPOSED', 'INVITED'] },
  });
  if (proposal) {
    proposal.status = 'DECLINED';
    proposal.declineReason = rejectionReason;
    proposal.reviewedById = adminId || null;
    proposal.respondedAt = new Date();
    await proposal.save();
  }

  if (!interest && !proposal) {
    throw HttpError.notFound('No active volunteer interest or proposed match found to reject.');
  }

  const prevStatus = request.status;
  let nextStatus = request.status;
  if (['MATCH_PROPOSED', 'VOLUNTEER_ACCEPTED', 'AWAITING_CANDIDATE_CONFIRMATION'].includes(request.status)) {
    nextStatus = 'AWAITING_VOLUNTEER';
    request.status = nextStatus;
  }
  request.openForVolunteerInterest = true;
  await request.save();

  await RequestStatusHistory.create({
    requestId: request._id,
    fromStatus: prevStatus,
    toStatus: nextStatus,
    actorType: 'ADMIN',
    actorAdminId: adminId,
    reason: `Volunteer match/interest rejected by Administrator. Reason: ${rejectionReason}. Request remains open for volunteer matching.`,
  });

  // Notify Volunteer (STRICTLY REDACTED: NO exam name, NO candidate PII)
  await notify({
    userId: volunteerId,
    type: 'INTEREST_REJECTED',
    title: 'Opportunity Match Update',
    body: `Your expression of interest for Opportunity ${publicId} was reviewed and not selected for this session. Thank you for volunteering.`,
    linkPath: '/volunteer/interests.html',
    requestId: request._id,
  });

  await writeAudit({
    adminId,
    action: 'match.reject',
    entityType: 'VolunteerInterest',
    entityId: interest?._id || proposal?._id,
    details: {
      requestId: request._id.toString(),
      volunteerId: volunteerId.toString(),
      reason: rejectionReason,
      nextStatus,
    },
    ip,
  });

  return { request, interest, proposal };
}

/**
 * Super-Admin directly finalizes and confirms scribe allocation with mandatory reporting details
 */
async function allocateScribe(requestId, volunteerId, { reportingTime, meetingPoint, reportingInstructions, adminNote, isOverride, overrideJustification } = {}, { adminId, ip } = {}) {
  const request = await ScribeRequest.findById(requestId).populate('examinationId');
  if (!request) throw HttpError.notFound('Scribe request not found.');
  const publicId = await ensureRequestPublicId(request);

  const volunteer = await User.findById(volunteerId);
  if (!volunteer || volunteer.role !== 'VOLUNTEER' || volunteer.status !== 'ACTIVE') {
    throw HttpError.badRequest('Selected volunteer is not active.');
  }

  const volProfile = await VolunteerProfile.findOne({ userId: volunteerId });
  if (!volProfile) throw HttpError.notFound('Volunteer profile not found.');

  // Validate mandatory reporting details
  if (!reportingTime || typeof reportingTime !== 'string' || !reportingTime.trim()) {
    throw HttpError.badRequest('Reporting time is required before finalizing allocation.');
  }
  if (!meetingPoint || typeof meetingPoint !== 'string' || !meetingPoint.trim()) {
    throw HttpError.badRequest('Meeting point is required before finalizing allocation.');
  }

  if (!request.venue || !request.venue.confirmed) {
    throw HttpError.badRequest('Cannot finalize allocation: Examination venue must be confirmed before allocating a volunteer.');
  }

  // Backend exclusion: Verify volunteer did not withdraw from this specific request
  const previouslyWithdrawn = await ConfirmedAssignment.findOne({
    requestId,
    volunteerId,
    status: 'CANCELLED',
  });
  if (previouslyWithdrawn) {
    throw HttpError.badRequest('This volunteer previously withdrew from this request and cannot be allocated as a replacement.');
  }

  const exam = request.examinationId || null;
  let session = null;
  if (exam && exam.sessions && request.sessionId) {
    session = exam.sessions.id(request.sessionId) || exam.sessions.find((s) => s._id.toString() === request.sessionId.toString());
  }

  const conflict = await checkVolunteerConflict(volunteerId, exam, session, null, request);
  if (conflict.hasConflict) {
    throw HttpError.conflict('Cannot allocate volunteer: Volunteer has an overlapping confirmed examination assignment.');
  }

  const matchRef = await generateMatchReference();
  let proposal = await MatchProposal.findOne({ requestId, volunteerId });
  if (!proposal) {
    proposal = await MatchProposal.create({
      requestId,
      volunteerId,
      candidateId: request.candidateId,
      examinationId: exam ? exam._id : null,
      matchReference: matchRef,
      adminNote: adminNote || null,
      reportingTime: reportingTime.trim(),
      meetingPoint: meetingPoint.trim(),
      reportingInstructions: reportingInstructions ? reportingInstructions.trim() : null,
      status: 'ACCEPTED',
      reviewedById: adminId,
      invitedAt: new Date(),
      respondedAt: new Date(),
      isOverride: Boolean(isOverride),
      overrideJustification: overrideJustification?.trim() || null,
    });
  } else {
    proposal.status = 'ACCEPTED';
    proposal.reportingTime = reportingTime.trim();
    proposal.meetingPoint = meetingPoint.trim();
    proposal.reportingInstructions = reportingInstructions ? reportingInstructions.trim() : null;
    await proposal.save();
  }

  const sched = resolveRedactedScheduleAndLocation(request, exam, session);
  const startsAt = sched.slotStart || null;
  const endsAt = sched.slotEnd || null;
  let lockDeadline = null;
  if (startsAt) {
    lockDeadline = new Date(new Date(startsAt).getTime() - 5 * 24 * 60 * 60 * 1000);
  }
  const isLocked = lockDeadline ? (new Date() >= lockDeadline) : false;

  const allocationId = await generateAllocationId();
  let assignment;
  try {
    assignment = await ConfirmedAssignment.create({
      requestId: request._id,
      matchProposalId: proposal._id,
      candidateId: request.candidateId,
      volunteerId,
      allocationId,
      reportingTime: reportingTime.trim(),
      meetingPoint: meetingPoint.trim(),
      reportingInstructions: reportingInstructions ? reportingInstructions.trim() : null,
      startsAt,
      endsAt,
      lockDeadline,
      isLocked,
      termsAccepted: true,
      termsVersion: '1.0',
      termsAcceptedAt: new Date(),
      status: 'CONFIRMED',
      confirmedAt: new Date(),
    });
  } catch (err) {
    if (err.code === 11000 || err.message?.includes('E11000')) {
      throw HttpError.conflict('An active confirmed scribe assignment already exists for this request.');
    }
    throw err;
  }

  const prevStatus = request.status;
  const isReplacement = prevStatus === 'REPLACEMENT_REQUIRED';
  request.status = 'CONFIRMED';
  request.openForVolunteerInterest = false;
  await request.save();

  // Approve request-scoped active interest if one exists (keep legacy exam-level interest untouched for unrelated requests)
  await VolunteerInterest.updateMany(
    { volunteerId, requestId: request._id, status: 'ACTIVE' },
    { $set: { status: 'APPROVED', reviewedById: adminId || null, reviewedAt: new Date() } }
  );

  await RequestStatusHistory.create({
    requestId: request._id,
    fromStatus: prevStatus,
    toStatus: 'CONFIRMED',
    actorType: 'ADMIN',
    actorAdminId: adminId,
    reason: `Scribe allocated & confirmed by Administrator. Allocation ID: ${allocationId}. Reporting Time: ${reportingTime.trim()}, Meeting Point: ${meetingPoint.trim()}`,
  });

  const examName = request.examinationName || (exam ? (exam.name || exam.title) : 'Examination');

  // Notify Volunteer (STRICTLY REDACTED: NO exam name, NO candidate PII)
  await notify({
    userId: volunteerId,
    type: 'ASSIGNMENT_CONFIRMED',
    title: 'Assignment Confirmed! ✅',
    body: `Your scribe commitment for Opportunity ${publicId} has been confirmed. Please report to the designated meeting point at the specified reporting time. Use your Allocation ID (${allocationId}) to identify your assigned candidate or seek assistance from an authorized examination coordinator, where available.`,
    linkPath: '/volunteer/commitments.html',
    requestId: request._id,
  });

  // Notify Candidate
  await notify({
    userId: request.candidateId,
    type: isReplacement ? 'REPLACEMENT_ALLOCATED' : 'SCRIBE_ALLOCATED',
    title: isReplacement ? 'Replacement Scribe Confirmed! ✅' : 'Scribe Assistance Confirmed! ✅',
    body: isReplacement
      ? `A replacement scribe allocation has been confirmed for your examination: ${examName}. Allocation ID: ${allocationId}. Please report to the designated meeting point at the specified reporting time. Use your Allocation ID to identify your assigned scribe.`
      : `Your scribe allocation has been confirmed. Please report to the designated meeting point at the specified reporting time. Use your Allocation ID (${allocationId}) to identify your assigned scribe or seek assistance from an authorized examination coordinator, where available.`,
    linkPath: `/candidate/request-details.html?id=${request._id}`,
    requestId: request._id,
  });

  await writeAudit({
    adminId,
    action: 'allocation.confirm',
    entityType: 'ConfirmedAssignment',
    entityId: assignment._id,
    details: { requestId, volunteerId, allocationId, reportingTime: reportingTime.trim(), meetingPoint: meetingPoint.trim() },
    ip,
  });

  return { request, proposal, assignment };
}

module.exports = {
  scoreVolunteer,
  findPotentialMatches,
  proposeMatch,
  approveMatch,
  rejectMatch,
  allocateScribe,
  acceptInvitation,
  declineInvitation,
  confirmMatch,
  declineMatch,
  listAllVolunteerInterests,
  listAllMatches,
};
