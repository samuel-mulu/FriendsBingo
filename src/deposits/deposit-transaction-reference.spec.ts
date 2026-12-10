import { DepositApprovalMode, PaymentProvider } from '@prisma/client';
import {
  canonicalizeDepositTransactionRef,
  resolveDepositTransactionRef,
} from './deposit-transaction-reference';

describe('canonicalizeDepositTransactionRef', () => {
  const cbeReceiptBaseUrl = 'https://mbreciept.cbe.com.et/receipt';

  function canonicalize(
    transactionRef: string,
    provider: PaymentProvider = PaymentProvider.CBE,
    approvalMode: DepositApprovalMode = DepositApprovalMode.MANUAL,
  ) {
    return canonicalizeDepositTransactionRef({
      provider,
      approvalMode,
      transactionRef,
      cbeReceiptBaseUrl,
    });
  }

  it('normalizes a legacy CBE FT reference in manual mode', () => {
    expect(canonicalize(' ft26152zn0xy ')).toBe('FT26152ZN0XY');
  });

  it('uppercases a CBE mobile receipt token in manual mode', () => {
    expect(canonicalize('fHCxyU3pPQIUBir8hu')).toBe('FHCXYU3PPQIUBIR8HU');
  });

  it('uppercases any CBE manual reference, not only FT ones', () => {
    expect(canonicalize('dfe8v9no7e')).toBe('DFE8V9NO7E');
  });

  it('gives the same canonical ref as Telebirr for the same letters', () => {
    expect(canonicalize('dfE8v9no7e')).toBe(
      canonicalize(
        'dfE8v9no7e',
        PaymentProvider.TELEBIRR,
        DepositApprovalMode.LOCAL,
      ),
    );
  });

  it('canonicalizes path and query URLs to the same uppercase token', () => {
    const token = 'fHCxyU3pPQIUBir8hu';

    expect(canonicalize(`${cbeReceiptBaseUrl}/${token}?utm_source=share`)).toBe(
      'FHCXYU3PPQIUBIR8HU',
    );
    expect(canonicalize(`https://mbreciept.cbe.com.et/?id=${token}`)).toBe(
      'FHCXYU3PPQIUBIR8HU',
    );
  });

  it('keeps the typed token as the original value', () => {
    expect(
      resolveDepositTransactionRef({
        provider: PaymentProvider.CBE,
        approvalMode: DepositApprovalMode.MANUAL,
        transactionRef: `${cbeReceiptBaseUrl}/fHCxyU3pPQIUBir8hu`,
        cbeReceiptBaseUrl,
      }),
    ).toEqual({
      canonical: 'FHCXYU3PPQIUBIR8HU',
      original: 'fHCxyU3pPQIUBir8hu',
    });
  });

  it('rejects non-official CBE receipt URLs', () => {
    expect(
      canonicalize('https://example.com/receipt/fHCxyU3pPQIUBir8hu'),
    ).toBeNull();
    expect(
      canonicalize('https://mbreciept.cbe.com.et/other/fHCxyU3pPQIUBir8hu'),
    ).toBeNull();
  });

  it('does not allow URLs for CBE automatic mode', () => {
    expect(
      canonicalize(
        `${cbeReceiptBaseUrl}/fHCxyU3pPQIUBir8hu`,
        PaymentProvider.CBE,
        DepositApprovalMode.AUTOMATIC,
      ),
    ).toBeNull();
  });

  it('does not allow URLs for other manual providers', () => {
    expect(
      canonicalize(
        `${cbeReceiptBaseUrl}/fHCxyU3pPQIUBir8hu`,
        PaymentProvider.TELEBIRR,
        DepositApprovalMode.MANUAL,
      ),
    ).toBeNull();
  });

  it('keeps existing uppercase normalization outside CBE manual mode', () => {
    expect(
      canonicalize(
        'dfE8v9no7e',
        PaymentProvider.TELEBIRR,
        DepositApprovalMode.AUTOMATIC,
      ),
    ).toBe('DFE8V9NO7E');
  });
});
