'use strict';

/**
 * Automated Privacy & Workflow Verification Suite for Privacy-Preserving Volunteer Matching.
 *
 * Tests:
 * 1. Candidate request persistence with custom & catalog examination names + slot/timezone
 * 2. Volunteer API & UI zero-leakage (exam names, authorities, candidate PII, disability info)
 * 3. Non-sequential Request ID exposure (`SRQ-...`) & blocking `/api/public/examinations` for volunteers
 * 4. Open opportunity count & location/language/date filtering (no exam name search leakage)
 * 5. Express interest lifecycle (interest != assignment), duplicate interest & conflict blocking
 * 6. Strictly 3-factor matching engine (language, location, slot availability & conflicts)
 * 7. Explicit Admin approval & rejection, race guard, audit trail, and notification redaction
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');
const mongoose = require('mongoose');
const { createApp } = require('../server/app');
const { connectDB } = require('../server/config/database');
const { hashPassword } = require('../server/utils/password');

const User = require('../server/models/User');
const AdminUser = require('../server/models/AdminUser');
const CandidateProfile = require('../server/models/CandidateProfile');
const VolunteerProfile = require('../server/models/VolunteerProfile');
const VolunteerAvailability = require('../server/models/VolunteerAvailability');
const VolunteerInterest = require('../server/models/VolunteerInterest');
const Examination = require('../server/models/Examination');
const ScribeRequest = require('../server/models/ScribeRequest');
const MatchProposal = require('../server/models/MatchProposal');
const ConfirmedAssignment = require('../server/models/ConfirmedAssignment');
const Notification = require('../server/models/Notification');
const AdminAuditLog = require('../server/models/AdminAuditLog');
const RequestStatusHistory = require('../server/models/RequestStatusHistory');

let server;
let port;
let passed = 0;

function pass(msg) {
  passed++;
  console.log(`  PASS: ${msg}`);
}

function req(method, urlPath, body = null, cookies = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json' };
    if (payload) headers['Content-Length'] = Buffer.byteLength(payload);
    if (cookies) headers['Cookie'] = cookies;

    const r = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers,
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = JSON.parse(raw);
          } catch (_) {
            parsed = raw;
          }
          const setCookies = res.headers['set-cookie'] || [];
          const sessionCookies = setCookies.map((c) => c.split(';')[0]).join('; ');
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: parsed,
            cookie: sessionCookies || null,
          });
        });
      }
    );
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

function assertNoLeakedSecrets(payload, secrets, contextLabel) {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload || {});
  const lower = serialized.toLowerCase();
  for (const s of secrets) {
    if (!s) continue;
    assert(
      !lower.includes(String(s).toLowerCase()),
      `[${contextLabel}] Privacy leak detected! Found forbidden value "${s}" in payload: ${serialized.slice(0, 400)}`
    );
  }
}

async function run() {
  console.log('\n====================================================================');
  console.log(' PENZO PRIVACY-PRESERVING VOLUNTEER MATCHING VERIFICATION SUITE');
  console.log('====================================================================\n');

  // Static audit of volunteer HTML/JS pages
  const volunteerFiles = [
    'public/volunteer/dashboard.html',
    'public/volunteer/opportunities.html',
    'public/volunteer/examinations.html',
    'public/volunteer/interests.html',
    'public/volunteer/commitments.html',
    'public/volunteer/availability.html',
    'public/volunteer/notifications.html',
    'public/volunteer/profile.html',
    'public/js/volunteer/dashboard.js',
    'public/js/volunteer/opportunities.js',
    'public/js/volunteer/examinations.js',
    'public/js/volunteer/interests.js',
    'public/js/volunteer/commitments.js',
  ];
  for (const rel of volunteerFiles) {
    const content = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert(!content.includes('/public/examinations'), `${rel} must not call /public/examinations`);
    assert(!content.includes('examination?.name') && !content.includes('examination.name'), `${rel} must not render examination.name`);
    assert(!content.includes('exam.name') && !content.includes('exam?.name'), `${rel} must not render exam.name`);
  }
  pass('Static volunteer HTML/JS audit: zero calls to /public/examinations or examination.name rendering');

  await connectDB({ exitOnError: false });
  await VolunteerInterest.collection.dropIndex('volunteerId_1_examinationId_1').catch(() => {});
  await VolunteerInterest.syncIndexes();
  await ScribeRequest.syncIndexes();

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    port = server.address().port;
    resolve();
  }));

  const suffix = `prv_${Date.now()}`;
  const rand = Math.floor(100000 + Math.random() * 800000);
  const SECRET_EXAM_1 = `Classified Quantum Entrance ${suffix}`;
  const SECRET_EXAM_2 = `Classified BioMed Board ${suffix}`;
  const SECRET_AUTHORITY = `TopSecretBoard_${suffix}`;
  const SECRET_CAND_NAME = `Ananya Confidential ${suffix}`;
  const SECRET_CAND_EMAIL = `cand_${suffix}@example.com`;
  const SECRET_CAND_MOBILE = `+91981${rand}1`;
  const SECRET_DISABILITY = `Retinitis Pigmentosa ${suffix}`;
  const SECRET_REQ_NOTES = `Need tactile geometry diagram dictation ${suffix}`;

  const createdIds = { users: [], exams: [], requests: [], admins: [] };

  try {
    // 1. Setup Users & Admin
    const admin = await AdminUser.create({
      name: 'Privacy Reviewer Admin',
      email: `admin_${suffix}@example.com`,
      passwordHash: await hashPassword('AdminPass@123'),
      role: 'SUPER_ADMIN',
      isActive: true,
    });
    createdIds.admins.push(admin._id);

    const adminLogin = await req('POST', '/api/admin/auth/login', {
      email: admin.email,
      password: 'AdminPass@123',
    });
    assert.strictEqual(adminLogin.status, 200);
    const adminCookie = adminLogin.cookie;
    pass('Super-Admin authenticated');

    // Candidate 1 & Candidate 2
    const cand1Reg = await req('POST', '/api/auth/register', {
      role: 'CANDIDATE',
      identifierType: 'EMAIL',
      identifier: SECRET_CAND_EMAIL,
      password: 'Password@123',
      name: SECRET_CAND_NAME,
    });
    assert.strictEqual(cand1Reg.status, 200);
    const cand1Cookie = cand1Reg.cookie;
    const cand1User = await User.findOne({ email: SECRET_CAND_EMAIL });
    createdIds.users.push(cand1User._id);

    await User.updateOne(
      { _id: cand1User._id },
      { $set: { mobileE164: SECRET_CAND_MOBILE, profileComplete: true, verificationStatus: 'VERIFIED' } }
    );
    await CandidateProfile.findOneAndUpdate(
      { userId: cand1User._id },
      {
        $set: {
          fullName: SECRET_CAND_NAME,
          city: 'Coimbatore',
          languages: ['English', 'Tamil'],
          disabilityType: SECRET_DISABILITY,
          assistanceNeeds: SECRET_REQ_NOTES,
          verificationStatus: 'VERIFIED',
        },
      },
      { upsert: true }
    );

    const cand2Reg = await req('POST', '/api/auth/register', {
      role: 'CANDIDATE',
      identifierType: 'EMAIL',
      identifier: `cand2_${suffix}@example.com`,
      password: 'Password@123',
      name: 'Candidate Two',
    });
    assert.strictEqual(cand2Reg.status, 200);
    const cand2Cookie = cand2Reg.cookie;
    const cand2User = await User.findOne({ email: `cand2_${suffix}@example.com` });
    createdIds.users.push(cand2User._id);

    // Volunteer 1 (Exact match: Coimbatore, Tamil/English, open slot)
    const vol1Reg = await req('POST', '/api/auth/register', {
      role: 'VOLUNTEER',
      identifierType: 'EMAIL',
      identifier: `vol1_${suffix}@example.com`,
      password: 'Password@123',
      name: 'Meera Compatible',
    });
    assert.strictEqual(vol1Reg.status, 200);
    const vol1Cookie = vol1Reg.cookie;
    const vol1User = await User.findOne({ email: `vol1_${suffix}@example.com` });
    createdIds.users.push(vol1User._id);
    await User.updateOne(
      { _id: vol1User._id },
      { $set: { mobileE164: `+91982${rand}2`, profileComplete: true, verificationStatus: 'VERIFIED' } }
    );
    await VolunteerProfile.findOneAndUpdate(
      { userId: vol1User._id },
      {
        $set: {
          fullName: 'Meera Compatible',
          city: 'Coimbatore',
          languages: ['English', 'Tamil'],
          serviceLocations: ['Coimbatore', 'Pollachi'],
          subjects: ['Physics'],
          hasPriorExperience: true,
          verificationStatus: 'VERIFIED',
        },
      },
      { upsert: true }
    );

    // Volunteer 2 (Incompatible language + city + slot)
    const vol2Reg = await req('POST', '/api/auth/register', {
      role: 'VOLUNTEER',
      identifierType: 'EMAIL',
      identifier: `vol2_${suffix}@example.com`,
      password: 'Password@123',
      name: 'Rohan Mismatch',
    });
    assert.strictEqual(vol2Reg.status, 200);
    const vol2Cookie = vol2Reg.cookie;
    const vol2User = await User.findOne({ email: `vol2_${suffix}@example.com` });
    createdIds.users.push(vol2User._id);
    await User.updateOne(
      { _id: vol2User._id },
      { $set: { mobileE164: `+91983${rand}3`, profileComplete: true, verificationStatus: 'VERIFIED' } }
    );
    await VolunteerProfile.findOneAndUpdate(
      { userId: vol2User._id },
      {
        $set: {
          fullName: 'Rohan Mismatch',
          city: 'Madurai',
          languages: ['Hindi'],
          verificationStatus: 'VERIFIED',
        },
      },
      { upsert: true }
    );

    // Exam & Time Slots (future dates)
    const slotStart1 = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000);
    const slotEnd1 = new Date(slotStart1.getTime() + 3 * 60 * 60 * 1000);
    const slotOverlapStart = new Date(slotStart1.getTime() + 60 * 60 * 1000);
    const slotOverlapEnd = new Date(slotOverlapStart.getTime() + 2 * 60 * 60 * 1000);

    // Volunteer 1 open availability covers slotStart1..slotEnd1
    await VolunteerAvailability.create({
      volunteerId: vol1User._id,
      startsAt: new Date(slotStart1.getTime() - 60 * 60 * 1000),
      endsAt: new Date(slotEnd1.getTime() + 60 * 60 * 1000),
      status: 'OPEN',
    });
    // Volunteer 2 has availability on a completely different day
    await VolunteerAvailability.create({
      volunteerId: vol2User._id,
      startsAt: new Date(slotStart1.getTime() + 48 * 60 * 60 * 1000),
      endsAt: new Date(slotStart1.getTime() + 52 * 60 * 60 * 1000),
      status: 'OPEN',
    });

    const catalogExam = await Examination.create({
      name: SECRET_EXAM_2,
      authority: SECRET_AUTHORITY,
      slug: `secret-exam-${suffix}`,
      startsOn: slotOverlapStart,
      endsOn: slotOverlapEnd,
      status: 'PUBLISHED',
      locations: [{ city: 'Coimbatore', state: 'Tamil Nadu' }],
    });
    createdIds.exams.push(catalogExam._id);

    // 2. Candidate creates custom-title request + catalog-linked request
    const createCustomRes = await req('POST', '/api/requests', {
      examinationName: SECRET_EXAM_1,
      examDate: slotStart1.toISOString(),
      slotStart: slotStart1.toISOString(),
      slotEnd: slotEnd1.toISOString(),
      timeZone: 'Asia/Kolkata',
      city: 'Coimbatore',
      language: 'Tamil',
      requirements: SECRET_REQ_NOTES,
      venue: {
        centreName: 'PSG College Exam Block',
        address: 'Peelamedu Main Road',
        area: 'Peelamedu',
        city: 'Coimbatore',
        state: 'Tamil Nadu',
        pincode: '641004',
      },
    }, cand1Cookie);
    assert.strictEqual(createCustomRes.status, 201, `Custom request failed: ${JSON.stringify(createCustomRes.body)}`);
    const req1 = createCustomRes.body.data;
    createdIds.requests.push(req1.id);
    assert.strictEqual(req1.examinationName, SECRET_EXAM_1, 'Candidate sees own examinationName');
    assert(req1.publicId && req1.publicId.startsWith('SRQ-'), `Non-sequential publicId assigned: ${req1.publicId}`);
    pass('Candidate custom examination request persisted with exam name, slot, timezone, and publicId');

    // Candidate 2 creates overlapping catalog-linked request
    await User.updateOne({ _id: cand2User._id }, { $set: { profileComplete: true } });
    const createOverlapRes = await req('POST', '/api/requests', {
      examinationId: catalogExam._id.toString(),
      city: 'Coimbatore',
      language: 'Tamil',
      venue: {
        centreName: 'GCT Hall B',
        address: 'Thadagam Road',
        city: 'Coimbatore',
        state: 'Tamil Nadu',
        pincode: '641013',
      },
    }, cand2Cookie);
    assert.strictEqual(createOverlapRes.status, 201);
    const req2 = createOverlapRes.body.data;
    createdIds.requests.push(req2.id);
    assert.strictEqual(req2.examinationName, SECRET_EXAM_2, 'Catalog request preserves examinationName');
    pass('Candidate catalog request persisted with examinationName');

    // Ownership check: Candidate 2 cannot view or modify Candidate 1 request
    const unauthCandEdit = await req('PATCH', `/api/requests/${req1.id}`, { city: 'Chennai' }, cand2Cookie);
    assert(unauthCandEdit.status === 404 || unauthCandEdit.status === 403, 'Non-owner candidate blocked from editing');
    const ownerCandEdit = await req('PATCH', `/api/requests/${req1.id}`, { requirements: SECRET_REQ_NOTES }, cand1Cookie);
    assert.strictEqual(ownerCandEdit.status, 200);
    pass('Candidate ownership validation verified');

    // Unauthorized volunteer/candidate access to admin endpoints blocked
    const volAdminProbe = await req('GET', `/api/admin/requests/${req1.id}`, null, vol1Cookie);
    assert(volAdminProbe.status === 401 || volAdminProbe.status === 403, 'Volunteer blocked from admin request endpoint');
    const volCatalogProbe = await req('GET', '/api/public/examinations', null, vol1Cookie);
    assert.strictEqual(volCatalogProbe.status, 403, 'Authenticated volunteer blocked from /api/public/examinations');
    const volLegacyInterest = await req('PUT', `/api/interests/${catalogExam._id}`, {}, vol1Cookie);
    assert.strictEqual(volLegacyInterest.status, 403, 'Legacy exam-ID interest endpoint blocked');
    pass('API role isolation enforced (admin & public exam endpoints return 401/403 to volunteers)');

    // 3. Volunteer Dashboard & Redacted Opportunity Listing
    const FORBIDDEN_VOLUNTEER_SECRETS = [
      SECRET_EXAM_1,
      SECRET_EXAM_2,
      SECRET_AUTHORITY,
      SECRET_CAND_NAME,
      SECRET_CAND_EMAIL,
      SECRET_CAND_MOBILE,
      SECRET_DISABILITY,
      SECRET_REQ_NOTES,
      req1.reference,
      req2.reference,
      req1.id,
      req2.id,
      catalogExam._id.toString(),
      'PSG College Exam Block', // Venue centreName hidden before admin assignment!
    ];

    const volDash = await req('GET', '/api/dashboard', null, vol1Cookie);
    assert.strictEqual(volDash.status, 200);
    assert(volDash.body.data.stats.openOpportunitiesCount >= 2, 'Dashboard shows open opportunities count');
    assert(!volDash.body.data.upcomingExaminations, 'Dashboard omits upcomingExaminations');
    assertNoLeakedSecrets(volDash.body, FORBIDDEN_VOLUNTEER_SECRETS, 'GET /api/dashboard (volunteer)');
    pass('Volunteer dashboard returns open request count & redacted opportunities with zero leaks');

    const oppsRes = await req('GET', '/api/volunteer/opportunities?location=Coimbatore&language=Tamil', null, vol1Cookie);
    assert.strictEqual(oppsRes.status, 200);
    const opps = oppsRes.body.data.items;
    const opp1 = opps.find((o) => o.requestId === req1.publicId);
    assert(opp1, 'Redacted opportunity present by non-sequential publicId');
    assert.deepStrictEqual(
      Object.keys(opp1).sort(),
      [
        'actionState',
        'canExpressInterest',
        'canWithdrawInterest',
        'city',
        'examDate',
        'interestStatus',
        'label',
        'language',
        'languages',
        'location',
        'requestId',
        'slotEnd',
        'slotStart',
        'state',
        'status',
        'statusLabel',
        'timeZone',
      ],
      'Opportunity DTO strictly matches allowed field allow-list'
    );
    assertNoLeakedSecrets(oppsRes.body, FORBIDDEN_VOLUNTEER_SECRETS, 'GET /api/volunteer/opportunities');
    pass('Opportunity DTO strictly allow-listed with zero private fields');

    // Attempt exam-name inference via query param (should NOT filter by exam name)
    const probeSearch = await req('GET', `/api/volunteer/opportunities?location=${encodeURIComponent('Quantum')}`, null, vol1Cookie);
    assert.strictEqual(probeSearch.body.data.items.length, 0, 'Location filter does not match exam name');
    pass('Inference probe via search/location filter returns zero matches for exam name');

    // 4. Express Interest, Duplicate Prevention, Non-Final State
    const exp1 = await req('POST', `/api/volunteer/opportunities/${req1.publicId}/interest`, { notes: 'Ready to scribe' }, vol1Cookie);
    assert.strictEqual(exp1.status, 201);
    assert.strictEqual(exp1.body.data.status, 'ACTIVE');
    assertNoLeakedSecrets(exp1.body, FORBIDDEN_VOLUNTEER_SECRETS, 'POST /api/volunteer/opportunities/:id/interest');

    // Duplicate interest blocked with 409
    const dupExp1 = await req('POST', `/api/volunteer/opportunities/${req1.publicId}/interest`, {}, vol1Cookie);
    assert.strictEqual(dupExp1.status, 409, 'Duplicate interest blocked with 409');

    // Confirm NO assignment was created yet!
    const preApprovalAssignment = await ConfirmedAssignment.findOne({ requestId: req1.id, status: 'CONFIRMED' });
    assert.strictEqual(preApprovalAssignment, null, 'Expressing interest does NOT auto-assign or confirm');

    // Volunteer 2 also expresses interest on req1
    const exp2 = await req('POST', `/api/volunteer/opportunities/${req1.publicId}/interest`, {}, vol2Cookie);
    assert.strictEqual(exp2.status, 201);

    // Check Volunteer 1 GET /api/interests & GET /api/notifications & GET /api/history
    const myInt = await req('GET', '/api/interests', null, vol1Cookie);
    assert.strictEqual(myInt.status, 200);
    assertNoLeakedSecrets(myInt.body, FORBIDDEN_VOLUNTEER_SECRETS, 'GET /api/interests');
    const volNotifsPre = await req('GET', '/api/notifications', null, vol1Cookie);
    assertNoLeakedSecrets(volNotifsPre.body, FORBIDDEN_VOLUNTEER_SECRETS, 'GET /api/notifications (pre-approval)');
    const volHistPre = await req('GET', '/api/history', null, vol1Cookie);
    assertNoLeakedSecrets(volHistPre.body, FORBIDDEN_VOLUNTEER_SECRETS, 'GET /api/history (pre-approval)');
    pass('Express interest recorded safely; duplicate blocked; pre-approval APIs/notifications leak zero secrets');

    // 5. Admin Match Evaluation (3-factor criteria ONLY)
    const adminMatchesRes = await req('GET', `/api/admin/requests/${req1.id}/matches`, null, adminCookie);
    assert.strictEqual(adminMatchesRes.status, 200);
    const matchData = adminMatchesRes.body.data;
    assert.strictEqual(matchData.request.examinationName, SECRET_EXAM_1, 'Admin sees full examination name');

    const v1Match = [...matchData.eligible, ...matchData.requiresReview].find((v) => v.volunteerId === vol1User._id.toString());
    const v2Match = [...matchData.eligible, ...matchData.requiresReview].find((v) => v.volunteerId === vol2User._id.toString());
    assert(v1Match && v2Match, 'Both interested volunteers listed for admin review');
    assert.strictEqual(v1Match.criteria.language.compatible, true);
    assert.strictEqual(v1Match.criteria.location.compatible, true);
    assert.strictEqual(v1Match.criteria.slotAvailability.compatible, true);
    assert.strictEqual(v1Match.score, 100, 'Volunteer 1 scores 100 from 3 allowed factors');
    assert.strictEqual(v2Match.criteria.language.compatible, false);
    assert.strictEqual(v2Match.criteria.location.compatible, false);
    assert.strictEqual(v2Match.criteria.slotAvailability.compatible, false);
    assert.strictEqual(v2Match.score, 0, 'Volunteer 2 scores 0 when all 3 factors are incompatible');
    assert.deepStrictEqual(Object.keys(v1Match.scoreBreakdown).sort(), ['dateTime', 'language', 'location'], 'Score breakdown contains ONLY 3 allowed factors');
    assert.strictEqual(v1Match.isFinal, false);
    pass('Matching engine evaluates ONLY language, location, and slot availability/conflicts');

    // 6. Admin Rejects Volunteer 2 -> History preserved & Request stays open
    const rejectRes = await req('POST', `/api/admin/requests/${req1.id}/reject-match`, {
      volunteerId: vol2User._id.toString(),
      interestId: v2Match.interestId,
      reason: 'Language and location incompatible',
    }, adminCookie);
    assert.strictEqual(rejectRes.status, 200);
    const vol2Notifs = await req('GET', '/api/notifications', null, vol2Cookie);
    assertNoLeakedSecrets(vol2Notifs.body, FORBIDDEN_VOLUNTEER_SECRETS, 'GET /api/notifications (rejected volunteer)');
    const rejInterest = await VolunteerInterest.findById(v2Match.interestId);
    assert.strictEqual(rejInterest.status, 'REJECTED', 'Rejected interest record preserved');
    const reqAfterReject = await ScribeRequest.findById(req1.id);
    assert.strictEqual(reqAfterReject.openForVolunteerInterest, true, 'Request remains open after rejection');
    pass('Admin rejection preserves history, keeps request open, and notifies volunteer without leaks');

    // 7. Admin Confirms Venue & Explicitly Approves Volunteer 1
    const confirmVenueRes = await req('POST', `/api/admin/requests/${req1.id}/confirm-venue`, {}, adminCookie);
    assert.strictEqual(confirmVenueRes.status, 200);

    const approveRes = await req('POST', `/api/admin/requests/${req1.id}/approve-match`, {
      volunteerId: vol1User._id.toString(),
      interestId: v1Match.interestId,
      reportingTime: '08:30 AM',
      meetingPoint: 'Main Gate Help Desk',
      reportingInstructions: 'Bring government photo ID',
    }, adminCookie);
    assert.strictEqual(approveRes.status, 200, `Approve failed: ${JSON.stringify(approveRes.body)}`);
    const allocId = approveRes.body.data.assignment.allocationId;
    assert(allocId, 'Allocation ID generated upon admin approval');

    // Stale/Duplicate approval race attempt must fail cleanly (409)
    const staleApproveRes = await req('POST', `/api/admin/requests/${req1.id}/approve-match`, {
      volunteerId: vol1User._id.toString(),
      reportingTime: '08:30 AM',
      meetingPoint: 'Main Gate Help Desk',
    }, adminCookie);
    assert.strictEqual(staleApproveRes.status, 409, 'Duplicate/stale approval blocked with 409');

    // Conflicting assignment check: Volunteer 1 cannot express interest on overlapping req2!
    const conflictInterest = await req('POST', `/api/volunteer/opportunities/${req2.publicId}/interest`, {}, vol1Cookie);
    assert.strictEqual(conflictInterest.status, 409, 'Volunteer with confirmed overlapping assignment blocked from expressing interest');

    // 8. Post-approval Volunteer & Candidate Privacy Audit
    const POST_APPROVAL_VOLUNTEER_SECRETS = [
      SECRET_EXAM_1,
      SECRET_EXAM_2,
      SECRET_AUTHORITY,
      SECRET_CAND_NAME,
      SECRET_CAND_EMAIL,
      SECRET_CAND_MOBILE,
      SECRET_DISABILITY,
      SECRET_REQ_NOTES,
      req1.reference,
      req2.reference,
    ];
    const [volAssigns, volNotifsPost, volHistPost, volDashPost, volIntPost] = await Promise.all([
      req('GET', '/api/assignments', null, vol1Cookie),
      req('GET', '/api/notifications', null, vol1Cookie),
      req('GET', '/api/history', null, vol1Cookie),
      req('GET', '/api/dashboard', null, vol1Cookie),
      req('GET', '/api/interests', null, vol1Cookie),
    ]);
    assert.strictEqual(volAssigns.body.data[0].allocationId, allocId, 'Volunteer sees Allocation ID');
    assertNoLeakedSecrets(volAssigns.body, POST_APPROVAL_VOLUNTEER_SECRETS, 'GET /api/assignments (volunteer)');
    assertNoLeakedSecrets(volNotifsPost.body, POST_APPROVAL_VOLUNTEER_SECRETS, 'GET /api/notifications (volunteer post-approval)');
    assertNoLeakedSecrets(volHistPost.body, POST_APPROVAL_VOLUNTEER_SECRETS, 'GET /api/history (volunteer post-approval)');
    assertNoLeakedSecrets(volDashPost.body, POST_APPROVAL_VOLUNTEER_SECRETS, 'GET /api/dashboard (volunteer post-approval)');
    assertNoLeakedSecrets(volIntPost.body, POST_APPROVAL_VOLUNTEER_SECRETS, 'GET /api/interests (volunteer post-approval)');

    // Candidate sees own exam name + allocationId, NO volunteer PII
    const candReqDetail = await req('GET', `/api/requests/${req1.id}`, null, cand1Cookie);
    assert.strictEqual(candReqDetail.status, 200);
    assert.strictEqual(candReqDetail.body.data.examinationName, SECRET_EXAM_1);
    assert.strictEqual(candReqDetail.body.data.allocation.allocationId, allocId);
    assertNoLeakedSecrets(candReqDetail.body, ['Meera Compatible', `+91982${rand}2`, `vol1_${suffix}@example.com`], 'GET /api/requests/:id (candidate)');

    // Audit records exist for approval and rejection
    const auditLogs = await AdminAuditLog.find({
      adminId: admin._id,
      action: { $in: ['match.approve', 'match.reject'] },
    });
    assert(auditLogs.length >= 2, 'Audit logs recorded for match.approve and match.reject');

    pass('Post-approval privacy, candidate retention, conflict guard, and audit trail all verified!');
    console.log(`\nALL ${passed} PRIVACY-PRESERVING MATCHING CHECKS PASSED!\n`);
  } finally {
    // Cleanup synthetic test records
    if (createdIds.requests.length) {
      await RequestStatusHistory.deleteMany({ requestId: { $in: createdIds.requests } });
      await ConfirmedAssignment.deleteMany({ requestId: { $in: createdIds.requests } });
      await MatchProposal.deleteMany({ requestId: { $in: createdIds.requests } });
      await ScribeRequest.deleteMany({ _id: { $in: createdIds.requests } });
    }
    if (createdIds.users.length) {
      await VolunteerInterest.deleteMany({ volunteerId: { $in: createdIds.users } });
      await VolunteerAvailability.deleteMany({ volunteerId: { $in: createdIds.users } });
      await Notification.deleteMany({ userId: { $in: createdIds.users } });
      await CandidateProfile.deleteMany({ userId: { $in: createdIds.users } });
      await VolunteerProfile.deleteMany({ userId: { $in: createdIds.users } });
      await User.deleteMany({ _id: { $in: createdIds.users } });
    }
    if (createdIds.exams.length) {
      await Examination.deleteMany({ _id: { $in: createdIds.exams } });
    }
    if (createdIds.admins.length) {
      await AdminAuditLog.deleteMany({ adminId: { $in: createdIds.admins } });
      await Notification.deleteMany({ userId: { $in: createdIds.admins } });
      await AdminUser.deleteMany({ _id: { $in: createdIds.admins } });
    }
    if (server) server.close();
    await mongoose.disconnect();
  }
}

run().catch((err) => {
  console.error('\nTEST SUITE FAILED:', err);
  process.exit(1);
});
