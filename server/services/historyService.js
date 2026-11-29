'use strict';

const RequestStatusHistory = require('../models/RequestStatusHistory');
const VolunteerInterest = require('../models/VolunteerInterest');
const ConfirmedAssignment = require('../models/ConfirmedAssignment');
const ScribeRequest = require('../models/ScribeRequest');
const { REQUEST_STATUS_LABEL } = require('./requestStateMachine');
const { ensureRequestPublicId } = require('./volunteerRedactionService');

async function getHistory(userId, role, limit = 100) {
  const events = [];

  if (role === 'CANDIDATE') {
    const requests = await ScribeRequest.find({ candidateId: userId }).select('_id');
    const reqIds = requests.map((r) => r._id);

    const rows = await RequestStatusHistory.find({ requestId: { $in: reqIds } })
      .populate({
        path: 'requestId',
        populate: { path: 'examinationId', select: 'name title' },
      })
      .sort({ createdAt: -1 })
      .limit(limit);

    for (const r of rows) {
      const examName =
        r.requestId?.examinationName ||
        r.requestId?.examinationId?.name ||
        r.requestId?.examinationId?.title ||
        'Examination';
      events.push({
        id: `rsh-${r._id}`,
        at: r.createdAt,
        kind: 'REQUEST_STATUS',
        title: `${REQUEST_STATUS_LABEL[r.toStatus] || r.toStatus}: ${examName}`,
        detail: [`Request ${r.requestId?.reference || ''}`, r.reason ? `Reason: ${r.reason}` : null]
          .filter(Boolean)
          .join('. '),
        linkPath: `/candidate/request-details.html?id=${r.requestId?._id}`,
      });
    }
  } else {
    // STRICTLY REDACTED VOLUNTEER HISTORY: Never query or expose examination titles/names or candidate PII
    const [interests, assignments] = await Promise.all([
      VolunteerInterest.find({ volunteerId: userId })
        .populate('requestId', '_id publicId city language examDate')
        .sort({ updatedAt: -1 })
        .limit(50),
      ConfirmedAssignment.find({ volunteerId: userId })
        .populate('requestId', '_id publicId city language examDate')
        .sort({ updatedAt: -1 })
        .limit(50),
    ]);

    for (const i of interests) {
      const req = i.requestId;
      const publicId = req ? await ensureRequestPublicId(req) : null;
      const oppLabel = publicId ? `Opportunity ${publicId}` : 'Scribe Opportunity';
      let actionPhrase = `Withdrew interest in ${oppLabel}`;
      if (i.status === 'ACTIVE') actionPhrase = `Expressed interest in ${oppLabel}`;
      else if (i.status === 'APPROVED') actionPhrase = `Interest approved for ${oppLabel}`;
      else if (i.status === 'REJECTED') actionPhrase = `Interest not selected for ${oppLabel}`;

      events.push({
        id: `int-${i._id}`,
        at: i.status === 'ACTIVE' ? i.createdAt : i.updatedAt,
        kind: 'INTEREST',
        title: actionPhrase,
        detail: req?.city ? `${req.city}${req.language ? ` · ${req.language}` : ''}` : null,
        linkPath: '/volunteer/interests.html',
      });
    }

    for (const a of assignments) {
      const req = a.requestId;
      const publicId = req ? await ensureRequestPublicId(req) : null;
      const label = publicId ? `Opportunity ${publicId}` : (a.allocationId ? `Allocation ${a.allocationId}` : 'Scribe Commitment');
      events.push({
        id: `asg-${a._id}`,
        at: a.confirmedAt || a.createdAt,
        kind: 'COMMITMENT',
        title: `Commitment ${a.status.toLowerCase()}: ${label}`,
        detail: a.cancelReason ? `Reason: ${a.cancelReason}` : (a.allocationId ? `Allocation ID: ${a.allocationId}` : null),
        linkPath: '/volunteer/commitments.html',
      });
    }
  }

  return events.sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, limit);
}

module.exports = { getHistory };
