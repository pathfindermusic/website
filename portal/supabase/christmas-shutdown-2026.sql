-- ============================================================
-- PATHFINDER PORTAL — Christmas shutdown 2026: cancel every lesson
-- from Mon 21 Dec 2026 to Fri 8 Jan 2027 (both days included)
--
-- One-off script. Run each numbered STEP ONE STATEMENT AT A TIME in the
-- Supabase SQL editor, checking the result of each before the next.
--
-- What it does — the same result as clicking "Cancel this lesson only"
-- on every lesson in the period, minus the credit and email prompts:
--   * every occurrence that is still 'scheduled' in the period, in every
--     studio and for every teacher, becomes 'cancelled' with the note
--     "Christmas shutdown period" (a note already on the lesson, e.g.
--     "Makeup lesson for 6 Oct", is kept after it);
--   * each student on the lesson is marked "Teacher cancelled", so the
--     Lessons grid and the teacher dashboards show it struck through;
--   * NO lesson credits are given for the shutdown. The one exception:
--     a MAKEUP lesson that was booked with a credit gets that credit
--     returned (note "Christmas shutdown period — makeup credit returned"),
--     because the student spent it on a lesson that will not happen;
--   * regular series continue as normal on 11 Jan 2027 — nothing is
--     ended, and lessons outside the period are untouched;
--   * students are NOT emailed. Send the announcement separately
--     (Send Email → All students), and tell teachers.
--
-- Safety: STEP 2 saves exactly which lessons are affected (and what their
-- notes were) in a small table, so STEP 7 (undo) can put everything back.
-- ============================================================


-- ============================================================
-- STEP 1 — PREVIEW (changes nothing). Run each; sanity-check the numbers.
-- ============================================================

-- 1a. How many lessons will be cancelled, per day?
SELECT lo.date, to_char(lo.date, 'Dy') AS day, count(*) AS lessons
  FROM lesson_occurrences lo
  JOIN lessons l ON l.id = lo.lesson_id
 WHERE lo.date BETWEEN '2026-12-21' AND '2027-01-08'
   AND lo.status = 'scheduled'
   AND l.status  = 'active'
 GROUP BY lo.date
 ORDER BY lo.date;

-- 1b. Anything out of the ordinary in the period? One-off, makeup and trial
-- lessons are cancelled too — list them so someone can tell the students.
SELECT lo.date, l.start_time, l.instrument, l.lesson_type, lo.is_makeup,
       l.series_notes, lo.occurrence_notes,
       (SELECT string_agg(coalesce(s.first_name, p.first_name, '?') || ' ' || coalesce(s.last_name, p.last_name, ''), ', ')
          FROM lesson_students ls
          JOIN students s ON s.id = ls.student_id
          LEFT JOIN profiles p ON p.id = s.user_id
         WHERE ls.lesson_id = l.id
           AND (ls.added_for_occurrence_id IS NULL OR ls.added_for_occurrence_id = lo.id)) AS students
  FROM lesson_occurrences lo
  JOIN lessons l ON l.id = lo.lesson_id
 WHERE lo.date BETWEEN '2026-12-21' AND '2027-01-08'
   AND lo.status = 'scheduled'
   AND l.status  = 'active'
   AND (lo.is_makeup OR (l.recurrence_type = 'occurrences' AND l.recurrence_count = 1))
 ORDER BY lo.date, l.start_time;


-- ============================================================
-- STEP 2 — record which lessons are affected (run the three statements
-- one at a time). If the first one says the table already exists, this
-- script has been run before: stop and check with STEP 6 instead.
-- ============================================================
CREATE TABLE xmas_shutdown_2026_occurrences AS
SELECT lo.id               AS occurrence_id,
       lo.status           AS old_status,
       lo.occurrence_notes AS old_notes,
       lo.is_makeup        AS is_makeup
  FROM lesson_occurrences lo
  JOIN lessons l ON l.id = lo.lesson_id
 WHERE lo.date BETWEEN '2026-12-21' AND '2027-01-08'
   AND lo.status = 'scheduled'
   AND l.status  = 'active';

ALTER TABLE xmas_shutdown_2026_occurrences ENABLE ROW LEVEL SECURITY;   -- no policies: nobody but the SQL editor can read it

SELECT count(*) AS lessons_to_cancel FROM xmas_shutdown_2026_occurrences;   -- must match the total of 1a


-- ============================================================
-- STEP 3 — cancel the lessons and add the note
-- ============================================================
UPDATE lesson_occurrences lo
   SET status = 'cancelled',
       occurrence_notes = CASE
         WHEN btrim(coalesce(x.old_notes, '')) = '' THEN 'Christmas shutdown period'
         ELSE 'Christmas shutdown period — ' || x.old_notes
       END
  FROM xmas_shutdown_2026_occurrences x
 WHERE x.occurrence_id = lo.id
   AND lo.status = 'scheduled';


-- ============================================================
-- STEP 4 — mark every student on those lessons "Teacher cancelled"
-- (the same mark "Cancel this lesson only" writes). Permanent students
-- plus anyone added for just that one lesson.
-- ============================================================
INSERT INTO attendance (lesson_occurrence_id, student_id, status, marked_at)
SELECT DISTINCT x.occurrence_id, ls.student_id, 'teacher_cancelled', now()
  FROM xmas_shutdown_2026_occurrences x
  JOIN lesson_occurrences lo ON lo.id = x.occurrence_id
  JOIN lesson_students    ls ON ls.lesson_id = lo.lesson_id
                            AND (ls.added_for_occurrence_id IS NULL OR ls.added_for_occurrence_id = lo.id)
ON CONFLICT (lesson_occurrence_id, student_id) DO NOTHING;


-- ============================================================
-- STEP 5 — give back the credit spent on any makeup lesson that was
-- booked in the period. (Does nothing if there are none, and never
-- returns the same credit twice.)
-- ============================================================
INSERT INTO lesson_credit_movements (student_id, delta, reason, note, occurrence_id, initiated_by_role)
SELECT m.student_id, 1, 'teacher_cancelled',
       'Christmas shutdown period — makeup credit returned', m.occurrence_id, 'admin'
  FROM lesson_credit_movements m
  JOIN xmas_shutdown_2026_occurrences x ON x.occurrence_id = m.occurrence_id
 WHERE m.reason = 'makeup_booked'
   AND m.delta  = -1
   AND NOT EXISTS (
         SELECT 1 FROM lesson_credit_movements r
          WHERE r.occurrence_id = m.occurrence_id
            AND r.student_id    = m.student_id
            AND r.delta > 0);


-- ============================================================
-- STEP 6 — verify (run each; expect what the comment says)
-- ============================================================
-- Nothing in the period is still scheduled (0 rows):
-- SELECT lo.date, count(*) FROM lesson_occurrences lo JOIN lessons l ON l.id = lo.lesson_id
--  WHERE lo.date BETWEEN '2026-12-21' AND '2027-01-08' AND lo.status = 'scheduled' AND l.status = 'active'
--  GROUP BY lo.date;
-- Cancelled with the note (same count as lessons_to_cancel):
-- SELECT count(*) FROM lesson_occurrences lo JOIN xmas_shutdown_2026_occurrences x ON x.occurrence_id = lo.id
--  WHERE lo.status = 'cancelled' AND lo.occurrence_notes LIKE 'Christmas shutdown period%';
-- The first lesson back is untouched (Mon 11 Jan 2027 should still show 'scheduled'):
-- SELECT status, count(*) FROM lesson_occurrences WHERE date = '2027-01-11' GROUP BY status;
-- Makeup credits returned (one row per makeup that had a credit spent):
-- SELECT student_id, delta, note, occurrence_id FROM lesson_credit_movements WHERE note LIKE 'Christmas shutdown period%';


-- ============================================================
-- STEP 7 — UNDO (only if the shutdown is called off or this was run by
-- mistake). Put the three statements back one at a time, then drop the
-- record table.
-- ============================================================
-- UPDATE lesson_occurrences lo SET status = x.old_status, occurrence_notes = x.old_notes
--   FROM xmas_shutdown_2026_occurrences x WHERE x.occurrence_id = lo.id AND lo.status = 'cancelled';
--
-- DELETE FROM attendance a USING xmas_shutdown_2026_occurrences x
--  WHERE a.lesson_occurrence_id = x.occurrence_id AND a.status = 'teacher_cancelled';
--
-- DELETE FROM lesson_credit_movements WHERE note = 'Christmas shutdown period — makeup credit returned';
--
-- DROP TABLE xmas_shutdown_2026_occurrences;
