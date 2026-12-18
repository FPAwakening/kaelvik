import { HttpException } from "@nestjs/common";

/** Every error leaves the server in this one shape. */
export class ApiError extends HttpException {
  constructor(status: number, code: string, message: string, retryable = false) {
    super({ code, message, retryable }, status);
  }
}
