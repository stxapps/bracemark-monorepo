// The Argon2id worker never ran: its script was refused, or threw before it could
// take a message. Kept apart from an error the derivation itself reported, because
// only this one is worth another try on the main thread (argon2.ts).
//
// A module of its own, and NOT part of argon2-worker-client: argon2.ts needs the
// class statically, and that import would pull the worker chunk into the browser
// extension, whose build stubs the client out (its wxt.config.ts).
export class WorkerStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerStartError';
  }
}
