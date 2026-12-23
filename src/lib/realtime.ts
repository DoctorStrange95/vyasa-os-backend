import type { Server } from 'socket.io';

// Push a live event to one signed-in user (every device they have open).
// Each socket joins `user:<id>` on connect; see index.ts.
let io: Server | null = null;
export function setRealtime(server: Server) { io = server; }
export function notifyUser(userId: number, event: string, payload: unknown) {
  io?.to(`user:${userId}`).emit(event, payload);
}

/** Whether this person has Vyasa open right now (any device), so live alerts can reach them. */
export function isOnline(userId: number): boolean {
  return (io?.of('/').adapter.rooms.get(`user:${userId}`)?.size ?? 0) > 0;
}

/** Who has Vyasa open right now: distinct signed-in people with a live connection, by role. */
export function onlineNow(): { total: number; byRole: Record<string, number> } {
  const people = new Map<number, string>();
  if (io) for (const socket of io.of('/').sockets.values()) {
    const u = (socket as unknown as { user?: { userId: number; role: string } }).user;
    if (u) people.set(u.userId, u.role);
  }
  const byRole: Record<string, number> = {};
  for (const role of people.values()) byRole[role] = (byRole[role] ?? 0) + 1;
  return { total: people.size, byRole };
}
