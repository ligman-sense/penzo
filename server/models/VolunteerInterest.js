const mongoose = require('mongoose');
const { Schema } = mongoose;

const volunteerInterestSchema = new Schema({
  volunteerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  requestId: { type: Schema.Types.ObjectId, ref: 'ScribeRequest', default: null },
  // Preserved as optional internal link only; never exposed to volunteers
  examinationId: { type: Schema.Types.ObjectId, ref: 'Examination', default: null },
  status: {
    type: String,
    enum: ['ACTIVE', 'WITHDRAWN', 'APPROVED', 'REJECTED'],
    default: 'ACTIVE',
  },
  notes: { type: String, default: null },
  qualificationsConfirmed: { type: Boolean, default: false },
  languagesConfirmed: { type: Boolean, default: false },
  availabilityConfirmed: { type: Boolean, default: false },
  locationConfirmed: { type: Boolean, default: false },
  adminDecisionReason: { type: String, default: null },
  reviewedById: { type: Schema.Types.ObjectId, ref: 'AdminUser', default: null },
  reviewedAt: { type: Date, default: null },
}, { timestamps: true });

volunteerInterestSchema.index(
  { volunteerId: 1, requestId: 1 },
  {
    unique: true,
    partialFilterExpression: { requestId: { $type: 'objectId' } },
  }
);
volunteerInterestSchema.index({ requestId: 1, status: 1 });
volunteerInterestSchema.index(
  { volunteerId: 1, examinationId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      requestId: null,
      examinationId: { $type: 'objectId' },
    },
  }
);
volunteerInterestSchema.index({ examinationId: 1, status: 1 });

module.exports = mongoose.model('VolunteerInterest', volunteerInterestSchema);
