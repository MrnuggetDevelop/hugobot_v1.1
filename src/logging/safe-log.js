const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const BEARER = /\bBearer\s+[^\s,;]+/gi;
const TOKENISH = /\b(?:access_token|refresh_token|client_secret|user_code)=?[^\s&;,]*/gi;

export function sanitizeLogMessage(input) {
  const text = String(input ?? '');
  return text
    .replace(EMAIL, '[E-Mail]')
    .replace(BEARER, 'Bearer [redacted]')
    .replace(TOKENISH, '[redacted]')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .slice(0, 500);
}

export function friendlyError(error) {
  const message = String(error?.message || error || '').toLowerCase();
  if (message.includes('does this account own minecraft') || message.includes('does not own minecraft') || message.includes('failed to obtain profile') || message.includes('minecraft profile')) {
    return 'Für dieses Microsoft-Konto wurde kein Java Edition Profil gefunden.';
  }
  if (message.includes('user declined') || message.includes('authorization_declined') || message.includes('cancelled') || message.includes('canceled')) return 'Microsoft-Anmeldung wurde abgebrochen. Du kannst sie erneut starten.';
  if (message.includes('expired_token') || message.includes('invalid_grant') || message.includes('invalid token')) return 'Microsoft-Anmeldung abgelaufen. Bitte erneut anmelden.';
  if (message.includes('xbox') || message.includes('xsts') || message.includes('minecraft services')) return 'Microsoft-/Xbox-Anmeldung fehlgeschlagen. Prüfe, ob das Konto ein Xbox-Profil und Minecraft Java besitzt, und versuche es erneut.';
  if (message.includes('timed out') || message.includes('timeout')) return 'Zeitüberschreitung beim Verbindungsaufbau.';
  if (message.includes('econnrefused') || message.includes('enotfound') || message.includes('getaddrinfo')) {
    return 'Serveradresse nicht erreichbar. Prüfe Adresse und Port in den Einstellungen.';
  }
  if (message.includes('socket hang up') || message.includes('socketclosed')) return 'Die Verbindung zum Server wurde beendet.';
  const detail = sanitizeLogMessage(error?.message || error);
  const code = /^[A-Z0-9_]{2,40}$/.test(String(error?.code || '')) ? ` (${error.code})` : '';
  return detail ? `Technischer Verbindungsfehler${code}: ${detail}` : 'Verbindung fehlgeschlagen. Ursache nicht verfügbar.';
}
