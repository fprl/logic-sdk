// Who is calling: your own types, the library only passes them along. The policies below narrow them.

export type User = { id: string; role: "customer" | "staff" };

/** Nobody signed in. */
type VisitorScope = { kind: "visitor" };

/** A signed-in customer or staff member. The role is the user's: it comes from your users table. */
export type UserScope = { kind: "user"; user: User };

/** The app acting on its own, like a cron: no user, and the job's name. A request's scope is never one. */
type SystemScope = { kind: "system"; job: string };

export type Scope = VisitorScope | UserScope | SystemScope;

export const asSystem = (job: string): SystemScope => ({ kind: "system", job });

// Policies: who may call a function at all, as `authorize: signedIn`. Plain sync checks over the scope.

export const anyone = () => true;

export const signedIn = (scope: Scope): scope is UserScope => scope.kind === "user";

export const staff = (scope: Scope): scope is UserScope => signedIn(scope) && scope.user.role === "staff";

export const system = (scope: Scope): scope is SystemScope => scope.kind === "system";

/** Staff, or the system acting on its own (a cron). */
export const staffOrSystem = (scope: Scope) => staff(scope) || system(scope);
