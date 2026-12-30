import { Routes } from '@angular/router';
import { LandingComponent } from './landing.component';
import { HostComponent } from './host.component';
import { GuestUploadComponent } from './guest-upload.component';
import { SessionWatchComponent } from './session/session-watch.component';
import { HostLiveComponent } from './session/host-live.component';
import { LoginComponent } from './auth/login.component';
import { SignupComponent } from './auth/signup.component';
import { WorkspaceShellComponent } from './workspace/workspace-shell.component';
import { WorkspaceHomeRedirectComponent } from './workspace/workspace-home-redirect.component';
import { WorkspaceComponent } from './workspace/workspace.component';
import { WorkspaceStudentComponent } from './workspace/workspace-student.component';
import { WorkspaceCalendarPageComponent } from './workspace/workspace-calendar-page.component';
import { WorkspaceTeamsPageComponent } from './workspace/workspace-teams-page.component';
import { TeamAnalysisComponent } from './workspace/team-analysis.component';
import { TeamRosterComponent } from './workspace/team-roster.component';
import { LiveWatchComponent } from './session/live-watch.component';
import { AttachGameplayComponent } from './session/attach-gameplay.component';
import { WorkspaceImprovementComponent } from './workspace/workspace-improvement.component';
import { WorkspaceSessionsComponent } from './workspace/workspace-sessions.component';
import { MyCoachesComponent } from './my-coaches/my-coaches.component';
import { MyCoachesCoachComponent } from './my-coaches/my-coaches-coach.component';
import { PlayerNotesComponent } from './workspace/player-notes.component';
import { PlayerWatchLaterComponent } from './workspace/player-watch-later.component';
import { PlayerGameplaysComponent } from './workspace/player-gameplays.component';
import { PlayerProfilePageComponent } from './workspace/player-profile-page.component';
import { SoloWaitingComponent } from './session/solo-waiting.component';
import { SessionEditorPageComponent } from './session/session-editor-page.component';
import { SettingsComponent } from './settings/settings.component';
import { WorkspaceNotificationsComponent } from './notifications/workspace-notifications.component';
import { ProfileHubComponent } from './profile/profile-hub.component';
import { PublicProfileComponent } from './profile/public-profile.component';
import { PublicCoachProfileComponent } from './coaches/public-coach-profile.component';
import { authGuard, coachGuard, guestOnlyGuard, playerGuard } from './auth/auth.guards';

export const routes: Routes = [
  { path: '', component: LandingComponent },
  { path: 'login', component: LoginComponent, canActivate: [guestOnlyGuard] },
  { path: 'signup', component: SignupComponent, canActivate: [guestOnlyGuard] },
  // Public shareable cards — no auth.
  { path: 'p/:playerId', component: PublicProfileComponent },
  { path: 'c/:coachId', component: PublicCoachProfileComponent },
  { path: 'host', component: HostComponent, canActivate: [authGuard, coachGuard] },
  { path: 'host/:sessionId', component: HostComponent, canActivate: [authGuard, coachGuard] },
  {
    path: 'workspace',
    component: WorkspaceShellComponent,
    canActivate: [authGuard],
    children: [
      { path: '', pathMatch: 'full', component: WorkspaceHomeRedirectComponent },
      // Coach
      {
        path: 'students',
        component: WorkspaceComponent,
        canActivate: [coachGuard],
      },
      {
        path: 'students/:playerId',
        component: WorkspaceStudentComponent,
        canActivate: [coachGuard],
      },
      {
        path: 'sessions',
        component: WorkspaceSessionsComponent,
        canActivate: [coachGuard],
      },
      {
        path: 'notifications',
        component: WorkspaceNotificationsComponent,
        canActivate: [authGuard],
      },
      {
        path: 'calendar',
        component: WorkspaceCalendarPageComponent,
        canActivate: [coachGuard],
      },
      {
        path: 'teams/:teamId/analysis',
        component: TeamAnalysisComponent,
        canActivate: [coachGuard],
      },
      {
        path: 'teams/:teamId',
        component: TeamRosterComponent,
        canActivate: [playerGuard],
      },
      {
        path: 'teams',
        component: WorkspaceTeamsPageComponent,
        canActivate: [authGuard],
      },
      {
        path: 'improvement',
        component: WorkspaceImprovementComponent,
        canActivate: [coachGuard],
      },
      // Player
      {
        path: 'coaches',
        component: MyCoachesComponent,
        canActivate: [playerGuard],
      },
      {
        path: 'coaches/:coachId',
        component: MyCoachesCoachComponent,
        canActivate: [playerGuard],
      },
      {
        path: 'watch-later',
        component: PlayerWatchLaterComponent,
        canActivate: [playerGuard],
      },
      {
        path: 'gameplays',
        component: PlayerGameplaysComponent,
        canActivate: [playerGuard],
      },
      {
        path: 'profile',
        component: PlayerProfilePageComponent,
        canActivate: [playerGuard],
      },
      {
        path: 'notes',
        component: PlayerNotesComponent,
        canActivate: [playerGuard],
      },
      // Legacy detail path
      {
        path: 'student/:playerId',
        redirectTo: 'students/:playerId',
        pathMatch: 'full',
      },
    ],
  },
  // Legacy player routes → workspace shell
  { path: 'my-coaches', redirectTo: 'workspace/coaches', pathMatch: 'full' },
  {
    path: 'my-coaches/coach/:coachId',
    redirectTo: 'workspace/coaches/:coachId',
    pathMatch: 'full',
  },
  {
    path: 'profile',
    component: ProfileHubComponent,
    canActivate: [authGuard],
  },
  // Players: Riot / game accounts. Coaches: account settings without Riot ID.
  { path: 'settings', component: SettingsComponent, canActivate: [authGuard] },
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
    path: 'session/:sessionId/review',
    component: SessionWatchComponent,
    canActivate: [authGuard, coachGuard],
  },
  {
    path: 'session/:sessionId/solo-waiting',
    component: SoloWaitingComponent,
    canActivate: [authGuard, playerGuard],
  },
  {
    path: 'session/:sessionId/live-watch',
    component: LiveWatchComponent,
    canActivate: [authGuard, coachGuard],
  },
  {
    path: 'session/:sessionId/attach-gameplay',
    component: AttachGameplayComponent,
    canActivate: [authGuard, coachGuard],
  },
  {
    path: 'session/:sessionId/editor',
    component: SessionEditorPageComponent,
    canActivate: [authGuard, coachGuard],
  },
  {
    path: 'session/:sessionId/host-live',
    component: HostLiveComponent,
    canActivate: [authGuard, coachGuard],
  },
  { path: '**', redirectTo: '' },
];
