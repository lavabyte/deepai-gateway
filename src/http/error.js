export class HttpError extends Error {
  constructor(status, code, message, options = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.expose = options.expose ?? status < 500;
    this.headers = options.headers;
  }
}

export function httpError(status, code, message, options) {
  return new HttpError(status, code, message, options);
}

export function badRequest(code, message) {
  return new HttpError(400, code, message);
}
