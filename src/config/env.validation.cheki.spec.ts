import { envValidationSchema } from './env.validation';

/** Only the cheki / verify.et keys: other errors are collected and ignored. */
function errorsFor(env: Record<string, string>): string[] {
  const { error } = envValidationSchema.validate(env, {
    abortEarly: false,
    allowUnknown: true,
  });
  return (error?.details ?? [])
    .map((d) => d.path.join('.'))
    .filter((key) => /^(CHEKI_|VERIFY_ET_|DEPOSIT_VERIFIER)/.test(key));
}

describe('env validation: cheki and verify.et', () => {
  it('requires VERIFY_ET_API_KEY when cheki is not configured', () => {
    expect(errorsFor({})).toContain('VERIFY_ET_API_KEY');
  });

  it('makes VERIFY_ET_API_KEY optional and CHEKI_API_KEY required with cheki', () => {
    expect(errorsFor({ CHEKI_BASE_URL: 'https://cheki.example.com' })).toEqual([
      'CHEKI_API_KEY',
    ]);
    expect(
      errorsFor({
        CHEKI_BASE_URL: 'https://cheki.example.com',
        CHEKI_API_KEY: 'cheki-key-0123456789',
      }),
    ).toEqual([]);
  });

  it('rejects an unknown DEPOSIT_VERIFIER', () => {
    expect(
      errorsFor({ VERIFY_ET_API_KEY: 'k', DEPOSIT_VERIFIER: 'other' }),
    ).toEqual(['DEPOSIT_VERIFIER']);
  });
});
