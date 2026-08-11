/**
 * Flask API base URL.
 * - localhost / 127.0.0.1 → http://localhost:5000/api
 * - Private LAN host (e.g. 192.168.x.x:3000) → http://{same-host}:5000/api
 * - Deployed frontend (Vercel, etc.) → production backend
 */
const PRODUCTION_API_BASE_URL = 'https://ai-vod-review-backend.vercel.app/api';

function isPrivateLanHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '127.0.0.1') return true;
  // RFC1918 / link-local — used when testing FE from another device on the LAN.
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  return false;
}

function resolveApiBaseUrl(): string {
  if (typeof window === 'undefined') {
    return 'http://localhost:5000/api';
  }
  const { hostname, protocol } = window.location;
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    return 'http://localhost:5000/api';
  }
  if (isPrivateLanHost(hostname)) {
    return `${protocol}//${hostname}:5000/api`;
  }
  return PRODUCTION_API_BASE_URL;
}

export const API_BASE_URL = resolveApiBaseUrl();
