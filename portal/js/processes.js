// ============================================================
// PATHFINDER PORTAL — enrolment processes
//
// Three fixed checklists. Shared by tasks.html (which starts a
// process on conversion) and students.html (which works through it).
//
// auto_key names a check the portal runs itself. Those items are
// evaluated LIVE, not stored — "added a trial lesson" only becomes
// true after the process has started.
// ============================================================

const PROCESS_DEFS = {
  trial_confirmation: {
    label: 'Trial confirmation',
    items: [
      { label: 'Trial student added to the Portal',   auto: 'status_trial'  },
      { label: 'Trial lesson added to the Portal',    auto: 'lesson_exists' },
      { label: 'Confirmation email sent to the student', auto: 'email_sent', email: 'trial' },
      { label: 'Xero invoice created for the trial',  auto: null, deferrable: true },
      { label: 'Trial announced to internal staff',   auto: null },
    ],
  },
  ongoing_enrolment: {
    label: 'Ongoing enrolment',
    items: [
      { label: 'Active student added to the Portal',  auto: 'status_active' },
      { label: 'Lesson series added to the Portal',   auto: 'series_exists' },
      { label: 'Confirmation email sent to the student', auto: 'email_sent', email: 'enrolment' },
      { label: 'Repeating invoices created in Xero',  auto: null, deferrable: true },
      { label: 'Recurring payments created in eWay',  auto: null, deferrable: true },
      { label: 'Enrolment announced to internal staff', auto: null },
    ],
  },
  end_enrolment: {
    label: 'End enrolment',
    items: [
      { label: 'Cancellation policies explained',     auto: null },
      { label: 'End date set for lessons',            auto: 'lessons_ended' },
      { label: 'Invoices deleted in Xero',            auto: null, deferrable: true },
      { label: 'End date set for payments in eWay',   auto: null, deferrable: true },
      { label: 'Unenrolment announced to internal staff', auto: null },
    ],
  },
};

// Create a process and its items. Labels are copied in, so changing a
// checklist later leaves completed processes as they were.
async function startProcess(studentId, type, createdBy, opts = {}) {
  const def = PROCESS_DEFS[type];
  if (!def) throw new Error('Unknown process type: ' + type);

  const { data: stu } = await db.from('students')
    .select('status').eq('id', studentId).maybeSingle();
  const wasAlreadyEnrolled = stu?.status === 'active';

  // Booking a trial or enrolling brings a prospective, lapsed or former
  // student back into the fold. An existing active student stays active
  // — a second instrument doesn't demote them to a trial.
  if (type === 'trial_confirmation' && !wasAlreadyEnrolled && stu?.status !== 'trial') {
    await db.from('students').update({ status: 'trial' }).eq('id', studentId);
  }
  if (type === 'ongoing_enrolment' && stu?.status !== 'active') {
    await db.from('students').update({ status: 'active' }).eq('id', studentId);
  }

  const { data: proc, error } = await db.from('student_processes')
    .insert({ student_id: studentId, process_type: type, started_by: createdBy })
    .select('id,started_at').single();
  if (error) throw new Error(error.message);

  // Drop the "student added" step when they are already enrolled —
  // it would never tick and only makes the checklist look stuck.
  const items = def.items.filter(it =>
    !(wasAlreadyEnrolled && type === 'trial_confirmation' && it.auto === 'status_trial'));

  const rows = items.map((it, i) => ({
    process_id: proc.id, item_order: i,
    label: it.label, auto_key: it.auto,
    can_defer: !!it.deferrable,
  }));
  const { error: iErr } = await db.from('process_items').insert(rows);
  if (iErr) throw new Error(iErr.message);

  // Each process brings its own follow-up work, dated from the lessons
  try { await createProcessTasks(studentId, type, createdBy, proc.started_at); }
  catch (err) { console.error('[processes] task creation failed', err); }

  // The farewell goes out as soon as leaving is confirmed. With a last
  // lesson date (opts.lastLessonDate, asked for by the caller — see
  // askLastLessonDate) it also names that last lesson, and the lessons
  // after that date are ended at the same moment, so the "End date set
  // for lessons" step ticks and the student keeps attending until then.
  if (type === 'end_enrolment') {
    let lastLessons = [];
    if (opts.lastLessonDate) {
      try { lastLessons = await describeLastLessons(studentId, opts.lastLessonDate); }
      catch (err) { console.error('[processes] could not work out the last lesson', err); }
    }
    try { await sendFarewellEmail(studentId, createdBy, lastLessons); }
    catch (err) { console.error('[processes] farewell failed', err); }
    if (opts.lastLessonDate) {
      try { await endLessonsOnDate(studentId, opts.lastLessonDate, createdBy); }
      catch (err) {
        console.error('[processes] could not end the lessons', err);
        showToast('The farewell was sent, but the lessons could not be ended: ' + err.message +
                  ' — use "End date set for lessons" on the checklist.', 'warning');
      }
    }
  }

  return proc.id;
}

// Evaluate the portal-verifiable items for one student.
// Returns { status_trial: bool, status_active: bool, ... }
// `since` is when the process began. Lessons that already existed are
// not evidence that this checklist's step was done — an active student
// trying a second instrument already has lessons.
async function evaluateAutoChecks(studentId, since = null) {
  const [{ data: stu }, { data: ls }] = await Promise.all([
    db.from('students').select('status').eq('id', studentId).maybeSingle(),
    db.from('lesson_students').select('lesson_id').eq('student_id', studentId),
  ]);

  const lessonIds = (ls ?? []).map(r => r.lesson_id);
  let anyActive = false, anySeries = false;
  let anyLesson = false;

  if (lessonIds.length) {
    let q = db.from('lessons').select('id,status,created_at').in('id', lessonIds);
    if (since) q = q.gte('created_at', since);
    const { data: lessons } = await q;

    const active = (lessons ?? []).filter(l => l.status === 'active');
    anyActive = active.length > 0;
    anyLesson = (lessons ?? []).length > 0;

    // A trial is a single occurrence; a series recurs. That is the
    // difference that matters — an ongoing series is usually a
    // different day and time, and often a different teacher.
    for (const l of active) {
      const { count } = await db.from('lesson_occurrences')
        .select('id', { count: 'exact', head: true }).eq('lesson_id', l.id);
      if ((count ?? 0) > 1) { anySeries = true; break; }
    }
  }

  // "Ended" is about every lesson, not just new ones
  let allEnded = false;
  if (lessonIds.length) {
    const { data: allLessons } = await db.from('lessons')
      .select('status').in('id', lessonIds);
    allEnded = (allLessons ?? []).length > 0
      && !(allLessons ?? []).some(l => l.status === 'active');
  }

  return {
    status_trial:  stu?.status === 'trial',
    status_active: stu?.status === 'active',
    lesson_exists: anyLesson,
    series_exists: anySeries,
    lessons_ended: allEnded,
  };
}

// ------------------------------------------------------------
// Reading lots of rows from Supabase safely.
//
// A request returns at most 1000 rows and silently drops the rest, and a
// long .in() list can overflow the URL limit. These two helpers are the
// way to read "everything for this list of ids":
//   dbFetchPaged(build)        build() returns a fresh query (with a
//                              stable .order()); pages with .range().
//   dbFetchByIds(ids, build)   splits ids into chunks of 80, runs the
//                              chunks IN PARALLEL, pages each chunk, and
//                              returns one flat array. build(chunk) returns
//                              the query, e.g.
//                              c => db.from('t').select('*').in('x', c).order('id')
// Both throw on a Supabase error rather than returning partial data.
// ------------------------------------------------------------
const DB_ID_CHUNK = 80, DB_PAGE = 1000;
async function dbFetchPaged(build) {
  const rows = [];
  for (let from = 0; ; from += DB_PAGE) {
    const { data, error } = await build().range(from, from + DB_PAGE - 1);
    if (error) throw error;
    rows.push(...(data ?? []));
    if ((data ?? []).length < DB_PAGE) break;
  }
  return rows;
}
async function dbFetchByIds(ids, build) {
  const list = [...new Set((ids ?? []).filter(x => x != null))];
  const chunks = [];
  for (let i = 0; i < list.length; i += DB_ID_CHUNK) chunks.push(list.slice(i, i + DB_ID_CHUNK));
  const parts = await Promise.all(chunks.map(c => dbFetchPaged(() => build(c))));
  return parts.flat();
}

// Same exact per-student result as calling evaluateAutoChecks() once for
// every student in the list, but from a small constant number of
// queries instead of ~4 sequential round trips PER STUDENT. That was
// fine when only a handful of students had ever gone through a process,
// but once a studio built up a few hundred with process history,
// students.html's load — one evaluateAutoChecks() call per student, all
// fired at once via Promise.all — meant hundreds of students each
// waiting on their own little chain of DB round trips, and the browser
// only runs so many requests at a time, so most of them just queued up
// (reported as "Students takes ages to load" 28 Sep 2026).
//
// `requests` is [{ studentId, since }] — since is that student's own
// process start date, exactly as evaluateAutoChecks(id, since) takes it.
async function evaluateAutoChecksBulk(requests) {
  const out = {};
  if (!requests?.length) return out;

  const studentIds  = requests.map(r => r.studentId);
  const sinceById    = {};
  requests.forEach(r => { sinceById[r.studentId] = r.since; });

  // Supabase answers at most 1000 rows per request and silently drops the
  // rest, and a long .in() list can overflow the URL. Both used to hit
  // this function once the studio had enough students and lessons — the
  // newest rows were the ones lost, so a student enrolled a few weeks ago
  // never got "Lesson series added" ticked (13 Oct 2026). So: ask in
  // small chunks of ids, and page each chunk (dbFetchByIds, above).
  const fetchByIds = dbFetchByIds;

  const [students, lsRows] = await Promise.all([
    fetchByIds(studentIds, c => db.from('students').select('id,status').in('id', c).order('id')),
    fetchByIds(studentIds, c => db.from('lesson_students').select('id,student_id,lesson_id').in('student_id', c).order('id')),
  ]);

  const statusById = {};
  students.forEach(s => { statusById[s.id] = s.status; });

  // Every lesson any of these students is on, fetched once — this
  // covers both the "since" check (recently added) and the "ended"
  // check (every lesson, regardless of when), which evaluateAutoChecks()
  // ran as two separate per-student queries. Filtering by since happens
  // in JS below instead of in the query, which is the same result.
  const lessonIdsByStudent = {};
  const allLessonIds = new Set();
  lsRows.forEach(r => {
    (lessonIdsByStudent[r.student_id] ??= []).push(r.lesson_id);
    allLessonIds.add(r.lesson_id);
  });
  const lessonIdList = [...allLessonIds];

  const lessonRows = await fetchByIds(lessonIdList, c =>
    db.from('lessons').select('id,status,created_at,recurrence_type,recurrence_count').in('id', c).order('id'));

  const lessonById = {};
  lessonRows.forEach(l => { lessonById[l.id] = l; });

  // "Is this a series?" = more than one occurrence, any status (the
  // original per-lesson head-count counted cancelled ones too). Rather
  // than download every occurrence row of every lesson, use how the
  // lesson was set up: an indefinite lesson always generates many, and
  // an "N occurrences" lesson has exactly N. Only date-range lessons (or
  // old rows without a type) need a real count, and that is a cheap
  // head-count — no rows come back — remembered per lesson.
  const countCache = {};
  const isSeries = async (l) => {
    if (l.recurrence_type === 'indefinite') return true;
    if (l.recurrence_type === 'occurrences' && l.recurrence_count != null) return l.recurrence_count > 1;
    if (!(l.id in countCache)) {
      const { count } = await db.from('lesson_occurrences')
        .select('id', { count: 'exact', head: true }).eq('lesson_id', l.id);
      countCache[l.id] = count ?? 0;
    }
    return countCache[l.id] > 1;
  };

  // Work out which lessons actually need the answer (active and recent
  // enough for at least one student asking), then resolve them together.
  const seriesById = {};
  const needed = new Map();
  studentIds.forEach(studentId => {
    const sinceMs = sinceById[studentId] ? new Date(sinceById[studentId]).getTime() : null;
    (lessonIdsByStudent[studentId] ?? []).forEach(id => {
      const l = lessonById[id];
      if (l && l.status === 'active' && (!sinceMs || new Date(l.created_at).getTime() >= sinceMs)) needed.set(id, l);
    });
  });
  await Promise.all([...needed.values()].map(async l => { seriesById[l.id] = await isSeries(l); }));

  studentIds.forEach(studentId => {
    const since      = sinceById[studentId];
    const sinceMs    = since ? new Date(since).getTime() : null;
    const lessonIds  = lessonIdsByStudent[studentId] ?? [];
    const allLessons = lessonIds.map(id => lessonById[id]).filter(Boolean);

    let anyActive = false, anySeries = false, anyLesson = false, allEnded = false;

    if (lessonIds.length) {
      const recentLessons = sinceMs
        ? allLessons.filter(l => new Date(l.created_at).getTime() >= sinceMs)
        : allLessons;

      const active = recentLessons.filter(l => l.status === 'active');
      anyActive = active.length > 0;
      anyLesson = recentLessons.length > 0;
      anySeries = active.some(l => seriesById[l.id]);

      allEnded = allLessons.length > 0 && !allLessons.some(l => l.status === 'active');
    }

    out[studentId] = {
      status_trial:  statusById[studentId] === 'trial',
      status_active: statusById[studentId] === 'active',
      lesson_exists: anyLesson,
      series_exists: anySeries,
      lessons_ended: allEnded,
    };
  });

  return out;
}

// An item counts as done when an admin ticked it, or when the portal
// can verify it. Blocked items are neither.
function itemIsDone(item, checks) {
  // The email item records its own state — it either went or it didn't
  if (item.auto_key === 'email_sent') return !!item.sent_at;
  if (item.auto_key) return !!checks[item.auto_key];
  // An item deferred to a task is done when that task is done
  if (item.blocked_task_id) {
    return item.is_done || !!checks._blockedDone?.[item.blocked_task_id];
  }
  return item.is_done;
}

// Which of the tasks standing in for blocked items have been completed
async function blockedTaskStatuses(items) {
  const ids = items.map(i => i.blocked_task_id).filter(Boolean);
  if (!ids.length) return {};
  const { data } = await db.from('tasks').select('id,status').in('id', ids);
  const out = {};
  (data ?? []).forEach(t => { out[t.id] = t.status === 'done'; });
  return out;
}

function processProgress(items, checks) {
  const done    = items.filter(i => itemIsDone(i, checks)).length;
  const blocked = items.filter(i => i.blocked_task_id && !itemIsDone(i, checks)).length;
  return { done, blocked, total: items.length, complete: done === items.length };
}


// ============================================================
// CONFIRMATION EMAILS
//
// Fixed welcome and policy text, with the lesson details generated
// from what is actually booked. Sent when the lesson is added,
// because that is when the details come into existence — not at
// conversion, when there is nothing to tell them yet.
//
// Idempotent: process_items.sent_at is the guard, so calling this
// twice cannot send twice.
// ============================================================

// ------------------------------------------------------------
// Email content
//
// Taken from the templates Pathfinder already sends, so the wording,
// tone and — importantly — the policies match what students are
// actually told. Earlier drafted text had two of these wrong.
// ------------------------------------------------------------

const PAYMENT_URL = 'https://www.pathfindermusiclessons.com.au/payments';
const STUDENT_GUIDE_URL = 'https://www.pathfindermusiclessons.com.au/portal/manuals/student-guide.html';

const SIGNATURE =
  'Talk to you soon!\n' +
  'The Pathfinder Team';

const POLICIES =
  '---\n\n' +
  'PATHFINDER MUSIC POLICIES\n\n' +

  '**How do payments work?**\n' +
  'After you have paid for your first lesson, we\'ll set up the recurring payment ' +
  'to process the day before your lesson each week. If ever you need to pause or ' +
  'stop lessons for a while, just give us 4 weeks notice and we\'ll stop payments ' +
  'and lessons after those 4 weeks.\n\n' +

  '**What do I do if I can\'t attend a lesson?**\n' +
  'Let us know via the Student Portal, email or phone 24 hours in advance. By ' +
  'default your teacher will record and send through a video lesson instead so you ' +
  'can practise at home. If you\'d prefer a makeup lesson, let us know and we\'ll try ' +
  'to accommodate if a suitable time is available within a week. Note that we can\'t ' +
  'pause payments week to week.\n\n' +

  '**What if I want to change times, days, teachers or instruments?**\n' +
  'No problem, just let us know and we\'ll do our best to accommodate you — so long ' +
  'as it\'s not too often, as routine and structure are important for learning music.\n\n' +

  '**What about school holidays or public holidays?**\n' +
  'We still run lessons through school holidays, but not on public holidays. If you ' +
  'can\'t attend over any school holidays, please give us 2 weeks notice. For public ' +
  'holidays, we\'ll organise makeup lessons when they come up on your lesson day.\n\n' +

  '**Will I (or my child) be filmed or photographed?**\n' +
  'We try to film and take photos at all performance days to share with friends and ' +
  'family, and sometimes in lessons too — typically with just first names if we want ' +
  'to praise a student on social media or in newsletters. If you\'d rather we didn\'t ' +
  '(or would like us to film more), just let us know.\n\n' +

  '**Anything else I should know?**\n' +
  'We\'re a small team of musicians who love passing on our love of music to others, ' +
  'and you\'re now part of that community. We\'ll probably make mistakes, but we\'re a ' +
  'friendly, honest and open bunch — so feel free to tell us when we\'re doing well, ' +
  'when we\'re not, any questions you have, whatever.';

async function buildLessonSummary(studentId, wantSeries = false, since = null, onlyLessonId = null) {
  const { data: ls } = await db.from('lesson_students')
    .select('lesson_id').eq('student_id', studentId);
  const ids = (ls ?? []).map(r => r.lesson_id);
  if (!ids.length) return null;

  let lq = db.from('lessons')
    .select('id,instrument,lesson_type,day_of_week,start_time,duration_mins,teacher_id,studio_id,status,created_at')
    .in('id', ids).eq('status','active');
  // Only lessons booked for this process — otherwise a student's
  // existing lesson would be described as their new one
  if (since) lq = lq.gte('created_at', since);
  // A trial booked on its own — describe exactly that lesson
  if (onlyLessonId) lq = lq.eq('id', onlyLessonId);
  const { data: lessons } = await lq;
  if (!lessons?.length) return null;

  // For an enrolment, pick the recurring series. The trial lesson is
  // still on file and would otherwise be described as their enrolment.
  let l = lessons[0];
  if (wantSeries) {
    let picked = null;
    for (const cand of lessons) {
      const { count } = await db.from('lesson_occurrences')
        .select('id', { count: 'exact', head: true }).eq('lesson_id', cand.id);
      if ((count ?? 0) > 1) { picked = cand; break; }
    }
    if (!picked) return null;          // no series yet — nothing to confirm
    l = picked;
  }

  const [{ data: t }, { data: st }, { data: occ }] = await Promise.all([
    db.from('teachers').select('user_id').eq('id', l.teacher_id).maybeSingle(),
    db.from('studios').select('name,email').eq('id', l.studio_id).maybeSingle(),
    db.from('lesson_occurrences').select('date')
      .eq('lesson_id', l.id).eq('status','scheduled')
      .order('date').limit(1),
  ]);

  let teacherName = '';
  if (t?.user_id) {
    const { data: p } = await db.from('profiles')
      .select('first_name,last_name').eq('id', t.user_id).maybeSingle();
    teacherName = `${p?.first_name ?? ''} ${p?.last_name ?? ''}`.trim();
  }

  const DAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
  const first = occ?.[0]?.date;

  return {
    instrument: l.instrument,
    type:       l.lesson_type === 'group' ? 'Group' : 'Private',
    teacher:    teacherName,
    studio:     st?.name  ?? '',
    studioEmail:st?.email ?? null,
    day:        DAYS[l.day_of_week],
    time:       formatTime(l.start_time),
    duration:   `${l.duration_mins} minutes`,
    firstDate:  first ? formatLongDate(parseLocalDate(first)) : null,
  };
}

// Makes sure an enrolling student has a real portal login before the
// confirmation email goes out, so it can carry a working {{portal_link}}
// (a one-time Supabase sign-in link, resolved at send time by
// send-email.js — see its own comments) instead of "you'll receive a
// link shortly". Returns true when a login exists either way: one just
// created here, or one already there (most often a sibling an admin has
// already linked to a shared family login by hand).
//
// Deliberately does NOT try to link siblings automatically. ~5% of
// students share one family login (auth.users.email must be unique), set
// up today by leaving every sibling but one's students.email blank — so
// most of the time there is simply no candidate address here and this
// returns false straight away. The rarer case is two siblings each
// entered through their own separate website enquiry, both naming the
// same parent email — the first to enrol gets the real login, and the
// second's attempt here hits Postgres's "already registered" the same
// way addLogin() would. That is the existing shared-login situation, not
// an error, and the admin already knows how to handle it by hand — this
// just leaves that student's record untouched and the email falls back
// to the generic wording, same as if this feature did not exist.
async function ensureLoginForEnrolment(studentId) {
  const { data: s } = await db.from('students')
    .select('user_id,email,parent_email').eq('id', studentId).maybeSingle();
  if (!s?.user_id) return false;

  // Already has a real login — nothing to do.
  try {
    const checkRes = await fetch('/.netlify/functions/create-user', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'get-email', userId: s.user_id }),
    });
    if (checkRes.ok) return true;
  } catch (_) { /* treat like "not found" and try to create one below */ }

  const candidate = (s.email || s.parent_email || '').trim();
  if (!candidate) return false;   // no address to create a login with

  try {
    const createRes = await fetch('/.netlify/functions/create-user', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: candidate, role: 'student' }),
    });
    const data = await createRes.json();
    if (!createRes.ok) {
      // existed: true is the shared-family-login case described above —
      // expected, not an error. Anything else is worth a log, but either
      // way this never blocks the confirmation email over it.
      if (!data?.existed) console.error('[processes] auto-login failed', data);
      return false;
    }

    // Same move as addLogin() in students.html: point this student at
    // the new auth id and drop the old placeholder profile — a fresh
    // enquiry's user_id was never a real account (see receive-enquiry.js),
    // so nothing else references it.
    const { data: profile } = await db.from('profiles')
      .select('first_name,last_name,phone').eq('id', s.user_id).maybeSingle();
    const oldUserId = s.user_id;

    await db.from('profiles').upsert({
      id: data.id,
      first_name: profile?.first_name ?? '', last_name: profile?.last_name ?? '',
      phone: profile?.phone ?? null, role: 'student', status: 'active',
      must_change_password: true,
    }, { onConflict: 'id' });

    await db.from('students').update({ user_id: data.id, email: candidate }).eq('id', studentId);
    if (oldUserId && oldUserId !== data.id) {
      await db.from('profiles').delete().eq('id', oldUserId);
    }
    return true;
  } catch (err) {
    console.error('[processes] auto-login failed', err);
    return false;
  }
}

// The trial confirmation wording. One place, because it is sent from two:
// the checklist's "Confirmation email sent" step, and a trial booked for a
// student whose checklist has already run (sendTrialBookingEmail below).
function trialConfirmationBody(lesson) {
  const details =
    (lesson.firstDate ? `Date: ${lesson.firstDate}\n` : '') +
    `Time: ${lesson.time}\n` +
    `Teacher: ${lesson.teacher}\n` +
    `Studio: ${lesson.studio}\n` +
    `Instrument: ${lesson.instrument}`;
  return `{{first_name}}, your trial lesson is booked!\n\n` +
    `Welcome to Pathfinder Music Lessons! We're so happy to help you on your ` +
    `musical journey :)\n\n` +
    `TRIAL DETAILS\n\n` +
    `**${details}**\n\n` +
    `See you then!\n\n` +
    `Pay for your lesson: ${PAYMENT_URL}\n\n` +
    `${POLICIES}\n\n` +
    `${SIGNATURE}`;
}

// Send if the lesson exists and it hasn't gone already.
// Returns 'sent' | 'already' | 'no-lesson' | 'no-studio-email' | 'failed'
async function maybeSendConfirmation(studentId, sentBy) {
  const { data: procs } = await db.from('student_processes')
    .select('id,process_type,started_at').eq('student_id', studentId)
    .in('process_type', ['trial_confirmation','ongoing_enrolment'])
    .eq('status','in_progress');
  if (!procs?.length) return 'no-process';

  for (const proc of procs) {
    const { data: items } = await db.from('process_items')
      .select('id,sent_at').eq('process_id', proc.id).eq('auto_key','email_sent');
    const item = items?.[0];
    if (!item || item.sent_at) continue;             // already gone

    const isTrial = proc.process_type === 'trial_confirmation';

    // An enrolment email needs the series, not the trial lesson
    const lesson = await buildLessonSummary(studentId, !isTrial, proc.started_at);
    if (!lesson) return 'no-lesson';                 // nothing to tell them yet
    if (!lesson.studioEmail) return 'no-studio-email';

    // CLAIM the send before doing it. sent_at used to be stamped only
    // AFTER the email went, so two callers that overlapped (a second
    // click on a slow page, or the Add Lesson save racing the Students
    // checklist) both read "not sent yet" and both sent — one student
    // and their studio received three copies. The conditional update
    // below is atomic in Postgres: only one caller can move sent_at
    // from null to a value; everyone else gets zero rows back and stops.
    const { data: claimed, error: claimErr } = await db.from('process_items')
      .update({ sent_at: new Date().toISOString() })
      .eq('id', item.id).is('sent_at', null).select('id');
    if (claimErr) {
      console.error('[processes] could not claim the confirmation send', claimErr);
      return 'failed';
    }
    if (!claimed?.length) return 'already';          // someone else has it

    // If the send does not happen, hand the claim back so it can be retried
    const release = async () => {
      const { error } = await db.from('process_items')
        .update({ sent_at: null }).eq('id', item.id);
      if (error) console.error('[processes] could not release the send claim', error);
    };

    // Trials don't get a login — only an ongoing enrolment does.
    let hasPortalLink = false;
    if (!isTrial) {
      try { hasPortalLink = await ensureLoginForEnrolment(studentId); }
      catch (err) { await release(); throw err; }
    }

    // The enrolment email previously carried no lesson details at all —
    // Zoho held the enrolment and MyMusicStaff held the lessons, so they
    // went as two separate emails. Both live here now.
    const details = isTrial
      ? ''                                  // the trial body builds its own
      : `Instrument: ${lesson.instrument}\n` +
        `Lesson type: ${lesson.type}\n` +
        `Teacher: ${lesson.teacher}\n` +
        `Studio: ${lesson.studio}\n` +
        `Day and time: ${lesson.day}s, ${lesson.time}\n` +
        `Duration: ${lesson.duration}` +
        (lesson.firstDate ? `\nFirst lesson: ${lesson.firstDate}` : '');

    const body = isTrial
      ? trialConfirmationBody(lesson)
      : `Congratulations {{first_name}}, you're enrolled!\n\n` +
        `Welcome to Pathfinder Music Lessons! We're so happy to help you on your ` +
        `musical journey :)\n\n` +
        `YOUR LESSONS\n\n` +
        `**${details}**\n\n` +
        `NEXT STEPS\n\n` +
        (hasPortalLink
          ? `Log in to the Student Portal here: {{portal_link}}\n` +
            `There are lots of music resources in there too.\n\n`
          : `See your upcoming lessons: you'll receive a link to log in to the Student ` +
            `Portal shortly — there are lots of music resources in there too.\n\n`) +
        `Pay for your first lesson: ${PAYMENT_URL}\n` +
        `We'll then set it up ongoing using the same card for you.\n\n` +
        `Read the policies below: any questions, let us know. If after reading them ` +
        `you'd rather not proceed, no problem — just tell us at least 24 hours before ` +
        `your first lesson and we'll cancel your lessons.\n\n` +
        `${POLICIES}\n\n` +
        `PORTAL HOW-TO GUIDE\n\n` +
        `Once you're signed in to the Student Portal, our how-to guide walks you ` +
        `through checking your lesson schedule, reading practice notes and ` +
        `tracking your progress: ${STUDENT_GUIDE_URL}\n\n` +
        `${SIGNATURE}`;

    try {
      const res = await fetch('/.netlify/functions/send-email', {
        method: 'POST',
        headers: await authHeaders(),
        body: JSON.stringify({
          action: 'send', mode: 'students', studentIds: [studentId],
          from: lesson.studioEmail,
          fromName: `Pathfinder Music Lessons (${lesson.studio})`,
          bcc: lesson.studioEmail,      // the studio keeps a copy
          subject: isTrial
            ? 'Your trial is booked, {{first_name}}!'
            : "You're enrolled, {{first_name}}!",
          bodyText: body,
          sentBy: sentBy ?? null,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.sent) {
        console.error('[processes] confirmation email failed', data);
        await release();
        return 'failed';
      }
    } catch (err) {
      console.error('[processes] confirmation email failed', err);
      await release();
      return 'failed';
    }

    // sent_at was stamped when the send was claimed above
    return 'sent';
  }
  return 'already';
}


// A trial lesson was just booked: make sure the student is told, whatever
// state their checklist is in.
//
// maybeSendConfirmation() only works through a checklist that is still in
// progress with its email not yet sent. That fits a first trial, but not a
// second one — after a missed trial the first checklist has already sent
// its email (or been completed), so booking another trial found nothing to
// send and the student heard nothing. This is the safety net behind it: it
// tries the checklist first, and if that did not send, emails about the
// new lesson directly.
//
// Returns 'sent' | 'covered' | 'no-lesson' | 'no-studio-email' | 'failed'
async function sendTrialBookingEmail(studentId, lessonId, sentBy) {
  const first = await maybeSendConfirmation(studentId, sentBy);
  if (first === 'sent' || first === 'no-studio-email' || first === 'failed') return first;

  const lesson = await buildLessonSummary(studentId, false, null, lessonId);
  if (!lesson) return 'no-lesson';
  if (!lesson.studioEmail) return 'no-studio-email';

  // Did the checklist's own send already cover this lesson? That happens
  // when another page claimed it a moment ago (the Students checklist
  // opening while this save ran). A send stamped after the lesson was
  // created can only have been about it.
  const { data: l } = await db.from('lessons')
    .select('created_at').eq('id', lessonId).maybeSingle();
  if (l?.created_at) {
    const { data: procs } = await db.from('student_processes')
      .select('id').eq('student_id', studentId).eq('process_type', 'trial_confirmation')
      .eq('status', 'in_progress');
    if (procs?.length) {
      const { data: sentItems } = await db.from('process_items')
        .select('sent_at').in('process_id', procs.map(p => p.id))
        .eq('auto_key', 'email_sent').gte('sent_at', l.created_at);
      if (sentItems?.length) return 'covered';
    }
  }

  try {
    const res = await fetch('/.netlify/functions/send-email', {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({
        action: 'send', mode: 'students', studentIds: [studentId],
        from: lesson.studioEmail,
        fromName: `Pathfinder Music Lessons (${lesson.studio})`,
        bcc: lesson.studioEmail,
        subject: 'Your trial is booked, {{first_name}}!',
        bodyText: trialConfirmationBody(lesson),
        sentBy: sentBy ?? null,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.sent) {
      console.error('[processes] trial booking email failed', data);
      return 'failed';
    }
  } catch (err) {
    console.error('[processes] trial booking email failed', err);
    return 'failed';
  }

  // An open trial checklist whose email step is still waiting has now had
  // its email — tick it, so it doesn't sit there looking undone.
  try {
    const { data: procs } = await db.from('student_processes')
      .select('id').eq('student_id', studentId).eq('process_type', 'trial_confirmation')
      .eq('status', 'in_progress');
    if (procs?.length) {
      await db.from('process_items').update({ sent_at: new Date().toISOString() })
        .in('process_id', procs.map(p => p.id)).eq('auto_key', 'email_sent').is('sent_at', null);
    }
  } catch (_) { /* the email went; the tick is a courtesy */ }
  return 'sent';
}


// ============================================================
// THE OTHER FOUR EMAILS
//
// Enquiry acknowledgement, check-in, finance follow-up and
// farewell. Same wording as the templates Pathfinder already
// sends, so nothing changes for the student.
// ============================================================

// Studio address to send from, plus its name
async function studioFor(studentId) {
  const { data: s } = await db.from('students')
    .select('studio_id').eq('id', studentId).maybeSingle();
  if (!s?.studio_id) return null;
  const { data: st } = await db.from('studios')
    .select('name,email').eq('id', s.studio_id).maybeSingle();
  return st?.email ? { id: s.studio_id, name: st.name, email: st.email } : null;
}

async function sendStudentEmail(studentId, subject, bodyText, sentBy) {
  const studio = await studioFor(studentId);
  if (!studio) return 'no-studio-email';
  try {
    const res = await fetch('/.netlify/functions/send-email', {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({
        action: 'send', mode: 'students', studentIds: [studentId],
        from: studio.email,
        fromName: `Pathfinder Music Lessons (${studio.name})`,
        // Without this the studio gets no copy: send-email.js only
        // BCCs when it is told where to.
        bcc: studio.email,
        subject, bodyText, sentBy: sentBy ?? null,
      }),
    });
    const data = await res.json();
    if (res.ok && data.sent) return 'sent';
    console.error('[processes] email not sent', { status: res.status, data });
    if (data?.unreachable)  return 'no-address';
    if (data?.count === 0)  return 'no-recipients';
    return 'failed';
  } catch (err) {
    console.error('[processes] email failed', err);
    return 'failed';
  }
}

// 1 — Acknowledgement, on a new enquiry
async function sendEnquiryAcknowledgement(studentId, sentBy) {
  return sendStudentEmail(studentId,
    'Thanks for getting in touch about music lessons, {{first_name}}!',
    `Welcome, {{first_name}}!\n\n` +
    `Thanks for getting in touch about music lessons, and congratulations on taking ` +
    `the first step on your (or your child's) musical journey with us!\n\n` +
    `We'll be in touch shortly to talk about the fun stuff — like the type of music ` +
    `you're into and your musical goals — and the practical stuff, like how lessons ` +
    `run, the times available and all the options.\n\n` +
    `If you're super keen and just can't wait (we totally understand and approve), ` +
    `feel free to reply to this email answering some of the questions below.\n\n` +
    `****What are your goals for music lessons?**\n` +
    `Could be learning particular songs, performing, writing, or even just having fun ` +
    `making music.\n\n` +
    `**What lesson days and times are you available?**\n` +
    `We're open after school and work until late most days, and Saturdays.\n\n` +
    `**Would you like your lessons focused and challenging, fun and relaxed, or ` +
    `somewhere in the middle?**\n` +
    `There's no right or wrong answer — we'll tailor lessons to help you find your path.\n\n` +
    `**When would you like to start?**\n` +
    `We run lessons all year round and can usually get you started within a week, so ` +
    `we're ready when you are!**\n\n` +
    SIGNATURE, sentBy);
}

// 1b — General lesson information, sent on request from an enquiry task
// ("Email lesson info" on Tasks). Most enquiries only want to know the lesson
// types, fees and opening times, so an admin can answer in one click instead
// of retyping it. Goes to the enquirer's own and parent address, with the
// sending studio BCC'd (sendStudentEmail does both).
//
// The Christmas shutdown wording is date-driven so nobody has to remember to
// edit it: it is quoted until the shutdown has finished, and the "lessons
// resume on…" line is added only in the weeks around it. Update this block
// each year (or set `to` in the past to switch the shutdown wording off).
const LESSON_INFO_SHUTDOWN = {
  from:   '2026-12-21', fromLabel:   '21 December 2026',
  to:     '2027-01-08', toLabel:     '8 January 2027',
  resumeLabel: '9 January 2027',
  mentionResumeFrom: '2026-11-30',   // start saying "lessons resume on…" from this date
};

const LESSON_INFO_SUBJECT = 'Music lessons at Pathfinder – lesson information';

// Builds the email text. Pure (no database access) so it can be tested alone.
//   p = { firstName, parentName, instruments: [..], studioName, today: 'YYYY-MM-DD' }
function buildLessonInfoEmail(p) {
  const first  = String(p.firstName  ?? '').trim();
  const parent = String(p.parentName ?? '').trim().split(/\s+/)[0] || '';
  const sd     = LESSON_INFO_SHUTDOWN;
  const today  = p.today;

  const instr = (p.instruments ?? [])
    .map(i => String(i ?? '').trim()).filter(i => i && i.toLowerCase() !== 'other');
  const instrText = instr.length === 0 ? 'music'
    : instr.length === 1 ? instr[0].toLowerCase()
    : instr.slice(0, -1).map(i => i.toLowerCase()).join(', ') + ' and ' + instr[instr.length - 1].toLowerCase();

  // A parent's name means the lessons are for the child; otherwise the
  // enquirer is the student.
  const greeting = parent ? (first ? `Hi ${first} and ${parent},` : `Hi ${parent},`)
                          : (first ? `Hi ${first},` : 'Hi there,');
  const forWhom  = parent && first ? ` for ${first}` : '';
  const starter  = parent && first ? first : 'you';

  const offerGuitarGroups =
    instr.length === 0 || instr.some(i => i.toLowerCase() === 'guitar');

  let shutdown;
  if (today && today <= sd.to) {
    shutdown = `We are only closed on public holidays and during our Christmas shutdown period, ` +
               `which runs from ${sd.fromLabel} to ${sd.toLabel}.`;
    if (today >= sd.mentionResumeFrom) {
      shutdown += ` Lessons resume on ${sd.resumeLabel}, so ${starter} can begin from that date ` +
                  `if our teachers have availability.`;
    }
  } else {
    shutdown = 'We are only closed on public holidays and during our Christmas shutdown period.';
  }

  const parts = [
    greeting,

    `Thank you for your enquiry about ${instrText} lessons${forWhom}.`,

    `**General information**\n` +
    `At Pathfinder Music, our teachers are active performers who bring real-life experience ` +
    `to their teaching. Our lessons blend theory and practical playing, and are tailored to ` +
    `each student's experience level.`,

    `For beginner and intermediate students, we highly recommend weekly private lessons for ` +
    `personalised one-on-one progress. Private lessons are available as 30-minute or ` +
    `60-minute sessions. Mature students, advanced students and students preparing for ` +
    `exams are encouraged to enrol in 60-minute lessons.`,

    `Our lesson fees are:`,

    `- 30-minute private lesson: $48 per session\n` +
    `- 60-minute private lesson: $85 per session`,
  ];

  if (offerGuitarGroups) {
    parts.push(
      `For guitar, we also offer group lessons of up to four (4) students. Group lessons ` +
      `run for 60 minutes and cost $41 per student.`);
  }

  parts.push(
    `**Scheduling and hours**\n` +
    `We are open Monday to Friday from 4:00 PM to 9:00 PM, and Saturdays from 10:00 AM to ` +
    `2:00 PM. Lessons run throughout the school holidays. ${shutdown}`,

    `**Enrolment details**\n` +
    `Once enrolled, lessons run weekly on an ongoing basis until you choose to stop, which ` +
    `requires 4 weeks' notice. Lessons can be paused for an extended break (up to 1 month) ` +
    `with 2 weeks' notice. Payments are made by direct debit from the card you nominate, ` +
    `and are processed automatically the day before each scheduled lesson.`,

    `If you would like to arrange a trial lesson, please let us know your preferred days and ` +
    `times and we will check our teachers' availability.`,

    `If you have any questions, feel free to reply to this email or call us on ` +
    `0489\u00A0930\u00A0719 or 0434\u00A0198\u00A0929.`,

    `We look forward to hearing from you.`,

    `Kind regards,\n` +
    `Pathfinder Music${p.studioName ? ' ' + p.studioName : ''}`,
  );

  return { subject: LESSON_INFO_SUBJECT, bodyText: parts.join('\n\n') };
}

// Sends it. Returns the same codes as sendStudentEmail ('sent', 'no-address',
// 'no-studio-email', 'failed'…).
async function sendLessonInfoEmail(studentId, sentBy) {
  const { data: s } = await db.from('students')
    .select('first_name,parent_name').eq('id', studentId).maybeSingle();
  if (!s) return 'failed';
  const { data: ins } = await db.from('student_instruments')
    .select('instrument').eq('student_id', studentId);
  const studio = await studioFor(studentId);
  if (!studio) return 'no-studio-email';

  const { subject, bodyText } = buildLessonInfoEmail({
    firstName:   s.first_name,
    parentName:  s.parent_name,
    instruments: (ins ?? []).map(r => r.instrument),
    studioName:  studio.name,
    today:       new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' }),
  });
  return sendStudentEmail(studentId, subject, bodyText, sentBy);
}

// 2 — Check-in, a fortnight in
async function sendCheckInEmail(studentId, sentBy) {
  return sendStudentEmail(studentId,
    '{{first_name}}, we\'re just checking in!',
    `Hi {{first_name}},\n\n` +
    `We hope you have been enjoying your music lessons at Pathfinder Music!\n\n` +
    `We would love to hear any feedback you might have about your experience. ` +
    `And if there's anything specific you'd like to learn or focus on in your ` +
    `lessons, please let us know and we'll be happy to help.\n\n` +
    `Remember to have fun and practise regularly at home!\n\n` +
    `Cheers,\nThe Pathfinder Team`, sentBy);
}

// 3 — Failed payment. Admin-triggered from the Students page (not part of
// any automatic checklist, unlike the rest of this group) — one click sends
// the email and raises the follow-up task in the same action, replacing
// the old send-it-from-Gmail-then-add-a-task-by-hand two-step process.
// `taskStudioId` is the admin's own working studio (the Students page's
// Studio filter, same "default, not a restriction" convention as
// elsewhere) — deliberately not necessarily the student's own studio,
// since the admin chasing this up may not be the one who normally sees
// them. Falls back to the student's own studio if not supplied.
async function sendFinanceFollowUp(studentId, sentBy, taskStudioId = null) {
  const result = await sendStudentEmail(studentId,
    'Urgent: Finance Follow-up',
    `Hi {{first_name}},\n\n` +
    `Looks like we've had a payment fail for your music lessons!\n\n` +
    `Can you please check if you have enough funds in your account and let us know ` +
    `a good time to re-try?\n\n` +
    `If we don't hear from you we'll try again in the next few days, but we won't be ` +
    `able to run any lessons until it's resolved.\n\n` +
    `If you're under any financial pressures, just let us know and we'll help out!\n\n` +
    `Thanks,\n\nThe Pathfinder Team`, sentBy);

  if (result !== 'sent') return result;

  const studio = await studioFor(studentId);
  const name = await studentName(studentId);

  const { data: task, error } = await db.from('tasks').insert({
    title:        `Finance problem for ${name}`,
    subject_type: 'student', subject_id: studentId,
    studio_id:    taskStudioId ?? studio?.id ?? null,
    assigned_to:  sentBy ?? null,
    due_date:     plusDays(toISODate(new Date()), 1),   // chase it the next day
    created_by:   sentBy ?? null,
    source:       'manual',
  }).select('id').single();

  // The email already went out — a logging hiccup shouldn't be reported
  // as a failure to send, so this is deliberately not awaited into `result`.
  if (!error && task) {
    await db.from('task_notes').insert({
      task_id: task.id,
      note_text: `${name} has had a payment fail, so we've emailed them to follow up. ` +
                 `If no response, please try again, and send the email again. Note that ` +
                 `no lessons should be taking place if money is owed, so don't let this ` +
                 `slide for too long!`,
      logged_by: sentBy ?? null,
    });
  }

  return 'sent';
}

// ------------------------------------------------------------
// Last lesson of a leaving student
// ------------------------------------------------------------

// The lesson series a student permanently attends and that are still
// running. (A guest place in one occurrence is not "their" series.)
async function activeSeriesFor(studentId) {
  const { data: ls, error: lErr } = await db.from('lesson_students')
    .select('lesson_id').eq('student_id', studentId).is('added_for_occurrence_id', null);
  if (lErr) throw new Error(lErr.message);
  const ids = (ls ?? []).map(r => r.lesson_id);
  if (!ids.length) return [];
  const { data, error } = await db.from('lessons')
    .select('id,instrument,day_of_week,start_time,teacher_id').in('id', ids).eq('status', 'active');
  if (error) throw new Error(error.message);
  return data ?? [];
}

// Asks for the last lesson date, before a farewell is sent.
//   returns null        — the admin cancelled: do nothing
//   returns ''          — nothing to end, or left blank: carry on without a date
//   returns 'YYYY-MM-DD' — the last lesson date
async function askLastLessonDate(studentId, name, defaultDate = null) {
  let series = [];
  try { series = await activeSeriesFor(studentId); }
  catch (err) { showToast('Could not look up the lessons: ' + err.message, 'error'); return null; }
  if (!series.length) return '';            // no lessons to end

  const DAYS = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
  const list = series.map(l =>
    `  · ${l.instrument}, ${DAYS[l.day_of_week]} ${formatTime(l.start_time)}`).join('\n');
  const answer = prompt(
    `When is ${name || 'the student'}'s last lesson?\n\n${list}\n\n` +
    `The farewell email will say their lessons go ahead as usual until this date. ` +
    `Lessons up to and including it are kept; everything after it is cancelled.\n\n` +
    `Format: YYYY-MM-DD\n` +
    `(Leave blank to send the farewell without a last lesson date — nothing is cancelled.)`,
    defaultDate ?? '');
  if (answer === null) return null;
  const v = answer.trim();
  if (!v) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(parseLocalDate(v).getTime())) {
    showToast('Enter a date as YYYY-MM-DD.', 'warning'); return null;
  }
  if (v < toISODate(new Date()) &&
      !confirm(`${v} has already passed, so the lessons after it would all be cancelled. Continue?`)) return null;
  return v;
}

// The lesson(s) the student still attends on or before `endDate`: one entry
// per series — the last scheduled (not cancelled) occurrence from today up to
// and including that date. Read BEFORE the lessons are ended.
async function describeLastLessons(studentId, endDate) {
  const series = await activeSeriesFor(studentId);
  const today  = toISODate(new Date());
  const out = [];
  for (const l of series) {
    const { data: occ } = await db.from('lesson_occurrences')
      .select('date').eq('lesson_id', l.id).neq('status', 'cancelled')
      .gte('date', today).lte('date', endDate)
      .order('date', { ascending: false }).limit(1);
    const date = occ?.[0]?.date;
    if (!date) continue;                       // nothing left to attend by then

    let teacher = '';
    const { data: t } = await db.from('teachers').select('user_id').eq('id', l.teacher_id).maybeSingle();
    if (t?.user_id) {
      const { data: pr } = await db.from('profiles')
        .select('first_name,last_name').eq('id', t.user_id).maybeSingle();
      teacher = `${pr?.first_name ?? ''} ${pr?.last_name ?? ''}`.trim();
    }
    out.push({ date, instrument: l.instrument, teacher, time: formatTime(l.start_time) });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

// Cancels every not-yet-cancelled occurrence of these lessons from
// `fromDate` (inclusive). A recurring series is pre-generated years ahead,
// so ending one can mean a couple of hundred rows, and doing that through
// row-level security timed out ("canceling statement due to statement
// timeout") — the lessons then stayed in the calendar. So:
//   1. ask the database to do it in one go (cancel_occurrences_from, see
//      supabase/cancel-occurrences-fn.sql — admin only, skips the per-row
//      security checks);
//   2. if that is not there yet, do it in small batches, retrying a batch
//      that times out.
// Returns { error } — null when every row was cancelled. Callers must
// check it BEFORE marking the lessons themselves cancelled, otherwise a
// half-done cancellation looks finished.
async function cancelOccurrencesFrom(lessonIds, fromDate) {
  const ids = [...new Set((lessonIds ?? []).filter(Boolean))];
  if (!ids.length) return { error: null, count: 0 };

  const viaDb = await db.rpc('cancel_occurrences_from', { p_lesson_ids: ids, p_from: fromDate });
  if (!viaDb.error) return { error: null, count: viaDb.data };

  const transient = err => /statement timeout|canceling statement|failed to fetch|network/i
    .test(String(err?.message ?? err ?? ''));
  const attempt = async fn => {
    let res;
    for (let n = 1; n <= 4; n++) {
      res = await fn();
      if (!res.error || !transient(res.error)) return res;
      await new Promise(r => setTimeout(r, 1000 * n));
    }
    return res;
  };

  let occ;
  try {
    occ = await dbFetchByIds(ids, c => db.from('lesson_occurrences')
      .select('id').in('lesson_id', c).gte('date', fromDate).neq('status', 'cancelled').order('id'));
  } catch (err) { return { error: err }; }

  const BATCH = 25;
  for (let i = 0; i < occ.length; i += BATCH) {
    const part = occ.slice(i, i + BATCH).map(o => o.id);
    const { error } = await attempt(() => db.from('lesson_occurrences')
      .update({ status: 'cancelled' }).in('id', part));
    if (error) return { error, count: i };
  }
  return { error: null, count: occ.length };
}

// Ends every active series the student attends on `endDate`: occurrences up
// to and including it stay, everything after is cancelled, past attendance and
// notes are kept. Also moves the "Mark student inactive" task to a week after,
// and closes the student's other open tasks (only while an end-enrolment
// checklist is under way). Throws on a database error.
async function endLessonsOnDate(studentId, endDate, loggedBy) {
  const series = await activeSeriesFor(studentId);
  if (!series.length) return { series: 0, taskDate: null, closed: { tasks: 0, rules: 0 } };
  const lessonIds = series.map(l => l.id);

  // Occurrences first, and the lessons only once that has fully worked
  const { error: oErr } = await cancelOccurrencesFrom(lessonIds, plusDays(endDate, 1));
  if (oErr) throw new Error('could not cancel the lessons after ' + endDate + ' (' + oErr.message + ')');

  const { error: lErr } = await db.from('lessons')
    .update({ status: 'cancelled' }).in('id', lessonIds);
  if (lErr) throw new Error(lErr.message);

  // That task is created when the process starts, before anyone has said
  // when the last lesson is — so it falls back to a placeholder date.
  const d = parseLocalDate(endDate);
  d.setDate(d.getDate() + 7);
  const taskDate = toISODate(d);
  const { error: tErr } = await db.from('tasks')
    .update({ due_date: taskDate })
    .eq('subject_type', 'student').eq('subject_id', studentId)
    .eq('status', 'open')
    .ilike('title', 'Mark student inactive%');
  if (tErr) console.error('[processes] could not re-date the inactive task', tErr);

  const closed = await closeTasksForEndedStudent(studentId, loggedBy, endDate);
  return { series: series.length, taskDate, closed };
}

// 4 — Farewell, when the End enrolment process starts.
// `lastLessons` (from describeLastLessons) adds the last lesson(s) and says
// lessons go ahead as usual until then.
async function sendFarewellEmail(studentId, sentBy, lastLessons = []) {
  const clean = s => String(s ?? '').replace(/\*\*/g, '').trim();
  const longDate = ds => parseLocalDate(ds).toLocaleDateString('en-AU',
    { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const lessonText = r =>
    `${clean(r.instrument)}${r.teacher ? ' with ' + clean(r.teacher) : ''} — ${longDate(r.date)} at ${r.time}`;

  let lastBlock = '';
  if (lastLessons.length === 1) {
    lastBlock = `**Your lessons will go ahead as usual until your last lesson: ${lessonText(lastLessons[0])}.**\n\n`;
  } else if (lastLessons.length > 1) {
    lastBlock = `**Your lessons will go ahead as usual until your last lessons:**\n\n` +
                lastLessons.map(lessonText).join('\n') + `\n\n`;
  }

  return sendStudentEmail(studentId,
    'Farewell for now, {{first_name}}!',
    `Until next time, {{first_name}}!\n\n` +
    `Sorry to hear that you're finishing up lessons with us soon! Hopefully it's not ` +
    `for too long :)\n\n` +
    lastBlock +
    `Congratulations on your progress, and try to keep up the practice at least every ` +
    `few days, even if it's just to play easy, fun stuff!\n\n` +
    `You'll be able to see when your last lessons are booked for in the Student ` +
    `Portal, but if you're unsure, just ask us.\n\n` +
    `Finally, if there's feedback you want to pass on to us or your teacher, please ` +
    `reply to this email — we really appreciate it!\n\n` +
    SIGNATURE, sentBy);
}


// ============================================================
// AUTOMATIC TASKS
//
// Due dates are calculated from the lessons, not typed. An admin
// can still move them.
// ============================================================

async function studentName(studentId) {
  // The student's own name (students.first_name/last_name) is the source
  // of truth — siblings sharing a login would otherwise all resolve to
  // whichever name is on the shared profiles row (phase 10, Oct 2026).
  const { data: s } = await db.from('students')
    .select('user_id,first_name,last_name').eq('id', studentId).maybeSingle();
  const own = `${s?.first_name ?? ''} ${s?.last_name ?? ''}`.trim();
  if (own) return own;
  if (!s?.user_id) return '';
  const { data: p } = await db.from('profiles')
    .select('first_name,last_name').eq('id', s.user_id).maybeSingle();
  return `${p?.first_name ?? ''} ${p?.last_name ?? ''}`.trim();
}

// The student's active lessons, split by whether they recur.
// A trial is a single occurrence; a series recurs. Dating an
// enrolment task from the trial lesson would be wrong.
async function lessonsFor(studentId, since = null) {
  const { data: ls } = await db.from('lesson_students')
    .select('lesson_id').eq('student_id', studentId);
  const ids = (ls ?? []).map(r => r.lesson_id);
  if (!ids.length) return { all: [], series: [] };

  // A returning student has lessons from last time. Only what was
  // booked for this process should date its tasks.
  let q = db.from('lessons').select('id,status,created_at').in('id', ids);
  if (since) q = q.gte('created_at', since);
  const { data: lessons } = await q;
  const active = (lessons ?? []).filter(l => l.status === 'active');

  const series = [];
  for (const l of active) {
    const { count } = await db.from('lesson_occurrences')
      .select('id', { count: 'exact', head: true }).eq('lesson_id', l.id);
    if ((count ?? 0) > 1) series.push(l.id);
  }
  return { all: active.map(l => l.id), series };
}

// First upcoming occurrence. `seriesOnly` restricts it to a recurring
// lesson, which is what an enrolment's dates should be based on.
async function firstOccurrenceDate(studentId, seriesOnly = false, since = null) {
  const { all, series } = await lessonsFor(studentId, since);
  const ids = seriesOnly ? series : all;
  if (!ids.length) return null;

  // Occurrences from a previous enrolment may still sit as 'scheduled'
  // if nobody marked them off. A first lesson that has already happened
  // is not the first lesson of a new arrangement.
  const { data: occ } = await db.from('lesson_occurrences')
    .select('date').in('lesson_id', ids)
    .eq('status','scheduled')
    .gte('date', toISODate(new Date()))
    .order('date').limit(1);
  return occ?.[0]?.date ?? null;
}

function plusDays(dateStr, days) {
  const d = parseLocalDate(dateStr);
  d.setDate(d.getDate() + days);
  return toISODate(d);
}

async function createProcessTasks(studentId, processType, createdBy, since = null) {
  const studio = await studioFor(studentId);
  const name   = await studentName(studentId);
  const today  = toISODate(new Date());
  const rows   = [];

  const add = (title, due) => rows.push({
    title:        `${title} — ${name}`,
    subject_type: 'student', subject_id: studentId,
    studio_id:    studio?.id ?? null,
    assigned_to:  createdBy ?? null,
    due_date:     due ?? today,
    created_by:   createdBy ?? null,
    source:       'process',
  });

  if (processType === 'trial_confirmation') {
    // People leave payment to the last minute, so the check falls on
    // the day of the lesson itself.
    const trialDate = await firstOccurrenceDate(studentId, false, since);
    add('Check payment for trial lesson', trialDate);
    add('Trial follow-up',                trialDate);

  } else if (processType === 'ongoing_enrolment') {
    const first = await firstOccurrenceDate(studentId, true, since);
    add('Check payment for first lesson', first);
    // A fortnight after the first lesson — long enough to have settled in
    add('Check-in with student', first ? plusDays(first, 14) : null);

  } else if (processType === 'end_enrolment') {
    // The last lesson across everything they are enrolled in — not
    // scoped to this process, since ending covers all of it.
    const { all } = await lessonsFor(studentId);
    let last = null;
    if (all.length) {
      const { data: occ } = await db.from('lesson_occurrences')
        .select('date').in('lesson_id', all)
        .neq('status','cancelled')
        .order('date', { ascending: false }).limit(1);
      last = occ?.[0]?.date ?? null;
    }
    // An ongoing series is generated years ahead, so its "last" lesson can
    // be in 2029 — a due date nobody would ever see. Only trust it when the
    // lessons really do stop within about six months; otherwise remind in a
    // week. (Setting the last lesson date later moves the task to a week
    // after that — see endLessonsOnDate.)
    let due = today;
    if (last && last <= plusDays(today, 180)) due = plusDays(last, 7);
    else due = plusDays(today, 7);
    add('Mark student inactive', due);
  }

  if (rows.length) {
    const { error } = await db.from('tasks').insert(rows);
    if (error) console.error('[processes] could not create tasks', error);
  }
  return rows.length;
}


// ------------------------------------------------------------
// A process starts at conversion, before the lesson exists, so its
// task due dates fall back to today. Once the lesson is booked the
// real dates are known — move them across.
//
// Only touches tasks still sitting on their fallback date, so an
// admin who has deliberately rescheduled one is left alone.
// ------------------------------------------------------------
async function realignProcessTasks(studentId) {
  const { data: procs } = await db.from('student_processes')
    .select('id,process_type,started_at').eq('student_id', studentId)
    .eq('status','in_progress').order('started_at', { ascending: false });
  if (!procs?.length) return;

  // Dates come from lessons booked since the current process began
  const since = procs[0].started_at;
  const anyFirst    = await firstOccurrenceDate(studentId, false, since);
  const seriesFirst = await firstOccurrenceDate(studentId, true,  since);
  if (!anyFirst && !seriesFirst) return;

  const WANTED = {
    'check payment for trial lesson': anyFirst,
    'trial follow-up':                anyFirst,
    'check payment for first lesson': seriesFirst,
    'check-in with student':          seriesFirst ? plusDays(seriesFirst, 14) : null,
  };

  const { data: open } = await db.from('tasks')
    .select('id,title,due_date,created_at')
    .eq('subject_type','student').eq('subject_id', studentId)
    .eq('status','open').eq('source','process');

  for (const t of (open ?? [])) {
    const key = String(t.title ?? '').split(' — ')[0].toLowerCase();
    const want = WANTED[key];
    if (!want || t.due_date === want) continue;


    // Leave anything an admin has already moved
    const createdOn = String(t.created_at ?? '').slice(0, 10);
    if (t.due_date && t.due_date !== createdOn) continue;

    await db.from('tasks').update({ due_date: want }).eq('id', t.id);
  }
}


// ------------------------------------------------------------
// A deferred checklist item is due when the work actually needs
// to be finished, which is tied to the lessons rather than to the
// day the admin happened to defer it.
//
// Falls back to null when the lessons don't exist yet — the
// caller then uses today, since there is nothing better to go on.
// ------------------------------------------------------------
async function lastOccurrenceDate(studentId) {
  const { all } = await lessonsFor(studentId);
  if (!all.length) return null;
  const { data: occ } = await db.from('lesson_occurrences')
    .select('date').in('lesson_id', all)
    .neq('status','cancelled')
    .order('date', { ascending: false }).limit(1);
  return occ?.[0]?.date ?? null;
}

async function deferredItemDueDate(studentId, processType, since, label = '') {
  const isEway = /eway/i.test(label);

  switch (processType) {
    case 'ongoing_enrolment': {
      const first = await firstOccurrenceDate(studentId, true, since);
      if (!first) return null;
      // Recurring payments process the day before each lesson, so the
      // setup has to be in place before that. Three days gives room,
      // and the studios are closed on Sundays — a Wednesday first
      // lesson would otherwise land the deadline on one.
      if (!isEway) return first;
      let due = plusDays(first, -3);
      if (parseLocalDate(due).getDay() === 0) due = plusDays(due, -1);  // Sunday → Saturday
      return due;
    }
    case 'trial_confirmation':
      return await firstOccurrenceDate(studentId, false, since);
    // Closing things down happens around the last lesson
    case 'end_enrolment':
      return await lastOccurrenceDate(studentId);
    default:
      return null;
  }
}


// ------------------------------------------------------------
// When a student's lessons end, the follow-up work for them ends
// too. The tasks queue would otherwise keep nagging about check-ins,
// payment follow-ups and recurring rule tasks for someone who is no
// longer coming. This closes them quietly — no emails, no prompts —
// and leaves a log entry on each one saying why.
//
// Runs ONCE per end-enrolment process: it claims the process by
// stamping student_processes.tasks_closed_at, so the several places
// that notice "their lessons have ended" (ending the lessons, loading
// the Students page, ticking the checklist off) can all call it and
// only the first does anything. Only an end-enrolment still in
// progress counts, so students who left long ago are never swept.
//
// Never touched: the end-enrolment process's own tasks ("Mark student
// inactive", blocked checklist items) and the "End enrolment" planning
// task — those are the work of leaving itself.
//
// Needs phase14-end-enrolment-close-tasks.sql (tasks_closed_at). Until
// it has been run the claim fails and this does nothing.
//
// Returns { tasks, rules } — how many tasks were closed and how many
// recurring rules were changed.
// ------------------------------------------------------------
async function lastLessonDateFor(studentId) {
  // Permanent membership only, and including lessons that have since
  // been ended — their occurrences up to the end date are still there.
  const { data: ls } = await db.from('lesson_students')
    .select('lesson_id').eq('student_id', studentId).is('added_for_occurrence_id', null);
  const ids = (ls ?? []).map(r => r.lesson_id);
  if (!ids.length) return null;
  const { data: occ } = await db.from('lesson_occurrences')
    .select('date').in('lesson_id', ids)
    .neq('status', 'cancelled')
    .order('date', { ascending: false }).limit(1);
  return occ?.[0]?.date ?? null;
}

async function closeTasksForEndedStudent(studentId, loggedBy, lastLessonDate = null) {
  const none = { tasks: 0, rules: 0 };
  try {
    // 1. Claim. Only an unclaimed, in-progress ending qualifies.
    const { data: procs, error: pErr } = await db.from('student_processes')
      .select('id').eq('student_id', studentId)
      .eq('process_type', 'end_enrolment').eq('status', 'in_progress')
      .is('tasks_closed_at', null);
    if (pErr) { console.warn('[processes] close-tasks unavailable:', pErr.message); return none; }
    if (!procs?.length) return none;

    const { data: claimed, error: cErr } = await db.from('student_processes')
      .update({ tasks_closed_at: new Date().toISOString() })
      .in('id', procs.map(p => p.id)).is('tasks_closed_at', null)
      .select('id');
    if (cErr || !claimed?.length) return none;       // someone else got there first
    const ownProcessIds = new Set(claimed.map(p => p.id));

    // 2. The student's open tasks, minus the ones that belong to leaving.
    const { data: open } = await db.from('tasks')
      .select('id,title,process_id')
      .eq('subject_type', 'student').eq('subject_id', studentId).eq('status', 'open');
    const toClose = (open ?? []).filter(t => {
      const title = String(t.title ?? '').toLowerCase();
      if (title.startsWith('mark student inactive')) return false;
      if (title.startsWith('end enrolment'))         return false;
      if (t.process_id && ownProcessIds.has(t.process_id)) return false;
      return true;
    });

    const last = lastLessonDate ?? await lastLessonDateFor(studentId);
    const when = last ? ` (last lesson ${formatShortDate(parseLocalDate(last))})` : '';
    const note = `Task completed due to student stopping lessons${when}.`;

    let closed = 0;
    if (toClose.length) {
      const now = new Date().toISOString();
      const ids = toClose.map(t => t.id);
      // The status guard means a task someone closed a moment ago is
      // neither re-closed nor given a second log entry.
      const { data: done, error: uErr } = await db.from('tasks')
        .update({ status: 'done', completed_at: now, completed_by: loggedBy ?? null })
        .in('id', ids).eq('status', 'open').select('id');
      if (uErr) console.error('[processes] could not close tasks', uErr);
      const doneIds = (done ?? []).map(t => t.id);
      closed = doneIds.length;
      if (doneIds.length) {
        const { error: nErr } = await db.from('task_notes').insert(
          doneIds.map(id => ({ task_id: id, note_text: note, logged_by: loggedBy ?? null })));
        if (nErr) console.error('[processes] could not log the closures', nErr);
      }
    }

    // 3. Recurring rules. Take the student off each one so no further
    //    tasks are generated for them. A rule left with nobody on it
    //    would turn into a generic task for everyone, so it is switched
    //    off instead. (Rules this admin can't see are left alone.)
    let rules = 0;
    const { data: subj } = await db.from('recurring_task_subjects')
      .select('id,recurring_task_id')
      .eq('subject_type', 'student').eq('subject_id', studentId);
    if (subj?.length) {
      const { error: dErr } = await db.from('recurring_task_subjects')
        .delete().in('id', subj.map(s => s.id));
      if (dErr) console.error('[processes] could not remove from recurring rules', dErr);
      else {
        const ruleIds = [...new Set(subj.map(s => s.recurring_task_id))];
        rules = ruleIds.length;
        const { data: left } = await db.from('recurring_task_subjects')
          .select('recurring_task_id').in('recurring_task_id', ruleIds);
        const stillUsed = new Set((left ?? []).map(r => r.recurring_task_id));
        const empty = ruleIds.filter(id => !stillUsed.has(id));
        if (empty.length) {
          const { error: rErr } = await db.from('recurring_tasks')
            .update({ is_active: false }).in('id', empty);
          if (rErr) console.error('[processes] could not switch off empty rules', rErr);
        }
      }
    }

    return { tasks: closed, rules };
  } catch (err) {
    console.error('[processes] closeTasksForEndedStudent failed', err);
    return none;
  }
}
