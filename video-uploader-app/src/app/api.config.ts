declare global {
  interface Window {
    __VODLY_CONFIG__?: {
      apiBaseUrl?: string;
    };
  }
}

const configuredApiBaseUrl =
  typeof window === 'undefined' ? undefined : window.__VODLY_CONFIG__?.apiBaseUrl;

/** Local development uses the Angular proxy; Pages builds load the public Render URL. */
export const API_BASE_URL = (configuredApiBaseUrl || '/api').replace(/\/+$/, '');
