import { writeFile } from 'node:fs/promises';
import path from 'node:path';

const configuredUrl = process.env.VODLY_API_BASE_URL?.trim();
if (!configuredUrl) {
  throw new Error('VODLY_API_BASE_URL must be set to the HTTPS Render API URL ending in /api.');
}

let apiUrl;
try {
  apiUrl = new URL(configuredUrl);
} catch {
  throw new Error('VODLY_API_BASE_URL must be a valid HTTPS Render API URL.');
}

if (
  apiUrl.protocol !== 'https:' ||
  !apiUrl.hostname.endsWith('.onrender.com') ||
  apiUrl.pathname.replace(/\/+$/, '') !== '/api' ||
  apiUrl.username ||
  apiUrl.password ||
  apiUrl.search ||
  apiUrl.hash
) {
  throw new Error('VODLY_API_BASE_URL must be https://<service>.onrender.com/api with no credentials or query.');
}

const outputPath = path.resolve('dist/video-uploader-app/browser/runtime-config.js');
const runtimeConfig = `window.__VODLY_CONFIG__ = Object.freeze(${JSON.stringify({
  apiBaseUrl: `${apiUrl.origin}/api`,
})});\n`;

await writeFile(outputPath, runtimeConfig, 'utf8');
console.log(`Wrote public API configuration for ${apiUrl.hostname}.`);
