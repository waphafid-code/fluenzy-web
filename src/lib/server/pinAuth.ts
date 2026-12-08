import crypto from 'crypto';

/**
 * Verifies x-researcher-pin in constant time by comparing SHA-256 digests via timingSafeEqual.
 */
export function verifyResearcherPin(
  request: Request,
  configuredPin: string,
  { minLength = 8 }: { minLength?: number } = {}
): boolean {
  const cleanConfigured = configuredPin.trim();
  const providedPin = (request.headers.get('x-researcher-pin') || '').trim();
  if (cleanConfigured.length < minLength || !providedPin) {
    return false;
  }

  const configuredDigest = crypto.createHash('sha256').update(cleanConfigured).digest();
  const providedDigest = crypto.createHash('sha256').update(providedPin).digest();
  return crypto.timingSafeEqual(configuredDigest, providedDigest);
}
