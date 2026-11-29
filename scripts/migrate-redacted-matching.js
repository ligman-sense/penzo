'use strict';

/**
 * Non-destructive migration & backfill script for Privacy-Preserving Volunteer Matching.
 *
 * Safe guarantees:
 * - Preserves all historical ScribeRequest records, Examination links, and Examination names.
 * - Drops legacy non-partial unique index on VolunteerInterest (volunteerId + examinationId)
 *   before syncing partial indexes so volunteers can express interest in multiple requests.
 * - Backfills non-sequential publicId (SRQ-...), examinationName, examDate, slotStart, slotEnd,
 *   timeZone, and openForVolunteerInterest on existing ScribeRequest documents.
 */

const { connectDB } = require('../server/config/database');
const mongoose = require('mongoose');
require('../server/models/Examination');
const ScribeRequest = require('../server/models/ScribeRequest');
const VolunteerInterest = require('../server/models/VolunteerInterest');
const { OPEN_OPPORTUNITY_STATUSES, DEFAULT_TIME_ZONE } = require('../server/services/volunteerRedactionService');

async function migrate() {
  await connectDB({ exitOnError: false });
  console.log('Connected to MongoDB. Running non-destructive redacted matching migration...');

  // 1. Safely update VolunteerInterest indexes (drop legacy non-partial index if present)
  try {
    const indexes = await VolunteerInterest.collection.indexes();
    const legacyIdx = indexes.find(
      (idx) => idx.name === 'volunteerId_1_examinationId_1' && !idx.partialFilterExpression
    );
    if (legacyIdx) {
      await VolunteerInterest.collection.dropIndex('volunteerId_1_examinationId_1');
      console.log('Dropped legacy non-partial index volunteerId_1_examinationId_1 on VolunteerInterest.');
    }
  } catch (err) {
    if (err.codeName !== 'NamespaceNotFound' && err.codeName !== 'IndexNotFound') {
      throw err;
    }
  }

  await VolunteerInterest.syncIndexes();
  await ScribeRequest.syncIndexes();
  console.log('Synced Mongoose indexes on VolunteerInterest and ScribeRequest.');

  // 2. Backfill ScribeRequest records non-destructively
  const requests = await ScribeRequest.find({}).populate('examinationId');
  let updatedCount = 0;

  for (const req of requests) {
    const patch = {};
    const exam = req.examinationId || null;

    if (!req.publicId) {
      patch.publicId = ScribeRequest.generatePublicRequestId();
    }

    if (!req.examinationName && exam) {
      const title = (exam.name || exam.title || '').trim();
      if (title) patch.examinationName = title;
    }

    let session = null;
    if (exam && exam.sessions && req.sessionId) {
      session =
        exam.sessions.id?.(req.sessionId) ||
        exam.sessions.find((s) => s._id.toString() === req.sessionId.toString()) ||
        null;
    }

    if (!req.slotStart) {
      const s = session?.startsAt || session?.date || exam?.startsOn || req.examDate || null;
      if (s) patch.slotStart = new Date(s);
    }

    if (!req.slotEnd) {
      const startRef = patch.slotStart || req.slotStart;
      const e = session?.endsAt || exam?.endsOn || (startRef ? new Date(new Date(startRef).getTime() + 3.5 * 60 * 60 * 1000) : null);
      if (e) patch.slotEnd = new Date(e);
    }

    if (!req.examDate) {
      const d = patch.slotStart || req.slotStart || exam?.startsOn || null;
      if (d) patch.examDate = new Date(d);
    }

    if (!req.timeZone) {
      patch.timeZone = DEFAULT_TIME_ZONE;
    }

    if (req.openForVolunteerInterest === undefined || req.openForVolunteerInterest === null) {
      patch.openForVolunteerInterest = OPEN_OPPORTUNITY_STATUSES.includes(req.status);
    }

    if (Object.keys(patch).length > 0) {
      await ScribeRequest.updateOne({ _id: req._id }, { $set: patch });
      updatedCount++;
    }
  }

  console.log(`Backfilled ${updatedCount} of ${requests.length} ScribeRequest records without altering historical exam titles.`);
  await mongoose.disconnect();
}

if (require.main === module) {
  migrate().catch(async (err) => {
    console.error('Migration failed:', err);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
}

module.exports = { migrate };
