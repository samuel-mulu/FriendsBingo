import { PaymentProvider } from '@prisma/client';
import {
  isWithinRetireGrace,
  normalizeAccountNumber,
  resolveAccountSuffix,
  resolveTelebirrLast4,
  retireGraceEndsAt,
} from './deposit-account.util';

const HOUR = 60 * 60 * 1000;

describe('deposit-account.util', () => {
  describe('resolveTelebirrLast4', () => {
    it('prefers the explicit value', () => {
      expect(resolveTelebirrLast4(' 3287 ', '0911111111')).toBe('3287');
    });

    it('derives the last 4 digits of the account number', () => {
      expect(resolveTelebirrLast4(null, '+251 952 723 287')).toBe('3287');
      expect(resolveTelebirrLast4('', '0952723287')).toBe('3287');
    });
  });

  describe('resolveAccountSuffix (same rules as the old Verify.ET helpers)', () => {
    it('CBE: explicit with 8+ digits wins, last 8 digits', () => {
      expect(
        resolveAccountSuffix(
          PaymentProvider.CBE,
          '9912345678',
          '1000000000000',
        ),
      ).toBe('12345678');
    });

    it('CBE: short explicit value falls back to the account number', () => {
      expect(
        resolveAccountSuffix(PaymentProvider.CBE, '123', '1000187654321'),
      ).toBe('87654321');
    });

    it('CBE: null when nothing resolves to 8 digits', () => {
      expect(resolveAccountSuffix(PaymentProvider.CBE, null, '1234567')).toBe(
        null,
      );
    });

    it('BOA: 5 digits', () => {
      expect(resolveAccountSuffix(PaymentProvider.BOA, null, '123456789')).toBe(
        '56789',
      );
    });

    it('Telebirr and Awash have no suffix', () => {
      expect(
        resolveAccountSuffix(PaymentProvider.TELEBIRR, '12345678', '0911'),
      ).toBe(null);
      expect(
        resolveAccountSuffix(PaymentProvider.AWASH, '12345678', '01320000'),
      ).toBe(null);
    });
  });

  describe('isWithinRetireGrace', () => {
    const now = new Date('2026-12-15T12:00:00.000Z');

    it('accepts 23 h after deactivation and rejects at 24 h and 25 h', () => {
      expect(
        isWithinRetireGrace(new Date(now.getTime() - 23 * HOUR), now),
      ).toBe(true);
      expect(
        isWithinRetireGrace(new Date(now.getTime() - 24 * HOUR), now),
      ).toBe(false);
      expect(
        isWithinRetireGrace(new Date(now.getTime() - 25 * HOUR), now),
      ).toBe(false);
    });

    it('is false for a never-deactivated account', () => {
      expect(isWithinRetireGrace(null, now)).toBe(false);
    });

    it('retireGraceEndsAt is deactivation + 24 h', () => {
      expect(retireGraceEndsAt(now).toISOString()).toBe(
        '2026-12-16T12:00:00.000Z',
      );
    });
  });

  describe('normalizeAccountNumber', () => {
    it('accepts Ethiopian mobile numbers for Telebirr, digits only', () => {
      expect(
        normalizeAccountNumber(PaymentProvider.TELEBIRR, '0912 345 678'),
      ).toEqual({ ok: true, value: '0912345678' });
      expect(
        normalizeAccountNumber(PaymentProvider.TELEBIRR, '+251712345678'),
      ).toEqual({ ok: true, value: '251712345678' });
    });

    it('rejects a non-mobile Telebirr number', () => {
      expect(
        normalizeAccountNumber(PaymentProvider.TELEBIRR, '0112345678').ok,
      ).toBe(false);
    });

    it('requires 8 to 20 digits for banks', () => {
      expect(
        normalizeAccountNumber(PaymentProvider.CBE, '1000-1234-5678'),
      ).toEqual({ ok: true, value: '100012345678' });
      expect(normalizeAccountNumber(PaymentProvider.BOA, '1234567').ok).toBe(
        false,
      );
    });
  });
});
