'use strict';

const User = require('../models/User');
const ScribeRequest = require('../models/ScribeRequest');
const VolunteerInterest = require('../models/VolunteerInterest');
const VolunteerAvailability = require('../models/VolunteerAvailability');
const ConfirmedAssignment = require('../models/ConfirmedAssignment');
const MatchProposal = require('../models/MatchProposal');
const Examination = require('../models/Examination');
const CandidateProfile = require('../models/CandidateProfile');
const VolunteerProfile = require('../models/VolunteerProfile');
const { candidateCompletion, volunteerCompletion } = require('./profileCompletion');
const { REQUEST_STATUS_LABEL } = require('./requestStateMachine');
const { listOpenOpportunities, listInterests } = require('./interestService');
const {
  ensureRequestPublicId,
  toVolunteerInvitationDTO,
  toVolunteerAssignmentDTO,
} = require('./volunteerRedactionService');

function maskMobile(e164) {
  if (!e164 || typeof e164 !== 'string' || e164.length < 6) return e164 || '';
  return `${e164.slice(0, 3)}${'*'.repeat(Math.max(0, e164.length - 6))}${e164.slice(-3)}`;
}

async function getDashboard(userId, role) {
  const user = await User.findById(userId);
  if (!user) throw new Error('User not found');

  if (role === 'CANDIDATE') {
    const cp = await CandidateProfile.findOne({ userId });
    const completion = candidateCompletion(cp, user);

    const [totalRequests, activeRequests, recentRequests, upcomingExams, assignments] = await Promise.all([
      ScribeRequest.countDocuments({ candidateId: userId }),
      ScribeRequest.countDocuments({
        candidateId: userId,
        status: { $nin: ['COMPLETED', 'CANCELLED', 'REJECTED'] },
      }),
      ScribeRequest.find({ candidateId: userId })
        .populate('examinationId', 'name title slug authority startsOn')
        .sort({ createdAt: -1 })
        .limit(5),
      Examination.find({ status: 'PUBLISHED' })
        .sort({ isFeatured: -1, startsOn: 1 })
        .limit(4),
      ConfirmedAssignment.find({ candidateId: userId, status: 'CONFIRMED' })
        .populate({
          path: 'requestId',
          populate: { path: 'examinationId', select: 'name title authority' },
        })
        .sort({ startsAt: 1 })
        .limit(5),
    ]);

    const proposedMatches = [];

    return {
      user: {
        id: user._id.toString(),
        role: user.role,
        mobileMasked: maskMobile(user.mobileE164),
        profileComplete: user.profileComplete,
        name: cp?.fullName || (cp?.firstName ? `${cp.firstName} ${cp.lastName || ''}`.trim() : 'Candidate'),
      },
      completion,
      stats: {
        totalRequests,
        activeRequests,
        confirmedArrangements: assignments.length,
      },
      recentRequests: recentRequests.map((r) => {
        const examTitle = r.examinationName || r.examinationId?.name || r.examinationId?.title || null;
        return {
          id: r._id.toString(),
          publicId: r.publicId || null,
          reference: r.reference,
          status: r.status,
          statusLabel: REQUEST_STATUS_LABEL[r.status] || r.status,
          createdAt: r.createdAt,
          examinationName: examTitle,
          examination: (r.examinationId || examTitle) ? {
            name: examTitle,
            authority: r.examinationId?.authority || '',
          } : null,
        };
      }),
      upcomingExaminations: upcomingExams.map((e) => ({
        id: e._id.toString(),
        slug: e.slug,
        name: e.name || e.title,
        authority: e.authority,
        startsOn: e.startsOn,
        isFeatured: e.isFeatured,
      })),
      confirmedAssignments: assignments.map((a) => {
        const examTitle =
          a.requestId?.examinationName ||
          a.requestId?.examinationId?.name ||
          a.requestId?.examinationId?.title ||
          null;
        return {
          id: a._id.toString(),
          allocationId: a.allocationId || null,
          startsAt: a.startsAt,
          endsAt: a.endsAt,
          examination: examTitle ? { name: examTitle } : null,
        };
      }),
      proposedMatches,
    };
  } else {
    // STRICTLY REDACTED VOLUNTEER DASHBOARD:
    // Never include examination names, titles, authorities, slugs, or candidate PII.
    const vp = await VolunteerProfile.findOne({ userId });
    const completion = volunteerCompletion(vp, user);

    const [
      activeInterests,
      availabilityCount,
      commitments,
      completedSessions,
      openOpportunitiesResult,
      recentInterestsList,
      pendingInvitations,
      upcomingCommitments,
    ] = await Promise.all([
      VolunteerInterest.countDocuments({ volunteerId: userId, status: 'ACTIVE' }),
      VolunteerAvailability.countDocuments({ volunteerId: userId, status: 'OPEN' }),
      ConfirmedAssignment.countDocuments({ volunteerId: userId, status: 'CONFIRMED' }),
      ConfirmedAssignment.countDocuments({ volunteerId: userId, status: 'COMPLETED' }),
      listOpenOpportunities(userId, { page: 1, pageSize: 10 }),
      listInterests(userId),
      MatchProposal.find({ volunteerId: userId, status: 'PROPOSED' })
        .populate({
          path: 'requestId',
          select: '_id publicId status language city examDate slotStart slotEnd timeZone sessionId examinationId venue',
          populate: { path: 'examinationId', select: 'startsOn endsOn sessions' },
        })
        .sort({ createdAt: -1 }),
      ConfirmedAssignment.find({ volunteerId: userId, status: 'CONFIRMED' })
        .populate({
          path: 'requestId',
          select: '_id publicId status language city examDate slotStart slotEnd timeZone sessionId examinationId venue',
          populate: { path: 'examinationId', select: 'startsOn endsOn sessions' },
        })
        .sort({ startsAt: 1 })
        .limit(5),
    ]);

    await Promise.all([
      ...pendingInvitations.map((p) => (p.requestId ? ensureRequestPublicId(p.requestId) : null)),
      ...upcomingCommitments.map((c) => (c.requestId ? ensureRequestPublicId(c.requestId) : null)),
    ]);

    return {
      user: {
        id: user._id.toString(),
        role: user.role,
        mobileMasked: maskMobile(user.mobileE164),
        profileComplete: user.profileComplete,
        name: vp?.fullName || (vp?.firstName ? `${vp.firstName} ${vp.lastName || ''}`.trim() : 'Volunteer'),
      },
      completion,
      stats: {
        openOpportunitiesCount: openOpportunitiesResult.openCount,
        activeInterests,
        openAvailabilitySlots: availabilityCount,
        confirmedCommitments: commitments,
        completedSessions,
      },
      openOpportunities: openOpportunitiesResult.items,
      recentInterests: recentInterestsList.filter((i) => i.status !== 'WITHDRAWN').slice(0, 5),
      upcomingCommitments: upcomingCommitments.map((c) =>
        toVolunteerAssignmentDTO(c, c.requestId, c.requestId?.examinationId)
      ),
      invitations: pendingInvitations.map((p) =>
        toVolunteerInvitationDTO(p, p.requestId, p.requestId?.examinationId)
      ),
    };
  }
}

module.exports = { getDashboard };
