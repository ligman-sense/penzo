const crypto = require('crypto');
const mongoose = require('mongoose');
const { Schema } = mongoose;

function generatePublicRequestId() {
  return `SRQ-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
}

const scribeRequestSchema = new Schema({
  candidateId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  examinationId: { type: Schema.Types.ObjectId, ref: 'Examination', default: null },
  // Explicit examination title persisted for candidate & authorized admin record-keeping ONLY.
  // Must NEVER be exposed in volunteer-facing DTOs, APIs, notifications, or UIs.
  examinationName: { type: String, trim: true, default: null },
  // The chosen session from the examination's embedded sessions array
  sessionId: { type: Schema.Types.ObjectId, default: null },
  // Non-sequential public-safe identifier exposed to volunteers (never sequential REQ-* or ObjectId)
  publicId: { type: String, unique: true, sparse: true, trim: true },
  reference: { type: String, unique: true, default: null },
  status: {
    type: String,
    enum: [
      'DRAFT',
      'SUBMITTED',
      'PENDING_REVIEW',
      'AWAITING_VOLUNTEER',
      'MATCH_PROPOSED',
      'VOLUNTEER_ACCEPTED',
      'AWAITING_CANDIDATE_CONFIRMATION',
      'CONFIRMED',
      'REJECTED',
      'CANCELLED',
      'REPLACEMENT_REQUIRED',
      'COMPLETED',
    ],
    default: 'DRAFT',
  },
  openForVolunteerInterest: { type: Boolean, default: true },
  language: { type: String, default: null },
  city: { type: String, default: null },
  examDate: { type: Date, default: null },
  slotStart: { type: Date, default: null },
  slotEnd: { type: Date, default: null },
  timeZone: { type: String, trim: true, default: 'Asia/Kolkata' },
  requirements: { type: String, default: null },
  cancelReason: { type: String, default: null },
  venue: {
    centreName: { type: String, default: null },
    address: { type: String, default: null },
    area: { type: String, default: null },
    city: { type: String, default: null },
    state: { type: String, default: null },
    pincode: { type: String, default: null },
    landmark: { type: String, default: null },
    mapLink: { type: String, default: null },
    confirmed: { type: Boolean, default: false },
    confirmedAt: { type: Date, default: null },
    confirmedBy: { type: Schema.Types.ObjectId, ref: 'AdminUser', default: null },
  },
  twoDayAlertSentAt: { type: Date, default: null },
  twoDayAlertCandidateSentAt: { type: Date, default: null },
  submittedAt: { type: Date, default: null },
}, { timestamps: true });

scribeRequestSchema.pre('validate', function (next) {
  if (!this.publicId) {
    this.publicId = generatePublicRequestId();
  }
  next();
});

scribeRequestSchema.index({ candidateId: 1, status: 1 });
scribeRequestSchema.index({ examinationId: 1, status: 1 });
scribeRequestSchema.index({ status: 1, openForVolunteerInterest: 1, examDate: 1 });
scribeRequestSchema.index(
  { candidateId: 1, examinationId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      examinationId: { $type: 'objectId' },
      status: {
        $in: [
          'SUBMITTED',
          'PENDING_REVIEW',
          'AWAITING_VOLUNTEER',
          'MATCH_PROPOSED',
          'VOLUNTEER_ACCEPTED',
          'AWAITING_CANDIDATE_CONFIRMATION',
          'CONFIRMED',
          'REPLACEMENT_REQUIRED',
        ],
      },
    },
  }
);

scribeRequestSchema.statics.generatePublicRequestId = generatePublicRequestId;

module.exports = mongoose.model('ScribeRequest', scribeRequestSchema);
