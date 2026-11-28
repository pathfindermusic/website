// ============================================================
// Netlify Function: ticket-admin   (signed-in admins only)
//
// The ticket-sales page's actions that need the server:
//   resend   email an order's tickets again (optionally to a corrected
//            address, with corrected names — the PDF is rebuilt)
//   check    ask eWAY again about an unpaid order (a buyer who paid but
//            whose return page never loaded) and issue the tickets if
//            it was approved
//   refund   mark a paid order refunded AFTER you have refunded it in
//            MYeWAY (or handed the cash back); its tickets become void
//            and cannot be admitted
//   cashSale record a sale paid in cash at reception: creates the order,
//            issues the tickets exactly as an online payment would and
//            emails the PDF. The price comes from the event.
//   pdf      the tickets of a paid order as a PDF (base64), to print
//
// POST { action, orderId, to?, purchaserName?, performerName?, note? }
// POST { action: 'cashSale', eventId, name, email, performer, quantity }
//   Authorization: Bearer <the admin's Supabase access token>
// ============================================================
'use strict';
const T = require('./lib/tickets');

// online orders stop at T.MAX_PER_ORDER; a family paying cash at reception can take up to
// the database limit (ticket_orders.quantity CHECK).
const MAX_CASH_QTY = 20;

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return T.json(405, { error: 'Method not allowed' });

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return T.json(400, { error: 'Invalid request body' }); }

  let cfg;
  try { cfg = T.loadConfig(); }
  catch (e) { return T.json(500, { error: 'Server misconfigured — ' + e.message }); }
  const db = T.makeDb(cfg);

  try {
    const token = (event.headers?.authorization || event.headers?.Authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) return T.json(401, { error: 'Not signed in.' });
    const user = await db.user(token);
    if (!user) return T.json(401, { error: 'Your session has expired — please sign in again.' });

    // ---------------- cash sale at reception (no existing order) ----------------
    if (body.action === 'cashSale') return await cashSale(cfg, db, user, body);

    if (!T.isUuid(body.orderId)) return T.json(400, { error: 'orderId is required.' });
    const order = await db.orderById(body.orderId);
    if (!order) return T.json(404, { error: 'Order not found.' });
    const ev = await db.event(order.event_id);
    if (!T.canManage(user, ev)) return T.json(403, { error: 'You can’t manage ticket sales for this event.' });

    // ---------------- resend ----------------
    if (body.action === 'resend') {
      if (order.status !== 'paid') return T.json(409, { error: `This order is ${order.status} — it has no tickets to send.` });
      const fields = {};
      if (body.purchaserName !== undefined) {
        const n = T.cleanText(body.purchaserName, 120);
        if (!n) return T.json(400, { error: 'The purchaser name can’t be empty.' });
        if (n !== order.purchaser_name) fields.purchaser_name = n;
      }
      if (body.performerName !== undefined) {
        const n = T.cleanText(body.performerName, 120);
        if (!n) return T.json(400, { error: 'The performer name can’t be empty.' });
        if (n !== order.performer_name) fields.performer_name = n;
      }
      let to = body.to === undefined ? null : String(body.to).trim().toLowerCase();
      if (to !== null && !T.isValidEmail(to)) return T.json(400, { error: 'That email address is not valid.' });
      if (to === order.purchaser_email) to = null;
      if (Object.keys(fields).length) await db.patch(`ticket_orders?id=eq.${order.id}`, fields);

      const fresh = await db.orderById(order.id);
      const sent = await T.sendOrderEmail(cfg, db, fresh, ev, { by: user.id, to });
      if (!sent.ok) return T.json(502, { error: 'The email could not be sent: ' + sent.error });
      return T.json(200, { sent: true, to: to || fresh.purchaser_email });
    }

    // ---------------- check ----------------
    if (body.action === 'check') {
      if (order.payment_method === 'cash') return T.json(409, { error: 'This was a cash sale — there is no eWAY payment to check.' });
      let res;
      try { res = await T.settleAndDeliver(cfg, db, order); }
      catch (e) { return T.json(502, { error: 'Could not reach eWAY: ' + e.message }); }
      const fresh = await db.orderById(order.id);
      return T.json(200, {
        state: res.state, issued: !!res.issued, emailed: !!fresh.emailed_at,
        message: res.state === 'paid' ? (res.issued ? 'Payment confirmed — tickets issued and emailed.' : 'This order is already paid.')
               : res.state === 'failed' ? 'eWAY reports the payment was not approved.'
               : res.state === 'refunded' ? 'This order was refunded.'
               : 'eWAY has no completed payment for this order.',
      });
    }

    // ---------------- pdf (to print) ----------------
    if (body.action === 'pdf') {
      if (order.status !== 'paid') return T.json(409, { error: `This order is ${order.status} — it has no tickets to print.` });
      const tickets = await db.ticketsOf(order.id);
      if (!tickets.length) return T.json(409, { error: 'This order has no tickets yet.' });
      const pdf = await T.buildTicketsPdf({ order, event: ev, tickets, site: cfg.site });
      return T.json(200, { filename: `Pathfinder-Tickets-${order.order_no}.pdf`, pdf: pdf.toString('base64') });
    }

    // ---------------- refund ----------------
    if (body.action === 'refund') {
      if (order.status !== 'paid') return T.json(409, { error: `Only a paid order can be marked refunded (this one is ${order.status}).` });
      const note = T.cleanText(body.note, 400);
      await db.patch(`ticket_orders?id=eq.${order.id}&status=eq.paid`, {
        status: 'refunded',
        status_note: (`Marked refunded by ${user.email || user.id}` + (note ? ': ' + note : '')).slice(0, 500),
      });
      return T.json(200, { refunded: true });
    }

    return T.json(400, { error: 'Unknown action.' });
  } catch (err) {
    console.error('ticket-admin:', err.message);
    return T.json(500, { error: err.message });
  }
};

// ------------------------------------------------------------
// A sale paid in cash at reception. The ticket numbers, QR codes,
// emailed PDF, check-in and refund rules are the online ones: the order
// is created, then issued through the same ticket_issue_order() that an
// approved eWAY payment uses (so it is atomic and can't issue twice).
// ------------------------------------------------------------
async function cashSale(cfg, db, user, body) {
  if (!T.isUuid(body.eventId)) return T.json(400, { error: 'Please choose an event.' });
  const ev = await db.event(body.eventId);
  if (!ev) return T.json(404, { error: 'Event not found.' });
  if (!T.canManage(user, ev)) return T.json(403, { error: 'You can’t manage ticket sales for this event.' });
  if (!T.onSale(ev)) {
    return T.json(409, { error: 'Tickets for this event are not on sale. Switch on “Sell tickets online” under Events → Edit (and check the event date), then try again.' });
  }

  const name      = T.cleanText(body.name, 120);
  const email     = String(body.email ?? '').trim().toLowerCase();
  const performer = T.cleanText(body.performer, 120);
  const quantity  = Number(body.quantity);
  const bad = [];
  if (!name) bad.push('the buyer’s name');
  if (!T.isValidEmail(email)) bad.push('a valid email address');
  if (!performer) bad.push('the performer’s name');
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_CASH_QTY) {
    bad.push(`a number of tickets from 1 to ${MAX_CASH_QTY}`);
  }
  if (bad.length) return T.json(400, { error: 'Please enter ' + bad.join(', ') + '.' });

  // a double-click, or the same form sent twice: one sale, not two
  const since = new Date(Date.now() - 60000).toISOString();
  const dup = await db.get(
    `ticket_orders?event_id=eq.${ev.id}&payment_method=eq.cash&sold_by=eq.${user.id}` +
    `&purchaser_email=eq.${encodeURIComponent(email)}&performer_name=eq.${encodeURIComponent(performer)}` +
    `&quantity=eq.${quantity}&created_at=gte.${encodeURIComponent(since)}&select=order_no&limit=1`);
  if (dup.length) {
    return T.json(409, { error: `This sale was just recorded as order ${dup[0].order_no}. Nothing was added — find it in the Orders list.` });
  }

  const unit = ev.ticket_price_cents;
  let order = null;
  for (let attempt = 0; attempt < 6 && !order; attempt++) {
    try {
      order = await db.insert('ticket_orders', {
        order_no: T.newOrderNo(), event_id: ev.id,
        purchaser_name: name, purchaser_email: email, performer_name: performer,
        quantity, unit_price_cents: unit, total_cents: unit * quantity,
        payment_method: 'cash', sold_by: user.id,
      });
    } catch (e) {
      if (e.status !== 409) throw e;            // order number clash → try another
    }
  }
  if (!order) throw new Error('Could not allocate an order number.');

  const note = `Cash received at reception — recorded by ${user.email || user.id}`.slice(0, 500);
  let issued;
  try {
    issued = await db.rpc('ticket_issue_order', {
      p_order: order.id, p_txn: null, p_response: 'CASH', p_message: 'Cash received at reception',
    });
  } catch (e) {
    await db.patch(`ticket_orders?id=eq.${order.id}&status=eq.pending`, {
      status: 'failed', status_note: ('Cash sale could not issue tickets: ' + e.message).slice(0, 500),
    }).catch(() => {});
    throw e;
  }
  if (issued !== true) return T.json(500, { error: 'The tickets could not be issued. Nothing was recorded — please try again.' });
  await db.patch(`ticket_orders?id=eq.${order.id}`, { status_note: note }).catch(() => {});

  const fresh = await db.orderById(order.id);
  const sent = await T.sendOrderEmail(cfg, db, fresh, ev, { by: user.id });
  return T.json(200, {
    orderId: order.id, orderNo: order.order_no, quantity, totalCents: unit * quantity,
    emailed: sent.ok, emailError: sent.ok ? null : sent.error, to: email,
  });
}
