import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: string | string[] = 'Internal server error';
    let errorCode = 'INTERNAL_ERROR';

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const resBody = exception.getResponse();
      if (typeof resBody === 'object' && resBody !== null) {
        message = (resBody as any).message || exception.message;
        errorCode = (resBody as any).errorCode || exception.name;
      } else {
        message = resBody as string;
      }
    } else if ((exception as any)?.code) {
      // Handle PostgreSQL constraint errors cleanly
      const pgCode = (exception as any).code;
      if (pgCode === '23505') {
        status = HttpStatus.CONFLICT;
        message = 'Duplicate record violates unique constraint';
        errorCode = 'DUPLICATE_ENTRY';
      } else if (pgCode === '23503') {
        status = HttpStatus.BAD_REQUEST;
        message = 'Referenced entity does not exist';
        errorCode = 'FOREIGN_KEY_VIOLATION';
      }
    }

    if (status >= 500) {
      this.logger.error(
        `[${request.method}] ${request.url} -> ${status}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    response.status(status).json({
      success: false,
      statusCode: status,
      errorCode,
      message,
      timestamp: new Date().toISOString(),
      path: request.url,
    });
  }
}
