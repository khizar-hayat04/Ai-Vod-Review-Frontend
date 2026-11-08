import QRCode from 'qrcode';

/** Absolute public profile URL for a player. */
export function publicProfileUrl(playerId: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/p/${encodeURIComponent(playerId)}`;
}

/** tracker.gg Valorant overview for a Riot ID handle (Name#TAG). */
export function trackerGgValorantUrl(handle: string): string {
  return `https://tracker.gg/valorant/profile/riot/${encodeURIComponent(handle)}/overview`;
}

/** Absolute public performance-card URL for a coach. */
export function publicCoachProfileUrl(coachId: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/c/${encodeURIComponent(coachId)}`;
}

/** Client-side QR as a PNG data URL pointing at the public profile. */
export async function generateProfileQrDataUrl(playerId: string): Promise<string> {
  return QRCode.toDataURL(publicProfileUrl(playerId), {
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 160,
    color: {
      dark: '#0a0a0a',
      light: '#f5f5f5',
    },
  });
}

/** Client-side QR pointing at the coach public performance card. */
export async function generateCoachProfileQrDataUrl(coachId: string): Promise<string> {
  return QRCode.toDataURL(publicCoachProfileUrl(coachId), {
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 160,
    color: {
      dark: '#0a0a0a',
      light: '#f5f5f5',
    },
  });
}
