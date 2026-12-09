// The Worker's one error type: an HTTP status and a message the page shows.
export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
