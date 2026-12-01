/**
 * SSRF and sender-key checks for clone wake (no database).
 * SAMPLE keys and URLs only — not real routine secrets.
 */
import { describe, it, expect } from 'vitest';
import { parseWakeUrl, isPrivateOrReservedIp, validateSenderKey, WakeUrlError } from '../lib/clone-wake/ssrf';

const SAMPLE_URL = 'https://api2.cursor.sh/automations/webhook/samp13wake01';
const SAMPLE_KEY = 'crsr_SAMPLE_test_key_not_real_0001';
const SAMPLE_WHSEC = 'whsec_SAMPLE_test_key_not_real_0001';

describe('SSRF and URL/key validation', () => {
  it('accepts only the Grok Bot webhook host, https, port 443, and a webhook path', () => {
    expect(parseWakeUrl(SAMPLE_URL).href).toBe(SAMPLE_URL);
    const bad = [
      ['http://api2.cursor.sh/automations/webhook/samp13wake01', 'url_not_https'],
      ['https://example.com/automations/webhook/samp13wake01', 'host_not_allowed'],
      ['https://evil.api2.cursor.sh/automations/webhook/samp13wake01', 'host_not_allowed'],
      ['https://api2.cursor.sh:8443/automations/webhook/samp13wake01', 'url_port'],
      ['https://user:pass@api2.cursor.sh/automations/webhook/samp13wake01', 'url_userinfo'],
      ['https://api2.cursor.sh/automations/webhook/samp13wake01?x=1', 'url_query'],
      ['https://api2.cursor.sh/other/samp13wake01', 'url_path'],
      ['https://127.0.0.1/automations/webhook/samp13wake01', 'host_not_allowed'],
      ['https://localhost/automations/webhook/samp13wake01', 'host_not_allowed'],
    ] as const;
    for (const [url, code] of bad) {
      try {
        parseWakeUrl(url);
        throw new Error(`expected ${code} for a rejected URL`);
      } catch (err) {
        expect(err).toBeInstanceOf(WakeUrlError);
        expect((err as WakeUrlError).code).toBe(code);
      }
    }
  });

  it('rejects private IPs', () => {
    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('10.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('192.168.1.1')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('::1')).toBe(true);
    expect(isPrivateOrReservedIp('fc00::1')).toBe(true);
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
  });

  it('accepts a Grok Bot routine sender key, including a whsec_ prefix', () => {
    expect(validateSenderKey(SAMPLE_WHSEC)).toBe(SAMPLE_WHSEC);
    expect(validateSenderKey('WHSEC_SAMPLE_test_key_not_real_0001')).toBe('WHSEC_SAMPLE_test_key_not_real_0001');
    expect(validateSenderKey(`  ${SAMPLE_KEY}  `)).toBe(SAMPLE_KEY);
    expect(validateSenderKey(SAMPLE_KEY)).toBe(SAMPLE_KEY);
    expect(() => validateSenderKey('short')).toThrow(WakeUrlError);
    expect(() => validateSenderKey('has spaces_in_the_key__')).toThrow(WakeUrlError);
    expect(() => validateSenderKey('x'.repeat(15))).toThrow(WakeUrlError);
    expect(() => validateSenderKey('x'.repeat(1001))).toThrow(WakeUrlError);
    expect(() => validateSenderKey(null)).toThrow(WakeUrlError);
  });
});
