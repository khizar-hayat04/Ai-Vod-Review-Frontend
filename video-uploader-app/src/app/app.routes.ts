import { Routes } from '@angular/router';
import { LandingComponent } from './landing.component';
import { HostComponent } from './host.component';
import { GuestUploadComponent } from './guest-upload.component';
import { SessionWatchComponent } from './session/session-watch.component';
import { HostLiveComponent } from './session/host-live.component';
import { LoginComponent } from './auth/login.component';
import { SignupComponent } from './auth/signup.component';
import { WorkspaceComponent } from './workspace/workspace.component';
import { WorkspaceStudentComponent } from './workspace/workspace-student.component';
import { SoloWaitingComponent } from './session/solo-waiting.component';
import { authGuard, coachGuard, guestOnlyGuard, playerGuard } from './auth/auth.guards';

export const routes: Routes = [
  { path: '', component: LandingComponent },
  { path: 'login', component: LoginComponent, canActivate: [guestOnlyGuard] },
  { path: 'signup', component: SignupComponent, canActivate: [guestOnlyGuard] },
  { path: 'host', component: HostComponent, canActivate: [authGuard, coachGuard] },
  { path: 'host/:sessionId', component: HostComponent, canActivate: [authGuard, coachGuard] },
  {
    path: 'workspace',
    component: WorkspaceComponent,
    canActivate: [authGuard, coachGuard],
  },
  {
    path: 'workspace/student/:playerId',
    component: WorkspaceStudentComponent,
    canActivate: [authGuard, coachGuard],
  },
  { path: 'guest', component: GuestUploadComponent, canActivate: [authGuard, playerGuard] },
  {
    path: 'upload/:sessionId',
    component: GuestUploadComponent,
    canActivate: [authGuard, playerGuard],
  },
  {
    path: 'session/:sessionId/watch',
    component: SessionWatchComponent,
    canActivate: [authGuard, playerGuard],
  },
  {
    path: 'session/:sessionId/solo-waiting',
    component: SoloWaitingComponent,
    canActivate: [authGuard, playerGuard],
  },
  {
    path: 'session/:sessionId/host-live',
    component: HostLiveComponent,
    canActivate: [authGuard, coachGuard],
  },
  { path: '**', redirectTo: '' },
];
