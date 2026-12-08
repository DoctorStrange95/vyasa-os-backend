import { Router, Request, Response } from 'express';
import sql from '../db';
import { requireAuth } from '../middleware/auth';

// A pharmacy's / lab's numbers for the last 7, 30 or 90 days: orders and sales
// by day (India time), how fast they reply, how often quotes are accepted
// (also when the patient compared), top medicines / tests, and — pharmacies —
// what their stock is worth and how much is close to expiry.
const router = Router();
const CHOSEN = ['confirmed', 'ready', 'out_for_delivery', 'sample_collected', 'completed'];

router.get('/partner/analytics', requireAuth, async (req: Request, res: Response) => {
  const role = req.user?.role;
  if (role !== 'pharmacy' && role !== 'lab') { res.status(403).json({ error: 'Only for pharmacy and lab accounts' }); return; }
  const me = req.user!.userId;
  const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  try {
    // Day boundaries in India time; the window ends today.
    const [{ start }] = await sql`SELECT ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - ${days - 1}::int)::text AS start`;

    const byDay = await sql`
      WITH d AS (SELECT generate_series(${start}::date, (NOW() AT TIME ZONE 'Asia/Kolkata')::date, '1 day')::date AS day)
      SELECT d.day::text AS day,
        (SELECT COUNT(*)::int FROM partner_orders o WHERE o.partner_id = ${me} AND (o.created_at AT TIME ZONE 'Asia/Kolkata')::date = d.day) AS received,
        (SELECT COUNT(*)::int FROM partner_orders o WHERE o.partner_id = ${me} AND o.status = 'completed' AND (o.completed_at AT TIME ZONE 'Asia/Kolkata')::date = d.day) AS completed,
        (SELECT COALESCE(SUM(o.quote_total), 0)::int FROM partner_orders o WHERE o.partner_id = ${me} AND o.status = 'completed' AND (o.completed_at AT TIME ZONE 'Asia/Kolkata')::date = d.day) AS sales,
        (SELECT COALESCE(SUM(b.total), 0)::int FROM partner_bills b WHERE b.partner_id = ${me} AND b.voided_at IS NULL AND (b.created_at AT TIME ZONE 'Asia/Kolkata')::date = d.day) AS counter
      FROM d ORDER BY d.day`;
    // Counter billing (walk-in sales), not cancelled.
    const [cb] = await sql`
      SELECT COUNT(*)::int AS n, COALESCE(SUM(total), 0)::int AS total FROM partner_bills
      WHERE partner_id = ${me} AND voided_at IS NULL AND (created_at AT TIME ZONE 'Asia/Kolkata')::date >= ${start}::date`;

    const [k] = await sql`
      SELECT
        COUNT(*)::int AS received,
        COUNT(*) FILTER (WHERE quote_total IS NOT NULL)::int AS quoted,
        COUNT(*) FILTER (WHERE quote_total IS NOT NULL AND status = ANY(${CHOSEN}::text[]))::int AS accepted,
        COUNT(*) FILTER (WHERE status = 'declined')::int AS declined,
        COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
        COUNT(*) FILTER (WHERE group_id IS NOT NULL)::int AS compared,
        COUNT(*) FILTER (WHERE group_id IS NOT NULL AND status = ANY(${CHOSEN}::text[]))::int AS compared_won,
        COUNT(*) FILTER (WHERE status = 'not_chosen')::int AS compared_lost,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM quoted_at - created_at)) FILTER (WHERE quoted_at IS NOT NULL) AS reply_secs,
        COUNT(*) FILTER (WHERE quoted_at IS NOT NULL)::int AS reply_n
      FROM partner_orders
      WHERE partner_id = ${me} AND (created_at AT TIME ZONE 'Asia/Kolkata')::date >= ${start}::date`;

    const [done] = await sql`
      SELECT COUNT(*)::int AS completed, COALESCE(SUM(quote_total), 0)::int AS sales,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM completed_at - COALESCE(confirmed_at, created_at)))
          FILTER (WHERE confirmed_at IS NOT NULL) AS turnaround_secs,
        COUNT(*) FILTER (WHERE confirmed_at IS NOT NULL)::int AS turnaround_n
      FROM partner_orders
      WHERE partner_id = ${me} AND status = 'completed' AND (completed_at AT TIME ZONE 'Asia/Kolkata')::date >= ${start}::date`;

    // What sold: each medicine / test on orders the patient confirmed, in the window.
    const top = await sql`
      SELECT INITCAP(LOWER(TRIM(COALESCE(NULLIF(i->>'drug', ''), i->>'name')))) AS name, COUNT(*)::int AS n
      FROM partner_orders o, jsonb_array_elements(o.items) WITH ORDINALITY AS t(i, k)
      WHERE o.partner_id = ${me} AND o.status = ANY(${CHOSEN}::text[])
        AND (o.created_at AT TIME ZONE 'Asia/Kolkata')::date >= ${start}::date
        AND COALESCE(NULLIF(i->>'drug', ''), i->>'name', '') <> ''
        -- skip lines the business said it didn't have
        AND COALESCE(o.quote_items->>((t.k - 1)::int), 'true') <> 'false'
      GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 8`;

    let stock = null;
    if (role === 'pharmacy') {
      const [s] = await sql`
        SELECT
          COALESCE(SUM(b.qty * COALESCE(b.purchase_price, 0)) FILTER (WHERE b.expiry IS NULL OR b.expiry >= CURRENT_DATE), 0)::int AS cost_value,
          COALESCE(SUM(b.qty * COALESCE(b.mrp, i.mrp, 0)) FILTER (WHERE b.expiry IS NULL OR b.expiry >= CURRENT_DATE), 0)::int AS mrp_value,
          COALESCE(SUM(b.qty * COALESCE(b.mrp, i.mrp, 0)) FILTER (WHERE b.expiry >= CURRENT_DATE AND b.expiry <= CURRENT_DATE + 90), 0)::int AS expiring_value,
          COUNT(DISTINCT i.id) FILTER (WHERE b.expiry >= CURRENT_DATE AND b.expiry <= CURRENT_DATE + 90 AND b.qty > 0)::int AS expiring_items,
          COALESCE(SUM(b.qty * COALESCE(b.mrp, i.mrp, 0)) FILTER (WHERE b.expiry < CURRENT_DATE), 0)::int AS expired_value,
          COUNT(DISTINCT i.id) FILTER (WHERE b.expiry < CURRENT_DATE AND b.qty > 0)::int AS expired_items,
          COUNT(DISTINCT b.id) FILTER (WHERE b.qty > 0 AND b.purchase_price IS NULL)::int AS batches_without_cost
        FROM partner_items i JOIN partner_batches b ON b.item_id = i.id
        WHERE i.partner_id = ${me} AND NOT i.archived AND b.qty > 0`;
      const [low] = await sql`
        SELECT COUNT(*)::int AS n FROM (
          SELECT i.id, i.reorder_level, COALESCE(SUM(b.qty) FILTER (WHERE b.expiry IS NULL OR b.expiry >= CURRENT_DATE), 0) AS q
          FROM partner_items i LEFT JOIN partner_batches b ON b.item_id = i.id
          WHERE i.partner_id = ${me} AND NOT i.archived GROUP BY i.id, i.reorder_level) x
        WHERE x.q = 0 OR (x.reorder_level > 0 AND x.q < x.reorder_level)`;
      stock = {
        costValue: s.cost_value, mrpValue: s.mrp_value, expiringValue: s.expiring_value, expiringItems: s.expiring_items,
        expiredValue: s.expired_value, expiredItems: s.expired_items, batchesWithoutCost: s.batches_without_cost, lowOrOut: low.n,
      };
    }

    res.json({
      days, start,
      byDay: byDay.map(r => ({ day: r.day, received: r.received, completed: r.completed, sales: r.sales, counter: r.counter })),
      totals: {
        received: k.received, quoted: k.quoted, accepted: k.accepted, declined: k.declined, cancelled: k.cancelled,
        completed: done.completed, sales: done.sales, counterBills: cb.n, counterSales: cb.total,
        compared: k.compared, comparedWon: k.compared_won, comparedLost: k.compared_lost,
        replyMinutes: k.reply_secs == null ? null : Math.round(Number(k.reply_secs) / 60), replyN: k.reply_n,
        turnaroundHours: done.turnaround_secs == null ? null : Math.round(Number(done.turnaround_secs) / 360) / 10, turnaroundN: done.turnaround_n,
      },
      top: top.map(t => ({ name: t.name as string, count: t.n as number })),
      stock,
    });
  } catch (e: any) {
    console.error('[partner analytics]', e);
    res.status(500).json({ error: 'Could not load your numbers' });
  }
});

export default router;
