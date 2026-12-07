import { resolveHttpCorsOptions } from './cors.config';

describe('resolveHttpCorsOptions', () => {
  it.each([
    ['explicit origins', 'https://app.example.com,https://admin.example.com'],
    ['wildcard pattern', 'https://*.example.com'],
  ])(
    'lets browsers cache the preflight for direct API calls (%s)',
    (_label, origins) => {
      const options = resolveHttpCorsOptions(origins);
      expect(options.maxAge).toBe(7200);
      expect(options.exposedHeaders).toEqual(['Retry-After']);
      expect(options.credentials).toBe(true);
    },
  );
});
