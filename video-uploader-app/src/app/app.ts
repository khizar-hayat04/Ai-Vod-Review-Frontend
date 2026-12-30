import { Component, inject } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { BackendConnectionService } from './backend-connection.service';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet],
  templateUrl: './app.html',
  styleUrl: './app.css'
})
export class App {
  protected readonly backendConnection = inject(BackendConnectionService);
}
