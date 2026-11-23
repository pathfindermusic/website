// ============================================================
// Netlify Function: send-email
// Resolves recipients server-side (student emails live in
// auth.users, not profiles) and sends via Resend.
//
// Environment variables required in Netlify:
//   SUPABASE_URL          — project URL
//   SUPABASE_SERVICE_KEY  — legacy service_role key (eyJ...)
//   RESEND_API_KEY        — Resend API key (secret)
//
// Actions:
//   preview  → resolve recipients, return count + names (no send)
//   send     → resolve recipients and send
//
// Placeholders available in subject/bodyText: {{first_name}}, {{student_name}},
// plus lesson-context ones for 'occurrence' sends. {{portal_link}} (Sep 2026)
// is special: it costs one Supabase Admin API call per recipient (to
// generate_link a one-time sign-in/set-password URL), so it's only resolved
// when a message actually contains it — every other send is unaffected. It
// only works for a student who already has a Portal login; anyone without
// one is left out of that particular send rather than mailed a dead link,
// and reported back as skippedNoLogin.
//
// Recipient modes:
//   studios       { studioIds: [] }
//   teacher       { teacherId }   (only students with a lesson to come with that teacher, from today)
//   day           { dayOfWeek, studioIds? }   (only students with a lesson on that weekday from today onward)
//   teacher_date  { teacherId, date }
//   students      { studentIds: [] }
//   occurrence    { occurrenceId }   (used by automatic emails)
//   Any student mode may also carry { notBookedEventId } — students with a
//   booked performance at that event are left out (concert reminders).
//   teachers      { studioIds?, teacherIds? }  (active teachers; no studioIds = all of them;
//                                     teacherIds narrows it to those teachers only.
//                                     Placeholders: {{first_name}} / {{student_name}} are
//                                     the TEACHER's name; {{portal_link}} is not offered.)
// ============================================================

const RESEND_ENDPOINT = 'https://api.resend.com/emails/batch';
const DAY_NAMES = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return json(405, { error: 'Method not allowed' });
  }

  let body;
  try { body = JSON.parse(event.body); }
  catch { return json(400, { error: 'Invalid request body' }); }

  const SUPABASE_URL         = process.env.SUPABASE_URL;
  const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
  const RESEND_API_KEY       = process.env.RESEND_API_KEY;

  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
    return json(500, { error: 'Server misconfigured — Supabase env vars missing.' });
  }

  const action = body.action ?? 'preview';
  if (action === 'send' && !RESEND_API_KEY) {
    return json(500, { error: 'Server misconfigured — RESEND_API_KEY missing.' });
  }

  const sb = {
    'Content-Type':  'application/json',
    'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
    'apikey':        SUPABASE_SERVICE_KEY,
  };

  const rest = (path) => `${SUPABASE_URL}/rest/v1/${path}`;
  const get  = async (path) => {
    const r = await fetch(rest(path), { headers: sb });
    if (!r.ok) throw new Error(`DB error on ${path}: ${await r.text()}`);
    return r.json();
  };

  // Like get(), but pages through PostgREST's 1000-row cap.
  const getAll = async (path) => {
    const out = [];
    for (let from = 0; ; from += 1000) {
      const page = await get(`${path}${path.includes('?') ? '&' : '?'}limit=1000&offset=${from}`);
      out.push(...page);
      if (page.length < 1000) break;
    }
    return out;
  };

  try {
    // ============================================================
    // 1. Resolve which student IDs should receive the email
    // ============================================================
    const mode = body.mode;

    // Only a signed-in member of staff may send or preview email. The
    // caller's Portal session token is checked against Supabase and their
    // role read from profiles: without this, anyone who knew this address
    // could post a request and have the studio send email to students.
    // Teachers may write to students (their own lessons' notes, a student
    // they teach); emailing teachers is an admin job.
    const token = (event.headers?.authorization ?? event.headers?.Authorization ?? '').replace(/^Bearer\s+/i, '');
    let role = null;
    if (token) {
      try {
        const ur = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
          headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${token}` },
        });
        const u = ur.ok ? await ur.json() : null;
        if (u?.id) {
          const pr = await get(`profiles?id=eq.${u.id}&status=eq.active&select=role`);
          role = pr?.[0]?.role ?? null;
        }
      } catch (_) { role = null; }
    }
    const isAdminRole = role === 'admin' || role === 'superuser';
    if (!isAdminRole && role !== 'teacher') {
      return json(403, { error: 'Please sign in to the Portal again to send email.' });
    }
    if (mode === 'teachers' && !isAdminRole) {
      return json(403, { error: 'Only a signed-in admin can email teachers.' });
    }

    let studentIds = [];
    let teacherRows   = [];  // 'teachers' mode only
    let lessonContext  = null; // for occurrence-driven emails
    let audienceLabel  = null; // human-readable "who this went to", for the studio summary
    // Which student statuses count as "in audience" for THIS mode. Broad
    // audience modes default to active+trial (a trial student is still
    // current, just not long-term enrolled yet). 'all' is the one
    // exception — distribution-list mode #1 is explicitly active-only,
    // matching what was actually asked for rather than the broader
    // default every other mode uses.
    let desiredStatuses = ['active', 'trial'];

    if (mode === 'students') {
      studentIds = body.studentIds ?? [];
      audienceLabel = 'Selected students';

    } else if (mode === 'all') {
      const rows = await get(`students?status=in.(active)&select=id`);
      studentIds = rows.map(r => r.id);
      audienceLabel = 'All active students (all studios)';
      desiredStatuses = ['active'];

    } else if (mode === 'instrument') {
      // Deliberately NOT derived from active lesson bookings (unlike
      // 'teacher', below) — student_instruments is the actual enrolment
      // record of what a student takes, the same one students.html reads
      // to show instrument tags on a profile. A student can be a genuine,
      // active Saxophone student with no currently-booked lesson series
      // in that exact shape (between terms, paused, a fresh enrolment not
      // yet scheduled) and still belong on this list. Querying lessons
      // instead returned 0 for a real active Saxophone student — caught
      // Sep 2026 during admin testing.
      if (!body.instrument) return json(400, { error: 'No instrument selected.' });
      const rows = await get(
        `student_instruments?instrument=eq.${encodeURIComponent(body.instrument)}&select=student_id`
      );
      studentIds = [...new Set(rows.map(r => r.student_id))];
      audienceLabel = `${body.instrument} students`;

    } else if (mode === 'studios') {
      const ids = body.studioIds ?? [];
      if (ids.length === 0) return json(400, { error: 'No studios selected.' });
      const list = ids.map(i => `"${i}"`).join(',');
      const rows = await get(
        `students?studio_id=in.(${list})&status=in.(active,trial)&select=id`);
      studentIds = rows.map(r => r.id);
      audienceLabel = await studioNamesLabel(ids);

    } else if (mode === 'teacher') {
      if (!body.teacherId) return json(400, { error: 'No teacher selected.' });
      // Only students with a lesson to come with this teacher (from today
      // onward) — a lesson row stays 'active' for ever, so a makeup that has
      // happened, or a series that has ended, used to keep its students here.
      studentIds = await upcomingStudents(`teacher_id=eq.${body.teacherId}`,
        o => o.lessons?.teacher_id === body.teacherId);
      audienceLabel = `${await teacherLabel(body.teacherId)} (lessons from today)`;

    } else if (mode === 'day') {
      if (body.dayOfWeek === undefined || body.dayOfWeek === null) {
        return json(400, { error: 'No day selected.' });
      }
      // Only students with a lesson on this weekday FROM TODAY ONWARD
      // (see upcomingStudents, below, for what that means).
      const dow = Number(body.dayOfWeek);
      const studioList = body.studioIds?.length ? body.studioIds : null;
      let filter = `day_of_week=eq.${dow}`;
      if (studioList) filter += `&studio_id=in.(${studioList.map(i => `"${i}"`).join(',')})`;
      studentIds = await upcomingStudents(filter, o =>
        new Date(o.date + 'T00:00:00Z').getUTCDay() === dow &&
        (!studioList || studioList.includes(o.lessons?.studio_id)));
      audienceLabel = `${DAY_NAMES[body.dayOfWeek] ?? 'Selected day'} lessons from today` +
        (body.studioIds?.length ? ` — ${await studioNamesLabel(body.studioIds)}` : '');

    } else if (mode === 'teacher_date') {
      if (!body.teacherId || !body.date) {
        return json(400, { error: 'Teacher and date are both required.' });
      }
      const lessons = await get(
        `lessons?teacher_id=eq.${body.teacherId}&status=eq.active&select=id`
      );
      const lIds = lessons.map(l => l.id);
      if (lIds.length === 0) { studentIds = []; }
      else {
        const occs = await get(
          `lesson_occurrences?date=eq.${body.date}&status=eq.scheduled` +
          `&lesson_id=in.(${lIds.map(i => `"${i}"`).join(',')})&select=id,lesson_id`
        );
        studentIds = await studentsForOccurrences(occs);
      }
      audienceLabel = `${await teacherLabel(body.teacherId)} — ${formatDateLong(body.date)}`;

    } else if (mode === 'occurrence') {
      if (!body.occurrenceId) return json(400, { error: 'occurrenceId is required.' });
      const occs = await get(
        `lesson_occurrences?id=eq.${body.occurrenceId}` +
        `&select=id,date,lesson_id,lessons(id,instrument,start_time,day_of_week,teacher_id,studio_id)`
      );
      const occ = occs?.[0];
      if (!occ) return json(404, { error: 'Lesson occurrence not found.' });
      studentIds = await studentsForOccurrences([{ id: occ.id, lesson_id: occ.lesson_id }]);

      // Build context for template placeholders
      const l = occ.lessons ?? {};
      const [tRows, sRows] = await Promise.all([
        l.teacher_id ? get(`teachers?id=eq.${l.teacher_id}&select=user_id,virtual_room_link`) : [],
        l.studio_id  ? get(`studios?id=eq.${l.studio_id}&select=name,email`) : [],
      ]);
      let teacherName = '';
      if (tRows?.[0]?.user_id) {
        const p = await get(`profiles?id=eq.${tRows[0].user_id}&select=first_name,last_name`);
        teacherName = `${p?.[0]?.first_name ?? ''} ${p?.[0]?.last_name ?? ''}`.trim();
      }
      lessonContext = {
        instrument:   l.instrument ?? '',
        lesson_time:  formatTime(l.start_time),
        lesson_day:   formatDateLong(occ.date),
        lesson_weekday: formatWeekday(occ.date),
        teacher_name: teacherName,
        studio:      sRows?.[0]?.name ?? '',
        studioEmail: sRows?.[0]?.email ?? null,
        zoomLink:    tRows?.[0]?.virtual_room_link ?? '',
      };
      audienceLabel = `${lessonContext.instrument || 'Lesson'} with ${teacherName || 'the teacher'} — ${lessonContext.lesson_day}`;

    } else if (mode === 'teachers') {
      // Teachers, not students: resolved here and turned into recipients
      // in step 2. A teacher with no studio_ids works at every studio.
      const ids = body.studioIds ?? [];
      const trows = await get(`teachers?select=id,user_id,studio_ids`);
      const uids  = trows.map(t => t.user_id).filter(Boolean);
      const profs = uids.length
        ? await get(`profiles?id=in.(${uids.map(i => `"${i}"`).join(',')})&status=eq.active&select=id,first_name,last_name`)
        : [];
      const profById = {};
      profs.forEach(p => { profById[p.id] = p; });
      teacherRows = trows
        .filter(t => profById[t.user_id])
        .filter(t => !ids.length || !(t.studio_ids?.length) || t.studio_ids.some(x => ids.includes(x)))
        // Optional: only these teachers (a message written for one teacher,
        // e.g. the events page's backing-track reminders)
        .filter(t => !Array.isArray(body.teacherIds) || body.teacherIds.includes(t.id))
        .map(t => ({ ...t, profile: profById[t.user_id] }));
      audienceLabel = Array.isArray(body.teacherIds)
        ? `Teachers — ${teacherRows.length} selected`
        : ids.length
          ? `Teachers — ${await studioNamesLabel(ids)}`
          : 'Teachers (all studios)';

    } else {
      return json(400, { error: `Unknown recipient mode: ${mode}` });
    }

    studentIds = [...new Set(studentIds.filter(Boolean))];

    // Optional narrowing for any student audience: leave out everyone who
    // already has a booked performance at the named event, so a reminder
    // reaches only those who still have to book. A cancelled booking does
    // not count — that student has not got a spot, so they are reminded.
    let alreadyBooked = 0;
    if (body.notBookedEventId && mode !== 'teachers') {
      const evId = String(body.notBookedEventId);
      if (!/^[0-9a-f-]{36}$/i.test(evId)) return json(400, { error: 'Invalid event.' });
      const evRows = await get(`events?id=eq.${evId}&select=name`);
      if (!evRows?.[0]) return json(400, { error: 'That event was not found.' });
      const booked = new Set();
      for (let from = 0; ; from += 1000) {
        const page = await get(
          `event_bookings?event_id=eq.${evId}&status=eq.booked&select=student_id&order=id&limit=1000&offset=${from}`);
        page.forEach(r => booked.add(r.student_id));
        if (page.length < 1000) break;
      }
      // Members of a band performance count as booked too (events-bands.sql).
      // Tolerant: before that script is run the table does not exist.
      try {
        for (let from = 0; ; from += 1000) {
          const page = await get(
            `event_booking_members?select=student_id,event_bookings!inner(id)` +
            `&event_bookings.event_id=eq.${evId}&event_bookings.status=eq.booked&order=student_id&limit=1000&offset=${from}`);
          page.forEach(r => booked.add(r.student_id));
          if (page.length < 1000) break;
        }
      } catch (_) { /* no band table yet */ }
      const before = studentIds.length;
      studentIds = studentIds.filter(id => !booked.has(id));
      alreadyBooked = before - studentIds.length;
      audienceLabel = `${audienceLabel ?? 'Students'} — not yet booked for ${evRows[0].name}`;
    }

    if (mode === 'teachers' ? teacherRows.length === 0 : studentIds.length === 0) {
      return json(200, {
        count: 0, recipients: [], alreadyBooked,
        message: mode === 'teachers' ? 'No matching teachers found.'
               : (alreadyBooked > 0 ? `Everyone in this audience (${alreadyBooked}) has already booked a performance.` : 'No matching students found.'),
      });
    }

    // ============================================================
    // 2. Resolve student names, user_ids and parent emails
    // ============================================================
    let students = [];
    const emailById = {};
    const recipients = [];
    const unreachable = [];
    const invalidAddresses = [];

    if (mode !== 'teachers') {
    const idList = studentIds.map(i => `"${i}"`).join(',');
    // Audience modes exclude prospects — a studio-wide announcement
    // should never reach someone who has only enquired. But when the
    // caller names specific students, or a specific lesson, they have
    // chosen the recipient and the filter would wrongly block it: the
    // enquiry acknowledgement goes to exactly one prospect.
    const explicitRecipients = (mode === 'students' || mode === 'occurrence');
    const statusFilter = explicitRecipients
      ? '&status=in.(active,trial,prospective)'
      : `&status=in.(${desiredStatuses.join(',')})`;

    students = await get(
      `students?id=in.(${idList})${statusFilter}` +
      `&select=id,user_id,email,parent_name,parent_email,first_name,last_name`
    );

    const userIds = students.map(s => s.user_id).filter(Boolean);
    const profiles = userIds.length
      ? await get(`profiles?id=in.(${userIds.map(i => `"${i}"`).join(',')})&select=id,first_name,last_name`)
      : [];
    const profileMap = {};
    profiles.forEach(p => { profileMap[p.id] = p; });

    // Student login emails live in auth.users — fetch via Admin API
    const authRes = await fetch(
      `${SUPABASE_URL}/auth/v1/admin/users?page=1&per_page=1000`,
      { headers: sb }
    );
    const authData  = await authRes.json();
    (authData?.users ?? []).forEach(u => { if (u.id) emailById[u.id] = u.email; });

    // Build recipient list — student email plus parent email where present
    students.forEach(s => {
      // A student's own name (students.first_name/last_name) is the source
      // of truth — siblings sharing a login would otherwise all resolve to
      // whichever name happens to be on the shared profiles row (phase 10,
      // Oct 2026). Fall back to the profile only for any row that
      // somehow never got backfilled.
      const p         = profileMap[s.user_id] ?? {};
      const firstName = s.first_name ?? p.first_name ?? '';
      const lastName  = s.last_name  ?? p.last_name  ?? '';
      const fullName  = `${firstName} ${lastName}`.trim();
      const addresses = [];
      const seen      = new Set();
      const push = (addr) => {
        if (!addr) return;
        const key = String(addr).trim().toLowerCase();
        if (!key || seen.has(key)) return;
        seen.add(key);
        addresses.push(String(addr).trim());
      };

      // Login address first, then the contact email held on the student
      // record (bulk-imported students have no auth account), then the parent.
      push(emailById[s.user_id]);
      push(s.email);
      push(s.parent_email);

      const valid = addresses.filter(isValidEmail);
      const bad   = addresses.filter(a => !isValidEmail(a));
      const label = fullName || '(unnamed)';

      if (bad.length) invalidAddresses.push(`${label} (${bad.join(', ')})`);
      if (valid.length === 0) { unreachable.push(label); return; }
      addresses.length = 0;
      valid.forEach(a => addresses.push(a));
      recipients.push({
        studentId: s.id,
        name:      fullName || '(unnamed)',
        firstName: firstName || fullName,
        addresses,
      });
    });
    } else {
      // Teachers: the login address is the only one we hold for them.
      const authRes = await fetch(
        `${SUPABASE_URL}/auth/v1/admin/users?page=1&per_page=1000`,
        { headers: sb }
      );
      const authData = await authRes.json();
      (authData?.users ?? []).forEach(u => { if (u.id) emailById[u.id] = u.email; });
      teacherRows.forEach(t => {
        const fullName = `${t.profile.first_name ?? ''} ${t.profile.last_name ?? ''}`.trim();
        const label    = fullName || '(unnamed)';
        const addr     = emailById[t.user_id];
        if (!addr) { unreachable.push(label); return; }
        if (!isValidEmail(addr)) { invalidAddresses.push(`${label} (${addr})`); return; }
        recipients.push({
          studentId: null,            // (kept for the shared send code; not a student)
          teacherId: t.id,
          name:      label,
          firstName: t.profile.first_name || fullName,
          addresses: [String(addr).trim()],
        });
      });
    }

    // ============================================================
    // 3. Resolve the BCC address
    // ============================================================
    let bcc = body.bcc ?? null;
    if (!bcc && lessonContext?.studioEmail) bcc = lessonContext.studioEmail;
    if (!bcc && body.bccStudioId) {
      const st = await get(`studios?id=eq.${body.bccStudioId}&select=email`);
      bcc = st?.[0]?.email ?? null;
    }

    // ============================================================
    // 4. Preview stops here
    // ============================================================
    if (action === 'preview') {
      // A normal preview (Notifications' own "who will get this") only
      // needs a taste of the list. A distribution list needs every name
      // and address, since the whole point is copying it into Gmail's
      // Bcc field — body.full=true skips the truncation for that case.
      const SAMPLE = body.full ? recipients.length : 8;
      return json(200, {
        count:       recipients.length,
        recipients:  recipients.slice(0, SAMPLE)
                               .map(r => ({ name: r.name, addresses: r.addresses })),
        truncated:   Math.max(0, recipients.length - SAMPLE),
        unreachable: unreachable.length,
        unreachableNames: body.full ? unreachable : unreachable.slice(0, SAMPLE),
        invalid: invalidAddresses.length,
        invalidNames: body.full ? invalidAddresses : invalidAddresses.slice(0, SAMPLE),
        audienceLabel,
        audience: mode === 'teachers' ? 'teachers' : 'students',
        alreadyBooked,
        bcc,
      });
    }

    // ============================================================
    // 5. Send via Resend (batch endpoint, chunks of 100)
    // ============================================================
    const fromEmail = body.from;
    const fromName  = body.fromName ?? 'Pathfinder Music Lessons';
    const subject   = body.subject;
    const bodyText  = body.bodyText;

    if (!fromEmail) return json(400, { error: 'Sender studio email is required.' });
    if (!subject || !bodyText) return json(400, { error: 'Subject and message are both required.' });

    // The footer used to hardcode both studios' postal addresses, so a
    // Ringwood email showed Kilsyth's address too, and vice versa —
    // and neither followed what's actually entered on the Studios page.
    // Resolved once here (same address for the whole batch, since a send
    // has exactly one sending studio) rather than baking studio text into
    // this file a second time. Best-effort: a lookup failure just omits
    // the address line rather than failing the whole send over a footer.
    let fromStudioAddress = null;
    try {
      const fromStudioRows = await get(`studios?email=eq.${encodeURIComponent(fromEmail)}&select=address`);
      fromStudioAddress = fromStudioRows?.[0]?.address ?? null;
    } catch (err) {
      console.error('[send-email] Could not resolve studio address for footer:', err.message);
    }

    // {{portal_link}} needs a Supabase Admin API call per recipient, so it's
    // only ever resolved when a message actually uses it — every other
    // notification (the vast majority) is unaffected and just as fast as
    // before. Only works for a student who already has a Portal login
    // (deliberately — see "Add login" on the Students page, which asks an
    // admin to pick a unique sign-in address by hand rather than guessing
    // one; this function does not attempt to create accounts). A student
    // with no login yet is left out of the send entirely rather than
    // mailing them a broken link, and reported back so an admin can follow
    // up individually after using Add Login.
    const needsPortalLink =
      /\{\{\s*portal_link\s*\}\}/.test(subject ?? '') ||
      /\{\{\s*portal_link\s*\}\}/.test(bodyText ?? '');

    const portalLinkByStudent = {};
    const noPortalLink = [];

    if (mode === 'teachers' && needsPortalLink) {
      return json(400, { error: '{{portal_link}} is only available when writing to students.' });
    }

    if (needsPortalLink) {
      const studentById = {};
      students.forEach(s => { studentById[s.id] = s; });

      await mapLimit(recipients, 15, async (r) => {
        const s          = studentById[r.studentId];
        const loginEmail = s?.user_id ? emailById[s.user_id] : null;
        if (!loginEmail) { noPortalLink.push(r.name); return; }
        const link = await generatePortalLink(SUPABASE_URL, SUPABASE_SERVICE_KEY, loginEmail);
        if (link) portalLinkByStudent[r.studentId] = link;
        else noPortalLink.push(r.name);
      });
    }

    const sendableRecipients = needsPortalLink
      ? recipients.filter(r => portalLinkByStudent[r.studentId])
      : recipients;

    const messages = sendableRecipients.map(r => {
      const vars = {
        student_name: r.name,
        first_name:   r.firstName,
        instrument:   lessonContext?.instrument   ?? '',
        teacher_name: lessonContext?.teacher_name ?? '',
        lesson_time:  lessonContext?.lesson_time  ?? '',
        lesson_day:     lessonContext?.lesson_day     ?? '',
        lesson_weekday: lessonContext?.lesson_weekday ?? '',
        studio:       lessonContext?.studio       ?? '',
        zoom_link:    lessonContext?.zoomLink     ?? '',
        portal_link:  portalLinkByStudent[r.studentId] ?? '',
      };
      const filledSubject = fill(subject,  vars);
      const filledBody    = fill(bodyText, vars);
      const msg = {
        from:     `${fromName} <${fromEmail}>`,
        to:       r.addresses,
        reply_to: fromEmail,
        subject:  filledSubject,
        html:     emailTemplate(filledBody, fromEmail, fromStudioAddress),
      };
      // BCC the studio only on single-recipient sends. For bulk sends
      // one summary email is sent instead — 500 BCC copies would bury
      // the studio inbox and nobody would read them.
      if (bcc && sendableRecipients.length === 1) msg.bcc = [bcc];
      return msg;
    });

    let sent = 0;
    const failures = [];
    for (let i = 0; i < messages.length; i += 100) {
      const chunk = messages.slice(i, i + 100);
      const r = await fetch(RESEND_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type':  'application/json',
          'Authorization': `Bearer ${RESEND_API_KEY}`,
        },
        body: JSON.stringify(chunk),
      });
      if (r.ok) {
        sent += chunk.length;
        try {
          const okBody = await r.json();
          (okBody?.data ?? []).forEach((item, idx) => {
            const rec = sendableRecipients[i + idx];
            if (rec && item?.id) rec.resendId = item.id;
          });
        } catch (_) { /* IDs are a nice-to-have, never fail the send */ }
      } else {
        const body = await r.text();
        console.error('[send-email] Resend rejected a batch:', r.status, body);
        failures.push(`${r.status}: ${body}`);
      }
    }

    // ============================================================
    // 5b. Bulk send: one summary to the studio instead of N BCCs
    // ============================================================
    const noun = mode === 'teachers' ? 'teacher' : 'student';
    let summarySent  = false;
    let summaryError = null; // null = no summary was expected this send
    if (bcc && sendableRecipients.length > 1 && sent > 0) {
      try {
        const sr = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Content-Type':  'application/json',
            'Authorization': `Bearer ${RESEND_API_KEY}`,
          },
          body: JSON.stringify({
            from:     `${fromName} <${fromEmail}>`,
            to:       [bcc],
            reply_to: fromEmail,
            subject:  `Sent to ${sent} ${noun}${sent !== 1 ? 's' : ''}: ${subject}`,
            html:     summaryTemplate({
              subject, bodyText, fromEmail,
              recipients: sendableRecipients, sent,
              unreachable, invalidAddresses, noPortalLink,
              mode, spec: body, audienceLabel, noun,
            }),
          }),
        });
        summarySent = sr.ok;
        if (!sr.ok) {
          summaryError = `${sr.status}: ${await sr.text()}`;
          console.error('[send-email] Summary email failed:', summaryError);
        }
      } catch (err) {
        summaryError = err.message;
        console.error('[send-email] Summary email error:', err.message);
      }
    }

    // ============================================================
    // 6. Log the send (best effort — never blocks the response)
    // ============================================================
    try {
      await fetch(rest('email_log'), {
        method: 'POST',
        headers: { ...sb, Prefer: 'return=minimal' },
        body: JSON.stringify({
          sent_by:         body.sentBy ?? null,
          subject,
          body:            bodyText,
          recipient_mode:  mode,
          recipient_count: sent,
          recipients:      sendableRecipients.map(r => ({
                             name:      r.name,
                             addresses: r.addresses,
                             resend_id: r.resendId ?? null,
                           })),
          bcc,
          status:          failures.length ? 'partial' : 'sent',
          error:           failures.length ? failures.join(' | ').slice(0, 2000) : null,
          summary_sent:    (bcc && sendableRecipients.length > 1 && sent > 0) ? summarySent : null,
          summary_error:   summaryError ? summaryError.slice(0, 2000) : null,
        }),
      });
    } catch (_) { /* logging must never break the send */ }

    if (failures.length && sent === 0) {
      return json(502, {
        error: 'Resend rejected the send: ' + String(failures[0]).slice(0, 300),
        detail: failures[0],
      });
    }

    return json(200, {
      sent,
      total:          recipients.length,
      unreachable:    unreachable.length,
      audience:       mode === 'teachers' ? 'teachers' : 'students',
      skippedNoLogin: noPortalLink.length,
      skippedNoLoginNames: noPortalLink,
      summarySent,
      bcc,
      partial:     failures.length > 0,
      detail:      failures.length ? failures[0] : undefined,
    });

    // ---- helpers that need `get` in scope ----
    // Students who still have a lesson to come, from today (Melbourne date):
    //   * a lesson series (matching lessonFilter) counts if it has a
    //     non-cancelled occurrence dated today or later — its PERMANENT
    //     roster is used;
    //   * a guest added to ONE specific occurrence counts if that occurrence
    //     is upcoming and occOk({date, lessons:{studio_id, teacher_id}}) agrees.
    // Both reads page past PostgREST's 1000-row cap.
    async function upcomingStudents(lessonFilter, occOk) {
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' });
      const lessons = await getAll(
        `lessons?${lessonFilter}&status=eq.active` +
        `&select=id,lesson_occurrences!inner(id)` +
        `&lesson_occurrences.date=gte.${today}&lesson_occurrences.status=neq.cancelled&lesson_occurrences.limit=1` +
        `&order=id`);
      const ids = [];
      for (let i = 0; i < lessons.length; i += 80) {
        const list = lessons.slice(i, i + 80).map(l => `"${l.id}"`).join(',');
        const rows = await getAll(`lesson_students?lesson_id=in.(${list})&added_for_occurrence_id=is.null&select=student_id&order=id`);
        rows.forEach(r => ids.push(r.student_id));
      }
      const guests = await getAll(`lesson_students?added_for_occurrence_id=not.is.null&select=student_id,added_for_occurrence_id&order=id`);
      if (guests.length) {
        const occIds = [...new Set(guests.map(g => g.added_for_occurrence_id))];
        const keep = new Set();
        for (let i = 0; i < occIds.length; i += 80) {
          const list = occIds.slice(i, i + 80).map(x => `"${x}"`).join(',');
          const occs = await get(
            `lesson_occurrences?id=in.(${list})&date=gte.${today}&status=neq.cancelled&select=id,date,lessons(studio_id,teacher_id)`);
          occs.forEach(o => { if (occOk(o)) keep.add(o.id); });
        }
        guests.forEach(g => { if (keep.has(g.added_for_occurrence_id)) ids.push(g.student_id); });
      }
      return ids;
    }

    // Who is in THESE specific occurrences: the series' permanent roster plus
    // guests added for these occurrences only. (A guest added to some OTHER
    // date of the same series is not in this lesson and is left out.)
    async function studentsForOccurrences(occs) {
      if (!occs || occs.length === 0) return [];
      const ids = [];
      const lessonIds = [...new Set(occs.map(o => o.lesson_id))];
      for (let i = 0; i < lessonIds.length; i += 80) {
        const list = lessonIds.slice(i, i + 80).map(x => `"${x}"`).join(',');
        const rows = await getAll(`lesson_students?lesson_id=in.(${list})&added_for_occurrence_id=is.null&select=student_id&order=id`);
        rows.forEach(r => ids.push(r.student_id));
      }
      const occIds = [...new Set(occs.map(o => o.id))];
      for (let i = 0; i < occIds.length; i += 80) {
        const list = occIds.slice(i, i + 80).map(x => `"${x}"`).join(',');
        const rows = await getAll(`lesson_students?added_for_occurrence_id=in.(${list})&select=student_id&order=id`);
        rows.forEach(r => ids.push(r.student_id));
      }
      return ids;
    }

    // Human-readable "who this went to" for the studio summary email —
    // resolved once here rather than leaving the summary showing a raw
    // teacher/studio UUID, which would be useless as a record.
    async function teacherLabel(teacherId) {
      if (!teacherId) return 'Selected teacher';
      const t = await get(`teachers?id=eq.${teacherId}&select=user_id`);
      const uid = t?.[0]?.user_id;
      if (!uid) return 'Selected teacher';
      const p = await get(`profiles?id=eq.${uid}&select=first_name,last_name`);
      const name = `${p?.[0]?.first_name ?? ''} ${p?.[0]?.last_name ?? ''}`.trim();
      return name ? `${name}'s students` : 'Selected teacher';
    }

    async function studioNamesLabel(ids) {
      if (!ids?.length) return 'Selected studios';
      const list = ids.map(i => `"${i}"`).join(',');
      const rows = await get(`studios?id=in.(${list})&select=name`);
      const names = rows.map(r => r.name).filter(Boolean);
      return names.length ? names.join(', ') : 'Selected studios';
    }

  } catch (err) {
    return json(500, { error: err.message });
  }
};

// ============================================================
// HELPERS
// ============================================================
function json(statusCode, obj) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(obj),
  };
}

// Studio-facing "record" email for a bulk send — one summary instead of
// one BCC per student (500 BCCs would bury the studio inbox; see README
// "Bulk sends get one studio summary, not one BCC per student"). Reuses
// the same visual shell as emailTemplate() but the content is a record
// of what went out — subject, message, audience and full recipient list —
// not the message itself re-sent.
//
// This function was called (5b, above) but never actually defined here
// until Sep 2026 — a ReferenceError thrown while building the summary
// request, before fetch() ever ran, so the summary silently never
// reached Resend at all (never even showed as a failed attempt on the
// Resend dashboard) while the student batch, using emailTemplate(),
// sent fine. Caught via email_log.summary_error / a studio reporting no
// summary ever arrived despite the "sent successfully" toast.
function summaryTemplate({ subject, bodyText, fromEmail, recipients, sent, unreachable, invalidAddresses, noPortalLink, mode, spec, audienceLabel, noun }) {
  const rows = (recipients ?? []).map(r =>
    `<tr>
       <td style="padding:6px 10px;border-bottom:1px solid #eee;font-size:13px;">${escapeHtml(r.name)}</td>
       <td style="padding:6px 10px;border-bottom:1px solid #eee;font-size:13px;color:#555;">${escapeHtml(r.addresses.join(', '))}</td>
     </tr>`
  ).join('');

  const skippedBlock = ((unreachable?.length ?? 0) || (invalidAddresses?.length ?? 0) || (noPortalLink?.length ?? 0))
    ? `<div style="margin:0 0 16px;padding:12px 14px;background:#fef3c7;border:1px solid #fcd34d;
        border-radius:4px;font-size:13px;color:#92400e;line-height:1.6;">
        ${unreachable?.length ? `<div><strong>${unreachable.length}</strong> skipped — no email on file: ${escapeHtml(unreachable.join(', '))}</div>` : ''}
        ${invalidAddresses?.length ? `<div style="margin-top:${unreachable?.length ? '6px' : '0'};"><strong>${invalidAddresses.length}</strong> skipped — invalid address: ${escapeHtml(invalidAddresses.join('; '))}</div>` : ''}
        ${noPortalLink?.length ? `<div style="margin-top:${(unreachable?.length || invalidAddresses?.length) ? '6px' : '0'};"><strong>${noPortalLink.length}</strong> skipped — no Portal login yet (use "Add login" on Students, then message them individually): ${escapeHtml(noPortalLink.join(', '))}</div>` : ''}
      </div>`
    : '';

  const label = (t) => `<p style="margin:0 0 4px;font-size:12px;font-weight:bold;letter-spacing:0.08em;text-transform:uppercase;color:#E8491E;">${t}</p>`;

  return `<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#f5f5f7;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f7;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
             style="max-width:560px;background:#ffffff;border-radius:8px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;">
        <tr><td style="background:#1c1c1e;padding:18px 24px;border-bottom:3px solid #E8491E;">
          <div style="color:#E8491E;font-size:11px;letter-spacing:0.12em;text-transform:uppercase;font-weight:bold;">
            Pathfinder Music Lessons — send record
          </div>
        </td></tr>
        <tr><td style="padding:24px;color:#1c1c1e;font-size:15px;line-height:1.6;">
          ${label('Sent to')}
          <p style="margin:0 0 16px;font-weight:bold;">${sent} ${noun ?? 'student'}${sent !== 1 ? 's' : ''} — ${escapeHtml(audienceLabel ?? mode ?? '')}</p>

          ${label('Subject')}
          <p style="margin:0 0 16px;">${escapeHtml(subject ?? '')}</p>

          ${label('Message')}
          <div style="margin:0 0 16px;padding:12px 14px;background:#f5f5f7;border-radius:4px;white-space:pre-wrap;font-size:14px;">${escapeHtml(bodyText ?? '')}</div>

          ${skippedBlock}

          ${label(`Recipients (${recipients?.length ?? 0})`)}
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
            ${rows}
          </table>
        </td></tr>
        <tr><td style="padding:16px 24px;border-top:1px solid #eeeeee;color:#999999;font-size:12px;line-height:1.6;">
          Pathfinder Music Lessons · <a href="mailto:${fromEmail}" style="color:#E8491E;text-decoration:none;">${fromEmail}</a><br>
          Automated record of a bulk notification sent via the Student Portal — not a message to act on.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

// Generates a one-time "sign in and set your password" link for an
// EXISTING auth user, via Supabase's admin generate_link endpoint. This is
// deliberately not /auth/v1/recover (used by login.html's self-service
// "Forgot password?") — recover sends Supabase's own bare, unbranded email
// immediately and gives back nothing for us to reuse; generate_link just
// returns a URL, sends nothing itself, and lets that URL travel inside our
// own Resend-sent, branded email instead. Same redirect_to gotcha as
// /recover bit us before (silently ignored unless it's a query param), so
// it's passed both as a query param and in the body here defensively.
// Returns null (never throws) on any failure — a bad link for one
// recipient must never take down the rest of a bulk send.
async function generatePortalLink(SUPABASE_URL, SUPABASE_SERVICE_KEY, email) {
  const redirectTo = 'https://www.pathfindermusiclessons.com.au/portal/change-password.html';
  try {
    const res = await fetch(
      `${SUPABASE_URL}/auth/v1/admin/generate_link?redirect_to=${encodeURIComponent(redirectTo)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type':  'application/json',
          'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
          'apikey':        SUPABASE_SERVICE_KEY,
        },
        body: JSON.stringify({ type: 'recovery', email, redirect_to: redirectTo }),
      }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error('[send-email] generate_link failed for', email, res.status, JSON.stringify(data));
      return null;
    }
    return data.action_link ?? data.properties?.action_link ?? null;
  } catch (err) {
    console.error('[send-email] generate_link error for', email, err.message);
    return null;
  }
}

// Runs `fn` over `items` with at most `limit` in flight at once. Used only
// for portal-link lookups — one Supabase Admin API call per recipient,
// which for "all active students" can mean hundreds of calls; sequential
// would risk the function's execution time limit, unbounded-parallel would
// risk hammering the Admin API, so this caps concurrency instead.
async function mapLimit(items, limit, fn) {
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// Replace {{placeholder}} tokens
function fill(text, vars) {
  return String(text).replace(/\{\{\s*(\w+)\s*\}\}/g, (m, key) =>
    vars[key] !== undefined && vars[key] !== '' ? vars[key] : m
  );
}

// Conservative check — enough to catch the malformed addresses that
// would cause Resend to reject an entire batch.
function isValidEmail(addr) {
  const s = String(addr ?? '').trim();
  if (!s || s.length > 254 || /\s/.test(s)) return false;
  return /^[^@]+@[^@.]+(\.[^@.]+)+$/.test(s);
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Plain text → branded HTML email.
// A paragraph wrapped entirely in **double asterisks** becomes a
// highlighted callout block; **bold** works inline elsewhere; a
// [label](url) works inline anywhere, same syntax as markdown links; a
// paragraph where every line starts with "- " becomes a real bullet list
// (each line may itself contain a [label](url)).
//
// `studioAddress` is the sending studio's own postal address, resolved
// by the caller from the `studios` table — the same field admins edit on
// the Studios page. It used to be a hardcoded line naming both studios'
// addresses regardless of which one actually sent the email. When no
// address is on file for this studio, the line is left out rather than
// printed blank.
function emailTemplate(bodyText, studioEmail, studioAddress) {
  const inlineBold = (s) => s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  const inlineLink = (s) => s.replace(/\[([^\]]+)\]\(([^)]+)\)/g,
    '<a href="$2" style="color:#E8491E;text-decoration:none;">$1</a>');
  const formatInline = (s) => inlineBold(inlineLink(s));

  const isBulletBlock = (t) => {
    const lines = t.split('\n').map(l => l.trim()).filter(Boolean);
    return lines.length > 0 && lines.every(l => l.startsWith('- '));
  };

  const para = (p) => {
    const t = p.trim();
    // A paragraph of only dashes is a section break
    if (/^-{3,}$/.test(t)) {
      return '<div style="border-top:1px solid #e5e5e5;margin:22px 0 18px;"></div>';
    }
    // A paragraph where every line is "- something" is a bullet list
    if (isBulletBlock(t)) {
      const items = t.split('\n').map(l => l.trim()).filter(Boolean);
      return `<ul style="margin:0 0 14px;padding-left:20px;">` +
        items.map(l => `<li style="margin:0 0 6px;line-height:1.5;">${formatInline(l.slice(2))}</li>`).join('') +
        `</ul>`;
    }
    // A short ALL-CAPS line is a heading
    if (/^[A-Z][A-Z0-9 &'’,.\-\/]{2,40}$/.test(t) && !t.includes('\n')) {
      return `<p style="margin:0 0 10px;font-size:12px;font-weight:bold;letter-spacing:0.08em;
              text-transform:uppercase;color:#E8491E;">${t}</p>`;
    }
    return `<p style="margin:0 0 14px;">${formatInline(t.replace(/\n/g, '<br>'))}</p>`;
  };

  const callout = (inner) =>
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px;">
      <tr>
        <td style="width:4px;background:#E8491E;border-radius:2px 0 0 2px;">&nbsp;</td>
        <td style="background:#f5f5f7;padding:14px 16px;border-radius:0 2px 2px 0;font-size:15px;line-height:1.6;color:#1c1c1e;">
          ${inner.split(/\n\s*\n/).map(b =>
            `<div style="margin:0 0 10px;">${formatInline(b.trim().replace(/\n/g, '<br>'))}</div>`
          ).join('')}
        </td>
      </tr>
    </table>`;

  // A callout may span blank lines, so it is extracted from the whole
  // body before paragraphs are split. Matching per paragraph meant a
  // multi-paragraph block never matched and its asterisks showed
  // through literally.
  const src = escapeHtml(bodyText);
  let html = '';
  let last = 0;
  const re = /\*\*([\s\S]+?)\*\*(?=\s*(?:\n\s*\n|$))/g;
  let m;

  while ((m = re.exec(src)) !== null) {
    // Only treat it as a block when it starts its own paragraph —
    // otherwise **bold** mid-sentence would be swallowed.
    const before = src.slice(last, m.index);
    const startsBlock = /(^|\n\s*\n)\s*$/.test(before);
    if (!startsBlock) continue;

    before.split(/\n\s*\n/).filter(p => p.trim()).forEach(p => { html += para(p); });
    html += callout(m[1]);
    last = m.index + m[0].length;
  }

  src.slice(last).split(/\n\s*\n/).filter(p => p.trim()).forEach(p => { html += para(p); });

  return `<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#f5f5f7;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f7;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
             style="max-width:560px;background:#ffffff;border-radius:8px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;">
        <tr><td style="background:#1c1c1e;padding:18px 24px;border-bottom:3px solid #E8491E;">
          <div style="color:#E8491E;font-size:11px;letter-spacing:0.12em;text-transform:uppercase;font-weight:bold;">
            Pathfinder Music Lessons
          </div>
        </td></tr>
        <tr><td style="padding:24px;color:#1c1c1e;font-size:15px;line-height:1.65;">
          ${html}
        </td></tr>
        <tr><td style="padding:16px 24px;border-top:1px solid #eeeeee;color:#999999;font-size:12px;line-height:1.6;">
          Pathfinder Music Lessons · <a href="mailto:${studioEmail}" style="color:#E8491E;text-decoration:none;">${studioEmail}</a><br>
          ${studioAddress ? `${escapeHtml(studioAddress)}<br>` : ''}
          <a href="https://www.pathfindermusiclessons.com.au" style="color:#999999;">pathfindermusiclessons.com.au</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

function formatTime(timeStr) {
  if (!timeStr) return '';
  const [h, m] = timeStr.split(':').map(Number);
  const ampm = h >= 12 ? 'PM' : 'AM';
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${ampm}`;
}

// Weekday name only, e.g. "Thursday" — used for recurring wording
function formatWeekday(dateStr) {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.slice(0, 10).split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-AU', { weekday: 'long' });
}

function formatDateLong(dateStr) {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.slice(0, 10).split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString('en-AU', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  });
}
