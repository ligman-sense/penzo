'use strict';

const { Router } = require('express');
const {
  listPublicExaminations,
  getPublicFilterOptions,
  getPublicExamination,
  getExaminationPreview,
} = require('../services/examinationService');
const { asyncHandler } = require('../utils/asyncHandler');
const { ok, pageMeta } = require('../utils/response');
const { HttpError } = require('../utils/httpError');

const publicExaminationsRouter = Router();

// Privacy boundary: authenticated Volunteer accounts must never access examination names/titles
publicExaminationsRouter.use((req, res, next) => {
  if (req.auth?.user?.role === 'VOLUNTEER') {
    return next(
      HttpError.forbidden(
        'Examination catalog details are restricted for volunteer accounts. Please browse open redacted scribe opportunities.'
      )
    );
  }
  return next();
});

publicExaminationsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const page = parseInt(req.query.page || '1', 10);
    const pageSize = parseInt(req.query.pageSize || '12', 10);
    const { search, authority, region } = req.query;

    const { items, total } = await listPublicExaminations({
      search,
      authority,
      region,
      page,
      pageSize,
    });

    ok(res, items, pageMeta(page, pageSize, total));
  })
);

publicExaminationsRouter.get(
  '/filter-options',
  asyncHandler(async (req, res) => {
    ok(res, await getPublicFilterOptions());
  })
);

publicExaminationsRouter.get(
  '/:slug',
  asyncHandler(async (req, res) => {
    ok(res, await getPublicExamination(req.params.slug));
  })
);

module.exports = { publicExaminationsRouter };
