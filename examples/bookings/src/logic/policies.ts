export type Role = "guest" | "agent" | "owner" | "admin";

export type Actor = { id: string; role: Role };

type Base = { accountId: string; locale: string; requestId: string };

/** Nobody signed in: a guest browsing, pricing a stay, requesting a booking. */
export type Anonymous = Base & { actor: null };

/** Someone signed in. Policies narrow `ctx.scope` to this. */
export type Member = Base & { actor: Actor };

/** Who is calling. Your app's own type: the library only passes it along. Plain JSON: it travels with events. */
export type Scope = Anonymous | Member;

/**
 * Who may call a function at all. Plain sync functions over the scope, used as `authorize: staff`.
 * Type guards narrow `ctx.scope` in `handler`. Rules about one record go in `handler` (see bookings/bookings.ts).
 */
const role =
  (...roles: Role[]) =>
  (s: Scope): s is Member =>
    s.actor !== null && roles.includes(s.actor.role);

/** No sign-in needed: guests price stays and request bookings. */
export const anyone = () => true;

export const member = (s: Scope): s is Member => s.actor !== null;

export const staff = role("agent", "owner", "admin");

export const owner = role("owner", "admin");

export const agent = role("agent", "admin");
