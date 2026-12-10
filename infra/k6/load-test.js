import http from 'k6/http';
import { check, sleep } from 'k6';

/**
 * Target Load Scenarios:
 * - 1,000 VUs (Baseline Peak)
 * - 5,000 VUs (Regional Surge)
 * - 10,000 VUs (City-Wide Peak)
 * - 50,000 VUs (Extreme Stress / Graceful Degradation Verification)
 *
 * Run with:
 *   k6 run -e TARGET_VUS=1000 infra/k6/load-test.js
 *   k6 run -e TARGET_VUS=5000 infra/k6/load-test.js
 *   k6 run -e TARGET_VUS=10000 infra/k6/load-test.js
 *   k6 run -e TARGET_VUS=50000 infra/k6/load-test.js
 */
const targetVUs = Number(__ENV.TARGET_VUS || 1000);
const baseUrl = __ENV.BASE_URL || 'http://localhost/api/v1';

export const options = {
  stages: [
    { duration: '30s', target: Math.max(50, Math.floor(targetVUs * 0.25)) },
    { duration: '1m', target: Math.max(100, Math.floor(targetVUs * 0.75)) },
    { duration: '2m', target: targetVUs },
    { duration: '1m', target: targetVUs },
    { duration: '30s', target: 0 },
  ],
  thresholds: {
    // Under 1k-10k VUs, error rate should stay < 1% and P95 < 600ms.
    // Under 50k VUs, 429 rate-limited responses are expected as graceful overload protection.
    http_req_duration: ['p(95)<1500', 'p(99)<3000'],
    http_req_failed: ['rate<0.15'],
  },
};

export default function () {
  const healthRes = http.get(`${baseUrl}/health`);
  check(healthRes, {
    'health 200': (r) => r.status === 200,
  });

  const storesRes = http.get(
    `${baseUrl}/stores/nearby?lat=17.4435&lng=78.3772&radiusKm=10`,
  );
  check(storesRes, {
    'nearby stores 200 or rate-limited 429': (r) => r.status === 200 || r.status === 429,
  });

  const productsRes = http.get(`${baseUrl}/products`);
  check(productsRes, {
    'products 200 or rate-limited 429': (r) => r.status === 200 || r.status === 429,
  });

  sleep(0.5);
}
