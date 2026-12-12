/* ============================================================================
   FILE: server/lib/errors.js               LAYER: Helpers

   IN PLAIN ENGLISH
   Two special kinds of error, so the API can give a clear answer:
     ValidationError  "your request was wrong" (e.g. a point outside Singapore) → HTTP 400
     UpstreamError    "an outside service failed" (DataMall, routing, search)   → HTTP 502
   Anything else is a bug in our code → HTTP 500.
   ============================================================================ */

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.status = 400;
  }
}

export class UpstreamError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UpstreamError';
    this.status = 502;
  }
}

/** Not allowed here (e.g. changing the key on the hosted app). HTTP 403. */
export class ForbiddenError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ForbiddenError';
    this.status = 403;
  }
}

/** Too many requests from one visitor (or from everyone) in a short time. HTTP 429. */
export class TooManyRequestsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TooManyRequestsError';
    this.status = 429;
  }
}
