import type { Server } from 'socket.io';

// Push a live event to one signed-in user (every device they have open).
// Each socket joins `user:<id>` on connect; see index.ts.
let io: Server | null = null;
export function setRealtime(server: Server) { io = server; }
export function notifyUser(userId: number, event: string, payload: unknown) {
  io?.to(`user:${userId}`).emit(event, payload);
}
