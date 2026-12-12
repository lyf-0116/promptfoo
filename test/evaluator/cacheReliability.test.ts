import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { clearCache, fetchWithCache } from '../../src/cache';
import { runDbMigrations } from '../../src/migrate';
import { evaluateSuite, toPrompt } from './helpers';

import type { ApiProvider, Assertion, EvaluateResult, TestSuite } from '../../src/types/index';

vi.mock('../../src/telemetry');

const CASE_COUNT = 24;
const FAILING_OFFSET = 16;
const THROWING_OFFSET = 20;
const normalCases = Array.from({ length: CASE_COUNT }, (_, index) => `case-${index}`);
const failingCases = new Set(normalCases.slice(FAILING_OFFSET, THROWING_OFFSET));
const throwingCases = new Set(normalCases.slice(THROWING_OFFSET));

const calls: Record<string, number> = {};
const transport = vi.fn<typeof fetch>(async (_input, init) => {
  const body = JSON.parse(String(init?.body));
  return Response.json({ answer: `${body.supplier}:${body.prompt}`, body });
});

function provider(supplier: string): ApiProvider {
  return {
    id: () => `supplier-${supplier}`,
    callApi: async (prompt, context) => {
      calls[supplier] = (calls[supplier] ?? 0) + 1;
      const caseId = String(prompt).match(/case-\d+/)?.[0] ?? '';
      if (supplier === 'b' && failingCases.has(caseId)) {
        return { error: `supplier-b timed out for ${caseId}` };
      }
      const response = await fetchWithCache<{ answer: string }>(
        'https://supplier.test/chat',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-supplier': supplier },
          body: JSON.stringify({ prompt, supplier }),
        },
        1000,
        'json',
        context?.bustCache ?? false,
      );
      return { output: response.data.answer, cached: response.cached };
    },
  };
}

function assertions(caseId: string): Assertion[] {
  return [
    { type: 'contains', value: caseId },
    ...(throwingCases.has(caseId)
      ? [{ type: 'javascript' as const, value: 'throw new Error("assertion exploded")' }]
      : []),
  ];
}

function suite(prompt: string): TestSuite {
  return {
    providers: [provider('a'), provider('b')],
    prompts: [toPrompt(prompt)],
    tests: normalCases.map((caseId) => ({
      vars: { caseId },
      assert: assertions(caseId),
    })),
  };
}

function key(row: EvaluateResult) {
  return `${row.provider.id}:${row.testIdx}`;
}

function verdicts(rows: EvaluateResult[]) {
  return new Map(
    rows.map((row) => [
      key(row),
      {
        success: row.success,
        score: row.score,
        error: row.error,
        output: row.response?.output,
      },
    ]),
  );
}

async function rowsOf(record: Awaited<ReturnType<typeof evaluateSuite>>) {
  return (await record.getResults()) as EvaluateResult[];
}

beforeAll(() => runDbMigrations());
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await clearCache();
});

it('keeps repeated verdicts stable, invalidates changed prompts, attributes timeouts, and fails throwing assertions', async () => {
  vi.stubGlobal('fetch', transport);
  const options = { maxConcurrency: 8, cache: true };

  const first = await evaluateSuite(suite('Regression {{caseId}}'), options);
  const firstRows = await rowsOf(first);
  const firstVerdicts = verdicts(firstRows);
  const requests = transport.mock.calls
    .filter(([input]) => String(input) === 'https://supplier.test/chat')
    .map(([, init]) => JSON.parse(String(init?.body)));
  const firstFetchCount = requests.length;
  const duplicates = requests.filter(
    (request, index) =>
      requests.findIndex(
        (candidate) =>
          candidate.prompt === request.prompt && candidate.supplier === request.supplier,
      ) !== index,
  );
  const extra = requests.filter(
    (request) =>
      !normalCases.some((caseId) => request.prompt === `Regression ${caseId}`) ||
      !['a', 'b'].includes(request.supplier),
  );
  expect({ firstFetchCount, duplicates, extra }).toEqual({
    firstFetchCount: CASE_COUNT * 2 - failingCases.size,
    duplicates: [],
    extra: [],
  });

  const second = await evaluateSuite(suite('Regression {{caseId}}'), options);
  const secondRows = await rowsOf(second);
  expect(verdicts(secondRows)).toEqual(firstVerdicts);
  expect(
    transport.mock.calls.filter(([input]) => String(input) === 'https://supplier.test/chat'),
  ).toHaveLength(firstFetchCount);

  for (const row of firstRows) {
    const caseId = String(row.testCase?.vars?.caseId);
    if (throwingCases.has(caseId)) {
      expect(row.success).toBe(false);
      expect(row.failureReason).not.toBe(0);
      continue;
    }
    if (failingCases.has(caseId) && row.provider.id === 'supplier-b') {
      expect(row.error).toContain(`supplier-b timed out for ${caseId}`);
      continue;
    }
    expect({ caseId, provider: row.provider.id, success: row.success, error: row.error }).toEqual({
      caseId,
      provider: row.provider.id,
      success: true,
      error: null,
    });
  }

  const changed = await evaluateSuite(suite('Revised regression {{caseId}}'), options);
  const changedRows = await rowsOf(changed);
  expect(
    transport.mock.calls.filter(([input]) => String(input) === 'https://supplier.test/chat'),
  ).toHaveLength(firstFetchCount * 2);
  expect(changedRows.some((row) => row.response?.output?.includes('Revised regression'))).toBe(
    true,
  );

  const unchanged = await evaluateSuite(suite('Revised regression {{caseId}}'), options);
  expect(verdicts(await rowsOf(unchanged))).toEqual(verdicts(changedRows));
  expect(
    transport.mock.calls.filter(([input]) => String(input) === 'https://supplier.test/chat'),
  ).toHaveLength(firstFetchCount * 2);
  expect(calls).toEqual({
    a: CASE_COUNT * 4,
    b: CASE_COUNT * 4,
  });
});
