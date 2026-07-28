import { HttpInterceptorFn } from '@angular/common/http';
import { API_BASE_URL } from './api.config';

/**
 * Free ngrok serves an HTML interstitial unless this header is present.
 * Only attach it for our Flask/ngrok API calls.
 */
export const ngrokSkipWarningInterceptor: HttpInterceptorFn = (req, next) => {
  if (!req.url.startsWith(API_BASE_URL)) {
    return next(req);
  }
  return next(
    req.clone({
      setHeaders: {
        'ngrok-skip-browser-warning': 'true',
      },
    })
  );
};
