import { ConfigService } from '@nestjs/config';
import { ChekiClient } from '../cheki/cheki.client';
import {
  TelebirrReceiptFetchService,
  TelebirrReceiptRejectedError,
  toTelebirrClientReceipt,
} from './telebirr-receipt-fetch.service';

function configWith(env: Record<string, string | undefined>) {
  return { get: (key: string) => env[key] } as unknown as ConfigService;
}

const CHEKI_ENV = {
  CHEKI_BASE_URL: 'https://cheki.example.com/',
  CHEKI_API_KEY: 'cheki-key-0123456789',
};

const CHEKI_TELEBIRR_RECEIPT = {
  success: true,
  verified: true,
  bank: 'Telebirr',
  bankCode: 'telebirr',
  reference: 'DGS1BJ2WJ3',
  invoiceNumber: 'DGS1BJ2WJ3',
  transactionStatus: 'Completed',
  settledAmount: 150,
  amount: 150,
  receiverName: 'Sample Receiver',
  receiverAccount: '2519****3287',
};

describe('TelebirrReceiptFetchService', () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function service(env: Record<string, string | undefined>) {
    const config = configWith(env);
    return new TelebirrReceiptFetchService(config, new ChekiClient(config));
  }

  it('fetches Ethio Telecom directly when cheki is not configured', async () => {
    fetchMock = jest.fn().mockResolvedValue({ ok: false, status: 404 });
    global.fetch = fetchMock;
    await expect(
      service({}).fetchClientReceipt('dgs1bj2wj3'),
    ).resolves.toBeNull();
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://transactioninfo.ethiotelecom.et/receipt/DGS1BJ2WJ3',
    );
  });

  it('looks the receipt up through cheki and maps it for the LOCAL validator', async () => {
    fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(CHEKI_TELEBIRR_RECEIPT),
    });
    global.fetch = fetchMock;

    const receipt = await service(CHEKI_ENV).fetchClientReceipt('dgs1bj2wj3');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://cheki.example.com/verify');
    expect(init.headers.Authorization).toBe('Bearer cheki-key-0123456789');
    expect(JSON.parse(init.body)).toEqual({
      bank: 'telebirr',
      reference: 'DGS1BJ2WJ3',
    });
    expect(receipt).toEqual({
      invoiceNumber: 'DGS1BJ2WJ3',
      transactionStatus: 'Completed',
      settledAmount: '150.00',
      creditedPartyName: 'Sample Receiver',
      creditedPartyAccountNo: '2519****3287',
    });
  });

  it('returns null when cheki cannot reach Telebirr', async () => {
    fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 502,
      json: () =>
        Promise.resolve({ success: false, error: '[Telebirr] blocked' }),
    });
    global.fetch = fetchMock;
    await expect(
      service(CHEKI_ENV).fetchClientReceipt('DGS1BJ2WJ3'),
    ).resolves.toBeNull();
  });

  it('throws a rejection when cheki says the receipt is not valid', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: () =>
        Promise.resolve({ success: false, code: 'notFound', error: 'x' }),
    });
    await expect(
      service(CHEKI_ENV).fetchClientReceipt('DGS1BJ2WJ3'),
    ).rejects.toBeInstanceOf(TelebirrReceiptRejectedError);
  });

  it('refuses a cheki receipt missing a field the validator needs', () => {
    expect(
      toTelebirrClientReceipt({
        ...CHEKI_TELEBIRR_RECEIPT,
        receiverAccount: undefined,
      }),
    ).toBeNull();
  });
});
