/** Typed application error translated to an HTTP response by the server. */
export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
  }

  static badRequest(message: string, code = "BAD_REQUEST"): AppError {
    return new AppError(400, code, message);
  }

  static notFound(message: string, code = "NOT_FOUND"): AppError {
    return new AppError(404, code, message);
  }

  static conflict(message: string, code = "CONFLICT"): AppError {
    return new AppError(409, code, message);
  }

  static forbidden(message: string, code = "FORBIDDEN"): AppError {
    return new AppError(403, code, message);
  }

  static unprocessable(message: string, code = "UNPROCESSABLE"): AppError {
    return new AppError(422, code, message);
  }

  static serviceUnavailable(message: string, code = "SERVICE_UNAVAILABLE"): AppError {
    return new AppError(503, code, message);
  }

  static tooManyRequests(message: string, code = "RATE_LIMITED"): AppError {
    return new AppError(429, code, message);
  }
}
