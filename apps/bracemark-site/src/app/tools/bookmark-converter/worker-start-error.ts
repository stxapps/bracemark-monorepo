// The converter's worker never ran: its script was refused, or threw before it could
// take a message. The one failure worth another try on the main thread.
export class WorkerStartError extends Error {}
