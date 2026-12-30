import { HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { finalize, tap } from 'rxjs';
import { API_BASE_URL } from './api.config';
import { BackendConnectionService } from './backend-connection.service';

export const backendConnectionInterceptor: HttpInterceptorFn = (request, next) => {
  if (!request.url.startsWith(API_BASE_URL)) return next(request);

  const connection = inject(BackendConnectionService);
  let unavailable = false;
  connection.beginRequest();

  return next(request).pipe(
    tap({
      error: (error: unknown) => {
        unavailable =
          error instanceof HttpErrorResponse &&
          (error.status === 0 || error.status >= 500);
      },
    }),
    finalize(() => connection.endRequest(unavailable))
  );
};
