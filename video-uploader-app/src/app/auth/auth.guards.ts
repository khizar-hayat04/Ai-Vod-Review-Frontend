import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { AuthService } from './auth.service';

/** Resolves once AuthService has finished restoring the session. */
async function waitForInit(auth: AuthService): Promise<void> {
  if (!auth.initializing()) return;
  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (!auth.initializing()) {
        clearInterval(timer);
        resolve();
      }
    }, 20);
  });
}

export const authGuard: CanActivateFn = async () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  await waitForInit(auth);
  return auth.isLoggedIn() ? true : router.createUrlTree(['/login']);
};

export const playerGuard: CanActivateFn = async () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  await waitForInit(auth);
  if (!auth.isLoggedIn()) return router.createUrlTree(['/login']);
  return auth.role() === 'player' ? true : router.createUrlTree(['/']);
};

export const coachGuard: CanActivateFn = async () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  await waitForInit(auth);
  if (!auth.isLoggedIn()) return router.createUrlTree(['/login']);
  return auth.role() === 'coach' ? true : router.createUrlTree(['/']);
};

export const guestOnlyGuard: CanActivateFn = async () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  await waitForInit(auth);
  return auth.isLoggedIn() ? router.createUrlTree(['/']) : true;
};
