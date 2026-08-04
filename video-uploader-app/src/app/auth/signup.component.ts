import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { AppHeaderComponent } from '../shared/app-header/app-header.component';
import { AuthService } from './auth.service';
import { UserRole } from './profile.model';

@Component({
  selector: 'app-signup',
  standalone: true,
  imports: [FormsModule, RouterLink, AppHeaderComponent],
  templateUrl: './signup.component.html',
  styleUrl: './auth.css',
})
export class SignupComponent {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);

  readonly selectedRole = signal<UserRole | null>(null);

  displayName = '';
  email = '';
  password = '';

  readonly error = signal<string | null>(null);
  readonly submitting = signal(false);

  chooseRole(role: UserRole): void {
    this.selectedRole.set(role);
    this.error.set(null);
  }

  backToRole(): void {
    this.selectedRole.set(null);
    this.error.set(null);
  }

  async submit(): Promise<void> {
    this.error.set(null);

    const role = this.selectedRole();
    if (!role) {
      this.error.set('Choose Coach or Player to continue.');
      return;
    }
    if (!this.displayName.trim() || !this.email.trim() || !this.password) {
      this.error.set('All fields are required.');
      return;
    }
    if (this.password.length < 6) {
      this.error.set('Password must be at least 6 characters.');
      return;
    }

    this.submitting.set(true);
    try {
      await this.auth.signUp({
        email: this.email.trim(),
        password: this.password,
        displayName: this.displayName.trim(),
        role,
      });
      await this.router.navigate(['/']);
    } catch (err: unknown) {
      console.error('Signup failed:', err);
      this.error.set(this.extractErrorMessage(err));
    } finally {
      this.submitting.set(false);
    }
  }

  private extractErrorMessage(err: unknown): string {
    if (typeof err === 'string') return err;
    if (err && typeof err === 'object') {
      const message = (err as { message?: unknown }).message;
      if (typeof message === 'string' && message.length > 0) return message;
      try {
        return JSON.stringify(err);
      } catch {
        return String(err);
      }
    }
    return String(err);
  }
}
