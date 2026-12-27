export function formatPhone(phone: string | null) {
  if (!phone) return '';
  if (phone === 'guest') return 'Guest Mode';
  const countryCodeLength = phone.length > 10 ? phone.length - 10 : 0;
  const countryCode = countryCodeLength ? `+${phone.slice(0, countryCodeLength)}` : '';
  return `${countryCode} ******${phone.slice(-4)}`;
}

export function normalizePhone(phone: string | null) {
  if (phone === 'guest') return 'guest';
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return digits.length === 10 ? `91${digits}` : digits;
}

export function isValidPhone(phone: string | null) {
  if (phone === 'guest') return true;
  const cleaned = normalizePhone(phone);
  return cleaned.length >= 10;
}

export function getPhoneVariants(phone: string | null): string[] {
  if (!phone) return [];
  if (phone === 'guest') return ['guest'];
  const digits = normalizePhone(phone);
  if (!digits) return [];
  const variants = new Set<string>([digits]);
  if (digits.length === 12 && digits.startsWith('91')) {
    variants.add(digits.slice(2));
    variants.add(`+${digits}`);
  }
  return Array.from(variants);
}

/** An email account's stand-in for a phone number (see lib/emailAuth.ts on the server): no real number looks like it. */
export const isStandIn = (phone: string | null | undefined) => /^910\d{9}$/.test(String(phone || ''));
