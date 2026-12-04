import { ConfigService } from '@nestjs/config';
import { PaymentProvider } from '@prisma/client';
import type { VerifyEtService } from '../verify-et/verify-et.service';
import type { VerifyDepositResult } from '../verify-et/verify-et.types';
import { ChekiClient, type ChekiVerifyResult } from './cheki.client';
import { ChekiDepositVerifier } from './cheki-deposit-verifier';
import { DepositVerifierService } from './deposit-verifier.service';

const BASE_ENV: Record<string, string> = {
  CHEKI_BASE_URL: 'https://cheki.example.com',
  CHEKI_API_KEY: 'cheki-key-0123456789',
  VERIFY_ET_API_KEY: 'verify-et-key',
  TELEBIRR_SETTLEMENT_ACCOUNT: '0911223287',
  TELEBIRR_RECEIVER_NAME: 'Friends Bingo',
  CBE_SETTLEMENT_ACCOUNT: '1000123456789',
  BOA_SETTLEMENT_ACCOUNT: '123456789',
};

const VERIFY_ET_RESULT: VerifyDepositResult = {
  verified: true,
  amount: '100',
  settlementMatched: true,
  rawResponse: { verifier: 'verify.et' },
};

function setup(
  env: Record<string, string | undefined> = BASE_ENV,
  answer?: ChekiVerifyResult,
) {
  const config = { get: (key: string) => env[key] } as unknown as ConfigService;
  const client = new ChekiClient(config);
  const verifySpy = jest
    .spyOn(client, 'verify')
    .mockResolvedValue(
      answer ?? { kind: 'unavailable', reason: 'not mocked', raw: {} },
    );
  const verifyEt = {
    verifyDeposit: jest.fn().mockResolvedValue(VERIFY_ET_RESULT),
  } as unknown as VerifyEtService & { verifyDeposit: jest.Mock };
  const service = new DepositVerifierService(
    config,
    new ChekiDepositVerifier(client, config),
    verifyEt,
  );
  return { service, verifySpy, verifyEt };
}

const input = (provider: PaymentProvider, reference = 'DGS1BJ2WJ3') => ({
  provider,
  reference,
  amount: '100',
});

const receipt = (fields: Record<string, unknown>): ChekiVerifyResult => ({
  kind: 'receipt',
  receipt: { verified: true, ...fields },
  raw: { success: true, verified: true, ...fields },
});

describe('DepositVerifierService with cheki', () => {
  it('approves a Telebirr receipt paid to a settlement account', async () => {
    const { service, verifySpy, verifyEt } = setup(
      BASE_ENV,
      receipt({
        settledAmount: 100,
        receiverName: 'Someone',
        receiverAccount: '2519****3287',
      }),
    );
    const result = await service.verifyDeposit(input(PaymentProvider.TELEBIRR));
    expect(verifySpy).toHaveBeenCalledWith({
      bank: 'telebirr',
      reference: 'DGS1BJ2WJ3',
    });
    expect(result).toMatchObject({
      verified: true,
      amount: '100',
      settlementMatched: true,
    });
    expect(result.errorCode).toBeUndefined();
    expect(verifyEt.verifyDeposit).not.toHaveBeenCalled();
  });

  it('flags a receipt paid to someone else as a settlement mismatch', async () => {
    const { service } = setup(
      BASE_ENV,
      receipt({
        settledAmount: 100,
        receiverName: 'Other',
        receiverAccount: '2519****0000',
      }),
    );
    const result = await service.verifyDeposit(input(PaymentProvider.TELEBIRR));
    expect(result).toMatchObject({
      verified: true,
      settlementMatched: false,
      errorCode: 'SETTLEMENT_MISMATCH',
    });
  });

  it('sends CBE with the last 8 and BOA with the last 5 settlement digits', async () => {
    const { service, verifySpy } = setup(
      BASE_ENV,
      receipt({ amount: 100, receiverName: 'X', receiverAccount: '1****6789' }),
    );
    await service.verifyDeposit(input(PaymentProvider.CBE, 'FT26SAMPLE01'));
    await service.verifyDeposit(input(PaymentProvider.BOA, 'FT26SAMPLE02'));
    expect(verifySpy).toHaveBeenNthCalledWith(1, {
      bank: 'cbe',
      reference: 'FT26SAMPLE01',
      accountNumber: '23456789',
    });
    expect(verifySpy).toHaveBeenNthCalledWith(2, {
      bank: 'boa',
      reference: 'FT26SAMPLE02',
      accountNumber: '56789',
    });
  });

  it('rejects a receipt the bank does not confirm, without falling back', async () => {
    const { service, verifyEt } = setup(BASE_ENV, {
      kind: 'rejected',
      code: 'notFound',
      message: 'Receipt not found.',
      raw: {},
    });
    const result = await service.verifyDeposit(input(PaymentProvider.TELEBIRR));
    expect(result).toMatchObject({
      verified: false,
      errorCode: 'INVALID_TRANSACTION',
    });
    expect(verifyEt.verifyDeposit).not.toHaveBeenCalled();
  });

  it('falls back to verify.et when cheki is unavailable', async () => {
    const { service, verifyEt } = setup(BASE_ENV, {
      kind: 'unavailable',
      reason: 'HTTP 502',
      raw: {},
    });
    const result = await service.verifyDeposit(input(PaymentProvider.TELEBIRR));
    expect(verifyEt.verifyDeposit).toHaveBeenCalledTimes(1);
    expect(result).toBe(VERIFY_ET_RESULT);
  });

  it('sends Awash to verify.et, since cheki needs the share link', async () => {
    const { service, verifySpy, verifyEt } = setup();
    await service.verifyDeposit(input(PaymentProvider.AWASH));
    expect(verifySpy).not.toHaveBeenCalled();
    expect(verifyEt.verifyDeposit).toHaveBeenCalledTimes(1);
  });

  it('reports unavailable when cheki is down and the fallback is off', async () => {
    const { service, verifyEt } = setup(
      { ...BASE_ENV, CHEKI_FALLBACK_TO_VERIFY_ET: 'false' },
      { kind: 'unavailable', reason: 'timeout', raw: {} },
    );
    const result = await service.verifyDeposit(
      input(PaymentProvider.CBE, 'FT26SAMPLE01'),
    );
    expect(result).toMatchObject({
      verified: false,
      errorCode: 'VERIFICATION_UNAVAILABLE',
    });
    expect(verifyEt.verifyDeposit).not.toHaveBeenCalled();
  });

  it('uses verify.et alone when cheki is not configured or verify_et is chosen', async () => {
    for (const env of [
      { ...BASE_ENV, CHEKI_BASE_URL: '' },
      { ...BASE_ENV, DEPOSIT_VERIFIER: 'verify_et' },
    ]) {
      const { service, verifySpy, verifyEt } = setup(env);
      await service.verifyDeposit(input(PaymentProvider.TELEBIRR));
      expect(verifySpy).not.toHaveBeenCalled();
      expect(verifyEt.verifyDeposit).toHaveBeenCalledTimes(1);
    }
  });

  it('resumes an existing verify.et request on verify.et', async () => {
    const { service, verifySpy, verifyEt } = setup();
    await service.verifyDeposit({
      ...input(PaymentProvider.TELEBIRR),
      existingRequestId: 'req-1',
    });
    expect(verifySpy).not.toHaveBeenCalled();
    expect(verifyEt.verifyDeposit).toHaveBeenCalledTimes(1);
  });
});

describe('ChekiClient', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  function client() {
    const env: Record<string, string> = BASE_ENV;
    return new ChekiClient({
      get: (key: string) => env[key],
    } as unknown as ConfigService);
  }

  function respond(status: number, body: Record<string, unknown>) {
    global.fetch = jest.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(body),
    });
  }

  it.each([
    [200, { success: true, verified: true, amount: 5 }, 'receipt'],
    [200, { success: true, verified: false, parsed: true }, 'rejected'],
    [200, { success: true, verified: true, decodedOnly: true }, 'rejected'],
    [422, { success: false, code: 'notFound', error: 'x' }, 'rejected'],
    [422, { success: false, code: 'gate:status', error: 'x' }, 'rejected'],
    [422, { success: false, code: 'unreadable', error: 'x' }, 'unavailable'],
    [400, { success: false, error: 'bad ref' }, 'rejected'],
    [502, { success: false, error: 'blocked' }, 'unavailable'],
    [429, { success: false, error: 'slow down' }, 'unavailable'],
    [401, { success: false, error: 'Unauthorized.' }, 'unavailable'],
  ])('HTTP %i %j is %s', async (status, body, kind) => {
    respond(status, body);
    const result = await client().verify({
      bank: 'telebirr',
      reference: 'DGS1BJ2WJ3',
    });
    expect(result.kind).toBe(kind);
  });

  it('treats a network failure as unavailable', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const result = await client().verify({ bank: 'cbe', reference: 'FT1' });
    expect(result).toMatchObject({
      kind: 'unavailable',
      reason: 'ECONNREFUSED',
    });
  });
});
