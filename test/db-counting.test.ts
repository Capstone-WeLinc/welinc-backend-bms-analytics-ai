// covers: spec bms/0034 (the analytics reports count in the database instead of loading every booking)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Prisma } from '@prisma/client';
import { OperationalReportService } from '../src/reports/operational/operational-report.service';
import { operationalReportFromGroups } from '../src/reports/operational/operational-report';
import { DemandForecastService } from '../src/reports/forecasting/demand-forecast.service';
import { forecastWindow } from '../src/reports/forecasting/forecast-engine';
import { PeriodicReportService } from '../src/reports/periodic/periodic-report.service';

const config = { get: () => undefined } as never;

/** A $queryRaw stand-in: answers each query by what it reads, and keeps the SQL. */
function fakeDatabase(answer: (sql: string, values: unknown[]) => unknown[]) {
  const queries: string[] = [];
  const prisma = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = Prisma.sql(strings, ...values);
      queries.push(query.sql);
      return answer(query.sql, query.values);
    },
    booking: { findMany: async () => { throw new Error('the reports must not load every booking'); } },
  };
  return { prisma, queries };
}

/** Replaces fetch for one test: records each URL and answers from `routes` by path. */
async function withFetch<T>(routes: Record<string, unknown>, run: (urls: URL[]) => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  const urls: URL[] = [];
  globalThis.fetch = (async (input: string | URL) => {
    const url = new URL(String(input));
    urls.push(url);
    if (!(url.pathname in routes)) throw new Error(`unexpected call to ${url.pathname}`);
    return new Response(JSON.stringify(routes[url.pathname]), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try { return await run(urls); } finally { globalThis.fetch = original; }
}

const vehicles = [{ id: 'v1', plateNumber: 'ABC 1234', alias: 'Truck 1' }];
const operationalDatabase = () => fakeDatabase((sql) => {
  if (sql.includes('unnest(')) return [{ service: 'Lipat Bahay', serviceType: null, vehicleId: 'v1', notDistributed: true, count: 2 }];
  if (sql.includes('closed_at')) return [
    { service: 'Lipat Bahay', serviceType: null, vehicleId: 'v1', month: '2026-11', completed: true, count: 4 },
    { service: 'Office Pull Out', serviceType: null, vehicleId: null, month: '2026-10', completed: false, count: 1 },
  ];
  return [
    { service: 'Lipat Bahay', serviceType: null, vehicleId: 'v1', count: 5 },
    { service: 'Office Pull Out', serviceType: null, vehicleId: null, count: 3 },
  ];
});

test('Operational Report: counted in the database; only the job order count and the fleet come from dispatch', async () => {
  const { prisma, queries } = operationalDatabase();
  const service = new OperationalReportService(config, prisma as never);
  const issued = { total: 6, notDistributed: 2 };
  const report = await withFetch({ '/dispatch/job-orders/issued': issued, '/bms/config/vehicles': vehicles }, async (urls) => {
    const result = await service.report({ from: '2026-10-01', to: '2026-11-30' }, 'Bearer t');
    assert.deepEqual(urls.map((url) => url.pathname).sort(), ['/bms/config/vehicles', '/dispatch/job-orders/issued']);
    const jobOrders = urls.find((url) => url.pathname === '/dispatch/job-orders/issued')!;
    assert.deepEqual(Object.fromEntries(jobOrders.searchParams), { from: '2026-10-01', to: '2026-11-30', bookings: 'false' });
    return result;
  });
  assert.equal(queries.length, 2, 'bookings in the period, and closed jobs');
  assert.ok(queries.every((sql) => /GROUP BY/.test(sql)));
  assert.deepEqual(report.totals, { bookings: 8, withVehicle: 5, unassigned: 3, completed: 4, cancelled: 1, jobOrders: 6, jobOrdersNotDistributed: 2 });
  assert.deepEqual(report.monthly, [{ month: '2026-10', completed: 0, cancelled: 1 }, { month: '2026-11', completed: 4, cancelled: 0 }]);
  assert.deepEqual(report.jobsPerVehicle, [{ vehicleId: 'v1', plate: 'ABC 1234', alias: 'Truck 1', jobs: 5 }]);
});

test('Operational Report: a filter asks dispatch for the job orders\' bookings and groups them in the database', async () => {
  const { prisma, queries } = operationalDatabase();
  const service = new OperationalReportService(config, prisma as never);
  const issued = { total: 6, notDistributed: 2, bookings: [{ bookingUuid: '00000000-0000-4000-8000-000000000001', notDistributed: true }] };
  const report = await withFetch({ '/dispatch/job-orders/issued': issued, '/bms/config/vehicles': vehicles }, async (urls) => {
    const result = await service.report({ from: '2026-10-01', to: '2026-11-30', serviceId: 'Lipat Bahay' }, 'Bearer t');
    assert.equal(urls.find((url) => url.pathname === '/dispatch/job-orders/issued')!.searchParams.get('bookings'), 'true');
    return result;
  });
  assert.ok(queries.some((sql) => sql.includes('unnest(')));
  assert.deepEqual(report.totals, { bookings: 5, withVehicle: 5, unassigned: 0, completed: 4, cancelled: 0, jobOrders: 2, jobOrdersNotDistributed: 2 });
});

test('Operational Report: a filter without the job orders\' bookings is a programming error, not a wrong count', () => {
  const groups = { inPeriod: [], closed: [], jobOrders: { total: 1, notDistributed: 0, byBooking: null } };
  assert.throws(() => operationalReportFromGroups(groups, [], { from: '2026-11-01', to: '2026-11-30', vehicleId: 'v1' }));
  assert.equal(operationalReportFromGroups(groups, [], { from: '2026-11-01', to: '2026-11-30' }).totals.jobOrders, 1);
});

test('Demand forecast: bookings come grouped from the database and assignments only for the forecast days', async () => {
  const { prisma, queries } = fakeDatabase(() => [
    { day: '2026-11-02', service: 'Lipat Bahay', service_type: 'Lipat Bahay', cancelled: false, source: 'assignment', drivers: '1', helpers: '2', count: 3 },
    { day: '2026-11-03', service: 'Lipat Bahay', service_type: 'Lipat Bahay', cancelled: false, source: null, drivers: null, helpers: null, count: 2 },
    { day: '2026-11-03', service: 'Lipat Bahay', service_type: 'Lipat Bahay', cancelled: true, source: null, drivers: null, helpers: null, count: 4 },
  ]);
  const storage = { query: async () => [], insert: async () => undefined };
  const service = new DemandForecastService(config, prisma as never, storage as never);
  const dto = { startDate: '2026-11-01', endDate: '2026-11-30', forecastHorizon: '7days' as const };
  const window = forecastWindow('2026-11-30', '7days');
  const dashboard = await withFetch({ '/bms/config/vehicles': [], '/bms/config/drivers': [], '/bms/config/helpers': [], '/dispatch/assignments': [] }, async (urls) => {
    const result = await service.getDashboard(dto, 'Bearer t');
    const assignments = urls.find((url) => url.pathname === '/dispatch/assignments')!;
    assert.deepEqual(Object.fromEntries(assignments.searchParams), { from: window.start, to: window.end });
    return result;
  });
  assert.equal(queries.length, 1);
  assert.match(queries[0], /GROUP BY/);
  assert.equal(dashboard.dataQuality.historicalBookings, 5);
  assert.equal(dashboard.dataQuality.cancelledExcluded, 4);
  // 3 bookings on an assignment with 1 truck, 1 driver and 2 helpers each
  assert.deepEqual(dashboard.resources.basis.totals, { trucks: 3, drivers: 3, helpers: 6 });
  assert.equal(dashboard.resources.basis.totalBookings, 5);
  assert.equal(dashboard.resources.basis.fromAssignments, 3);
});

// covers: spec bms/0036 (the Admin Reports page's Daily and Monthly reports, counted in the analytics database)

test('Daily Report: today\'s bookings, payments by method and completed-through-sales come from three queries', async () => {
  const { prisma, queries } = fakeDatabase((sql) => {
    if (sql.includes('FILTER')) return [{ cash: '1500.50', bdo: '0', gcash: '2000', xendit: '0' }];
    if (sql.includes('DISTINCT')) return [{ id: 'b2' }];
    return [{ id: 'b1', bookingId: 'WL-1', bookingNo: 'BN-1', client: 'A', service: 'Lipat Bahay', preferredTime: '8:00 AM', status: 'For Plotting', amount: '4500.00' }];
  });
  const report = await new PeriodicReportService(prisma as never).daily({ serviceId: 'Lipat Bahay', vehicleId: 'All' }, new Date('2026-11-30T17:30:00Z'));
  assert.equal(report.today, '2026-12-01', 'today is Manila\'s');
  assert.equal(report.bookings[0].amount, 4500);
  assert.deepEqual(report.payments, { cash: 1500.5, bdo: 0, gcash: 2000, xendit: 0 });
  assert.deepEqual(report.completedFromSales, ['b2']);
  assert.equal(queries.length, 3);
  assert.ok(queries.every((sql) => sql.includes('strpos(') && !sql.includes('sb.vehicle_id::text =')), 'the Services filter applies; "All" adds no filter');
});

// covers: spec bms/0044 (the Services filter matches as the Operational Report does)
test('Daily and Monthly Reports: "Office Pull out" finds bookings saved as "Office Pull Out"', async () => {
  const seen: unknown[][] = [];
  const { prisma, queries } = fakeDatabase((_sql, values) => { seen.push(values); return []; });
  const service = new PeriodicReportService(prisma as never);
  await service.daily({ serviceId: 'Office Pull out', vehicleId: 'All' });
  await service.monthly({ from: '2026-01-01', to: '2026-12-31', serviceId: 'Office Pull out', vehicleId: 'All' });
  assert.ok(queries.length > 3);
  for (const sql of queries) {
    assert.ok(!sql.includes('b.service = '), 'no exact match');
    // the booking's service or its service type, letters only and in lower case
    assert.match(sql, /regexp_replace\(lower\(coalesce\(b\.service, ''\)\), '\[\^a-z\]', '', 'g'\)/);
    assert.match(sql, /regexp_replace\(lower\(coalesce\(b\.service_type, ''\)\), '\[\^a-z\]', '', 'g'\)/);
  }
  assert.ok(seen.every((values) => values.includes('officepullout') && !values.includes('Office Pull out')), 'compared as "officepullout"');

  const all = fakeDatabase(() => []);
  await new PeriodicReportService(all.prisma as never).daily({ serviceId: 'All', vehicleId: 'All' });
  assert.ok(all.queries.every((sql) => !sql.includes('strpos(')), '"All" adds no Services filter');
});

test('Monthly Report: trips, upcoming, statuses and sales are added up from grouped rows', async () => {
  const { prisma } = fakeDatabase((sql) => {
    if (sql.includes('per_booking')) return [
      { month: '2026-10', revenue: '1000', cash: '1000', bdo: '0', gcash: '0', xendit: '0', paidTrips: 1 },
      { month: '2026-11', revenue: '2500.25', cash: '0', bdo: '500', gcash: '1000', xendit: '0', paidTrips: 2 },
    ];
    if (sql.includes('HAVING')) return [{ paidTrips: 3 }];
    return [
      { month: '2026-11', service: 'Lipat Bahay', status: 'Completed', arrived: true, count: 4, latest: new Date('2026-11-01') },
      { month: '2026-11', service: 'Corporate Delivery', status: 'Completed', arrived: true, count: 2, latest: new Date('2026-11-20') },
      { month: '2026-10', service: 'Lipat Bahay', status: 'Cancelled', arrived: true, count: 3, latest: new Date('2026-10-01') },
      { month: '2026-12', service: 'Lipat Bahay', status: 'For Plotting', arrived: false, count: 5, latest: new Date('2026-11-28') },
    ];
  });
  const report = await new PeriodicReportService(prisma as never).monthly({ from: '2026-01-01', to: '2026-12-31' }, new Date('2026-12-01T04:00:00Z'));
  assert.deepEqual(report.trips.byMonth, { '2026-11': 6 }, 'cancelled and not-yet-arrived bookings are not trips');
  assert.equal(report.trips.total, 6);
  assert.equal(report.trips.upcoming, 5);
  // The service whose newest trip is newest comes first, as the page met them in the newest-first list
  assert.deepEqual(report.trips.byService, [{ name: 'Corporate Delivery', value: 2 }, { name: 'Lipat Bahay', value: 4 }]);
  assert.deepEqual(report.statuses.sort((a, b) => a.status.localeCompare(b.status)), [
    { status: 'Cancelled', count: 3 }, { status: 'Completed', count: 6 }, { status: 'For Plotting', count: 5 },
  ]);
  assert.deepEqual(report.sales.total, { revenue: 3500.25, cash: 1000, bdo: 500, gcash: 1000, xendit: 0, paidTrips: 3 });
});

test('Monthly Report: the period must be in order and at most 24 months', async () => {
  const service = new PeriodicReportService(fakeDatabase(() => []).prisma as never);
  await assert.rejects(service.monthly({ from: '2026-12-01', to: '2026-01-01' }));
  await assert.rejects(service.monthly({ from: '2024-01-01', to: '2026-02-28' }));
  await service.monthly({ from: '2025-01-01', to: '2026-12-31' });
});
