-- ============================================================
-- PATHFINDER PORTAL — ending lessons timed out; repair Ava Poree
--
-- Reported (Dec 2026): ending Ava Poree's enrolment left her lessons in
-- the calendar, "Cancel this + all future" timed out every time, and her
-- "Mark student inactive" task was due 15/09/2029.
--
-- What happened: a recurring series is generated years ahead, so ending
-- one means cancelling a couple of hundred occurrences. Done from the
-- browser that went through row-level security row by row and hit the
-- statement timeout. The old "Cancel this + all future" then marked the
-- LESSON cancelled even though the occurrences were not — which made the
-- checklist tick "End date set for lessons — verified" while the lessons
-- were still booked. The 2029 date is the placeholder for "last lesson +
-- 7 days"; it is re-dated only once the lessons have been ended, which
-- never got that far.
--
-- The page now (a) cancels through the function below, (b) falls back to
-- small batches if the function is not there, (c) marks the lesson
-- cancelled only after every occurrence is, and (d) no longer sets a
-- far-future placeholder date.
--
-- ⚠ RUN ONE STATEMENT AT A TIME and check each result.
-- ============================================================


-- ------------------------------------------------------------
-- 1. The function. Admins only (get_my_role()), one statement, no
--    per-row security checks. Cancels occurrences of the given
--    lessons from p_from (inclusive); returns how many it changed.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION cancel_occurrences_from(p_lesson_ids uuid[], p_from date)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE n integer;
BEGIN
  IF get_my_role() NOT IN ('superuser','admin') THEN
    RAISE EXCEPTION 'not_allowed';
  END IF;

  UPDATE lesson_occurrences
     SET status = 'cancelled'
   WHERE lesson_id = ANY(p_lesson_ids)
     AND date >= p_from
     AND status <> 'cancelled';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;

GRANT EXECUTE ON FUNCTION cancel_occurrences_from(uuid[], date) TO authenticated;

NOTIFY pgrst, 'reload schema';


-- ============================================================
-- 2. REPAIR AVA POREE
-- ============================================================

-- 2a. Look first. One row per lesson series of hers: its status, how many
--     lessons from today are still scheduled, and the last scheduled date.
--     Expect status "cancelled" with a last date years away.
SELECT l.id, l.instrument, l.status AS lesson_status,
       COUNT(*) FILTER (WHERE lo.status <> 'cancelled' AND lo.date >= CURRENT_DATE) AS still_scheduled,
       MAX(lo.date) FILTER (WHERE lo.status <> 'cancelled') AS last_scheduled
  FROM students s
  JOIN lesson_students ls ON ls.student_id = s.id AND ls.added_for_occurrence_id IS NULL
  JOIN lessons l ON l.id = ls.lesson_id
  LEFT JOIN lesson_occurrences lo ON lo.lesson_id = l.id
 WHERE s.first_name = 'Ava' AND s.last_name = 'Poree'
 GROUP BY l.id, l.instrument, l.status;

-- 2b. Cancel the lessons AFTER her last lesson. Replace 2026-12-31 with the
--     date of her last lesson — that lesson and earlier ones stay. (If she
--     leaves immediately, use today's date.)
UPDATE lesson_occurrences
   SET status = 'cancelled'
 WHERE lesson_id IN (
         SELECT ls.lesson_id FROM lesson_students ls
           JOIN students s ON s.id = ls.student_id
          WHERE s.first_name = 'Ava' AND s.last_name = 'Poree'
            AND ls.added_for_occurrence_id IS NULL)
   AND date > DATE '2026-12-31'
   AND status <> 'cancelled';

-- 2c. Re-date her "Mark student inactive" task to a week after that date.
UPDATE tasks
   SET due_date = DATE '2026-12-31' + 7
 WHERE subject_type = 'student'
   AND subject_id IN (SELECT id FROM students WHERE first_name = 'Ava' AND last_name = 'Poree')
   AND status = 'open'
   AND title ILIKE 'Mark student inactive%';

-- 2d. Check: 2a again — still_scheduled should now only cover lessons up to
--     her last date, and last_scheduled should equal it (or earlier).


-- ============================================================
-- 3. IS ANYONE ELSE HALF-ENDED? (optional)
--
-- Lessons marked cancelled that still have lessons scheduled far ahead —
-- the same state Ava was in. A student with a notice period legitimately
-- has a few weeks left, so only dates beyond four months are listed.
-- Anything it lists can be repaired the same way as 2b.
-- ============================================================
SELECT l.id, l.instrument,
       (SELECT string_agg(s.first_name || ' ' || s.last_name, ', ')
          FROM lesson_students ls JOIN students s ON s.id = ls.student_id
         WHERE ls.lesson_id = l.id AND ls.added_for_occurrence_id IS NULL) AS students,
       MAX(lo.date) AS last_scheduled
  FROM lessons l
  JOIN lesson_occurrences lo ON lo.lesson_id = l.id AND lo.status <> 'cancelled'
 WHERE l.status = 'cancelled'
 GROUP BY l.id, l.instrument
HAVING MAX(lo.date) > CURRENT_DATE + 120
 ORDER BY last_scheduled DESC;


-- ============================================================
-- REVERT (the function only; the page falls back to batches)
-- ============================================================
-- DROP FUNCTION IF EXISTS cancel_occurrences_from(uuid[], date);
