import { randomBytes } from 'crypto';

// ─── Calls inside Vyasa (phone / video consults) ─────────────────────────────
// Each phone or video booking gets a private call room. Doctor and patient join
// it in the browser; neither sees the other's phone number. See routes/calls.ts.

/** A fresh, unguessable room name. */
export const newCallRoom = () => randomBytes(9).toString('base64url');

/** The room's path in the app (for buttons inside Vyasa). */
export const callPath = (room: string) => `/call/${room}`;

/** The room's full link (for emails and alerts). */
export const callUrl = (room: string) => `${(process.env.FRONTEND_URL || 'https://app.vyasaa.com').replace(/\/$/, '')}${callPath(room)}`;
