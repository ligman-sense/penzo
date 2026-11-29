'use strict';

const { Router } = require('express');
const { noStore, requireUser, requireRole } = require('../middleware/auth');
const {
  listOpenOpportunities,
  listInterests,
  expressRequestInterest,
  withdrawRequestInterest,
  setInterest,
  withdrawInterest,
} = require('../services/interestService');
const { listAvailability, addAvailability, removeAvailability } = require('../services/availabilityService');
const { asyncHandler } = require('../utils/asyncHandler');
const { ok, created, pageMeta } = require('../utils/response');
const { ensureRequestPublicId, toVolunteerInvitationDTO } = require('../services/volunteerRedactionService');

const volunteerGuard = [noStore, requireUser, requireRole('VOLUNTEER')];

const interestsRouter = Router();
interestsRouter.use(...volunteerGuard);

// List volunteer's own expressed interests (redacted)
interestsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    ok(res, await listInterests(req.auth.user._id));
  })
);

// List open candidate scribe requests as redacted opportunities (strictly NO exam name or candidate PII)
interestsRouter.get(
  '/opportunities',
  asyncHandler(async (req, res) => {
    const page = parseInt(req.query.page || '1', 10);
    const pageSize = parseInt(req.query.pageSize || '20', 10);
    const { location, city, language, dateFrom, dateTo } = req.query;
    const { items, total, openCount } = await listOpenOpportunities(req.auth.user._id, {
      page,
      pageSize,
      location,
      city,
      language,
      dateFrom,
      dateTo,
    });
    ok(res, { items, openCount }, pageMeta(page, pageSize, total));
  })
);

// Express interest on an open redacted opportunity by non-sequential publicId (SRQ-...)
interestsRouter.put(
  '/requests/:publicRequestId',
  asyncHandler(async (req, res) => {
    created(res, await expressRequestInterest(req.auth.user._id, req.params.publicRequestId, req.body || {}));
  })
);

interestsRouter.post(
  '/requests/:publicRequestId',
  asyncHandler(async (req, res) => {
    created(res, await expressRequestInterest(req.auth.user._id, req.params.publicRequestId, req.body || {}));
  })
);

// Withdraw interest on a specific opportunity
interestsRouter.delete(
  '/requests/:publicRequestId',
  asyncHandler(async (req, res) => {
    ok(res, await withdrawRequestInterest(req.auth.user._id, req.params.publicRequestId));
  })
);

// Pending match invitations (strictly redacted: NO exam name, NO candidate PII)
interestsRouter.get(
  '/invitations',
  asyncHandler(async (req, res) => {
    const MatchProposal = require('../models/MatchProposal');
    const items = await MatchProposal.find({
      volunteerId: req.auth.user._id,
      status: 'PROPOSED',
    })
      .populate({
        path: 'requestId',
        select: '_id publicId status language city examDate slotStart slotEnd timeZone sessionId examinationId venue',
        populate: { path: 'examinationId', select: 'startsOn endsOn sessions' },
      })
      .sort({ createdAt: -1 });

    await Promise.all(
      items.map((p) => (p.requestId ? ensureRequestPublicId(p.requestId) : Promise.resolve(null)))
    );

    const mapped = items.map((p) =>
      toVolunteerInvitationDTO(p, p.requestId, p.requestId?.examinationId)
    );

    ok(res, mapped);
  })
);

interestsRouter.post(
  '/invitations/:id/accept',
  asyncHandler(async (req, res) => {
    const { acceptInvitation } = require('../services/matchingService');
    ok(res, await acceptInvitation(req.params.id, req.auth.user._id, req.body));
  })
);

interestsRouter.post(
  '/invitations/:id/decline',
  asyncHandler(async (req, res) => {
    const { declineInvitation } = require('../services/matchingService');
    const { reason } = req.body || {};
    ok(res, await declineInvitation(req.params.id, req.auth.user._id, reason));
  })
);

// Legacy exam-ID routes: rejected at API boundary to prevent probing exam IDs/names
interestsRouter.put(
  '/:examinationId',
  asyncHandler(async (req, res) => {
    ok(res, await setInterest(req.auth.user._id, req.params.examinationId, req.body));
  })
);

interestsRouter.delete(
  '/:examinationId',
  asyncHandler(async (req, res) => {
    ok(res, await withdrawInterest(req.auth.user._id, req.params.examinationId));
  })
);

// Dedicated /api/volunteer router for clean semantics
const volunteerRouter = Router();
volunteerRouter.use(...volunteerGuard);

volunteerRouter.get(
  '/opportunities',
  asyncHandler(async (req, res) => {
    const page = parseInt(req.query.page || '1', 10);
    const pageSize = parseInt(req.query.pageSize || '20', 10);
    const { location, city, language, dateFrom, dateTo } = req.query;
    const { items, total, openCount } = await listOpenOpportunities(req.auth.user._id, {
      page,
      pageSize,
      location,
      city,
      language,
      dateFrom,
      dateTo,
    });
    ok(res, { items, openCount }, pageMeta(page, pageSize, total));
  })
);

volunteerRouter.post(
  '/opportunities/:publicRequestId/interest',
  asyncHandler(async (req, res) => {
    created(res, await expressRequestInterest(req.auth.user._id, req.params.publicRequestId, req.body || {}));
  })
);

volunteerRouter.delete(
  '/opportunities/:publicRequestId/interest',
  asyncHandler(async (req, res) => {
    ok(res, await withdrawRequestInterest(req.auth.user._id, req.params.publicRequestId));
  })
);

const availabilityRouter = Router();
availabilityRouter.use(...volunteerGuard);

availabilityRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    ok(res, await listAvailability(req.auth.user._id));
  })
);

availabilityRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    created(res, await addAvailability(req.auth.user._id, req.body));
  })
);

availabilityRouter.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    ok(res, await removeAvailability(req.auth.user._id, req.params.id));
  })
);

module.exports = { interestsRouter, availabilityRouter, volunteerRouter };
