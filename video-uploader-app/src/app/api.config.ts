/**
 * Flask API base for local development.
 * - localhost / 127.0.0.1 → http://localhost:5000/api
 * - LAN host (e.g. 192.168.x.x:3000) → http://{same-host}:5000/api
 */
function resolveApiBaseUrl(): string {
  if (typeof window === 'undefined') {
    return 'http://localhost:5000/api';
  }
  const { hostname, protocol } = window.location;
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    return 'http://localhost:5000/api';
  }
  return `${protocol}//${hostname}:5000/api`;
}

export const API_BASE_URL = resolveApiBaseUrl();
