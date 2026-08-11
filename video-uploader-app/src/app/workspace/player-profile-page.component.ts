import { Component } from '@angular/core';
import { PlayerProfileComponent } from '../profile/player-profile.component';

@Component({
  selector: 'app-player-profile-page',
  standalone: true,
  imports: [PlayerProfileComponent],
  template: `<app-player-profile [embedded]="true" />`,
})
export class PlayerProfilePageComponent {}
