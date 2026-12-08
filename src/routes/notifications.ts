import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import sql from '../db';

const router = Router();
router.use(requireAuth);

// GET /notifications — list recent notifications for current user
router.get('/', async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  try {
    // Everything not cleared (read or not) — notifications stay until the user clears them.
    const rows = await sql`
      SELECT * FROM notifications
      WHERE user_id = ${userId} AND cleared_at IS NULL
      ORDER BY created_at DESC
      LIMIT 60
    `;
    res.json(rows.map(r => ({
      id: r.id,
      type: r.type,
      title: r.title,
      message: r.message,
      entityType: r.entity_type,
      entityId: r.entity_id,
      read: r.read,
      link: r.link ?? '',
      createdAt: r.created_at,
    })));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// PATCH /notifications/read-all — mark all as read
router.patch('/read-all', async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  try {
    await sql`UPDATE notifications SET read = true WHERE user_id = ${userId} AND read = false`;
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// PATCH /notifications/clear-all — remove them all from the bell
router.patch('/clear-all', async (req: Request, res: Response) => {
  try {
    await sql`UPDATE notifications SET cleared_at = NOW(), read = true WHERE user_id = ${req.user!.userId} AND cleared_at IS NULL`;
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// PATCH /notifications/:id/clear — remove one from the bell
router.patch('/:id/clear', async (req: Request, res: Response) => {
  try {
    await sql`UPDATE notifications SET cleared_at = NOW(), read = true WHERE id = ${Number(req.params.id)} AND user_id = ${req.user!.userId}`;
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// PATCH /notifications/:id/read — mark one as read
router.patch('/:id/read', async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  try {
    await sql`UPDATE notifications SET read = true WHERE id = ${Number(req.params.id)} AND user_id = ${userId}`;
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

export default router;
