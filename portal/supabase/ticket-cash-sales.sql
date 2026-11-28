-- ============================================================
-- PATHFINDER PORTAL — Cash ticket sales at reception (migration #52)
--
-- Run each numbered STEP ONE STATEMENT AT A TIME in the Supabase SQL
-- editor, BEFORE deploying the updated portal/ticket-sales.html and
-- netlify/functions/ticket-admin.js + lib/tickets.js. Safe to re-run.
-- Needs ticket-sales.sql (migration #46) to have been run already.
--
-- How it works
--   * An admin opens Ticket sales → "Record cash sale", types the
--     buyer's name, email, performer and number of tickets, confirms the
--     cash was received, and the Portal issues the tickets exactly as
--     if the buyer had paid online: the same order, the same unique
--     ticket numbers and QR codes, the same emailed PDF, the same door
--     check-in, the same refund (void) rules.
--   * The only difference is on the order: payment_method = 'cash' and
--     sold_by = the admin who took the money. There is no eWAY payment.
--   * The price always comes from the event, never from the browser.
--
--   ticket_orders  + payment_method ('eway' | 'cash'), + sold_by
--
-- Existing orders become payment_method = 'eway' (what they all were).
-- ============================================================


-- ============================================================
-- STEP 1 — the two columns
-- ============================================================
ALTER TABLE ticket_orders
  ADD COLUMN IF NOT EXISTS payment_method text NOT NULL DEFAULT 'eway',
  ADD COLUMN IF NOT EXISTS sold_by        uuid;


-- ============================================================
-- STEP 2 — constraints (run the four statements one at a time)
--   * only the two known methods
--   * a cash order always says who took the cash
-- ============================================================
ALTER TABLE ticket_orders DROP CONSTRAINT IF EXISTS ticket_orders_payment_method_chk;

ALTER TABLE ticket_orders
  ADD CONSTRAINT ticket_orders_payment_method_chk CHECK (payment_method IN ('eway','cash'));

ALTER TABLE ticket_orders DROP CONSTRAINT IF EXISTS ticket_orders_cash_sold_by_chk;

ALTER TABLE ticket_orders
  ADD CONSTRAINT ticket_orders_cash_sold_by_chk CHECK (payment_method <> 'cash' OR sold_by IS NOT NULL);


-- ============================================================
-- STEP 3 — order guard: same as before, plus the payment method and
-- the seller can never be changed after the order exists (a cash order
-- can't be turned into a card one, or the other way round).
-- ============================================================
CREATE OR REPLACE FUNCTION ticket_orders_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.purchaser_name  := btrim(NEW.purchaser_name);
    NEW.purchaser_email := lower(btrim(NEW.purchaser_email));
    NEW.performer_name  := btrim(NEW.performer_name);
    NEW.status          := 'pending';
    NEW.paid_at         := NULL;
    NEW.send_count      := 0;
    NEW.updated_at      := now();
    RETURN NEW;
  END IF;

  IF NEW.order_no         IS DISTINCT FROM OLD.order_no
  OR NEW.event_id         IS DISTINCT FROM OLD.event_id
  OR NEW.quantity         IS DISTINCT FROM OLD.quantity
  OR NEW.unit_price_cents IS DISTINCT FROM OLD.unit_price_cents
  OR NEW.total_cents      IS DISTINCT FROM OLD.total_cents
  OR NEW.payment_method   IS DISTINCT FROM OLD.payment_method
  OR NEW.sold_by          IS DISTINCT FROM OLD.sold_by
  OR NEW.created_at       IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'order_locked: what was bought cannot be changed — refund the order and sell again';
  END IF;

  NEW.purchaser_name  := btrim(NEW.purchaser_name);
  NEW.purchaser_email := lower(btrim(NEW.purchaser_email));
  NEW.performer_name  := btrim(NEW.performer_name);
  NEW.updated_at      := now();

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status = 'refunded' THEN
      RAISE EXCEPTION 'order_locked: a refunded order is final';
    END IF;
    IF OLD.status = 'paid' AND NEW.status <> 'refunded' THEN
      RAISE EXCEPTION 'order_locked: a paid order can only be refunded';
    END IF;
    IF NEW.status = 'paid' AND NEW.paid_at IS NULL THEN
      NEW.paid_at := now();
    END IF;
  END IF;
  RETURN NEW;
END;
$$;


-- ============================================================
-- STEP 4 — verify (run each; expect what the comment says)
-- ============================================================
-- SELECT column_name FROM information_schema.columns
--  WHERE table_name = 'ticket_orders' AND column_name IN ('payment_method','sold_by');   -- 2 rows
-- SELECT conname FROM pg_constraint
--  WHERE conname IN ('ticket_orders_payment_method_chk','ticket_orders_cash_sold_by_chk'); -- 2 rows
-- SELECT payment_method, count(*) FROM ticket_orders GROUP BY 1;                          -- every existing order: eway

-- ------------------------------------------------------------
-- Revert (only if the feature has to come out; cash orders already
-- recorded would then look like unpaid card orders, so refund/void them first):
-- ALTER TABLE ticket_orders DROP CONSTRAINT IF EXISTS ticket_orders_cash_sold_by_chk;
-- ALTER TABLE ticket_orders DROP CONSTRAINT IF EXISTS ticket_orders_payment_method_chk;
-- ALTER TABLE ticket_orders DROP COLUMN IF EXISTS sold_by, DROP COLUMN IF EXISTS payment_method;
-- …and re-run STEP 5 of ticket-sales.sql to restore the original guard.
-- ------------------------------------------------------------
