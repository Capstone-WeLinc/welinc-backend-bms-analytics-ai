import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../shared/prisma.service';
import { DailyReportQueryDto, MonthlyReportQueryDto } from './periodic-report.dto';
import { normalizeService } from '../operational/operational-report';

/**
 * The Admin Reports page's Daily and Monthly reports, counted in the analytics database
 * (spec bms/0036): bookings, confirmed vehicles and the Daily Sales rows the projection keeps.
 *
 * The rules are the page's own (src/pages/admin/Reports.tsx before 0036):
 * - The Services filter matches as the Operational Report does, ignoring case, spaces and
 *   punctuation (spec bms/0044); the Vehicle filter matches the vehicle on the booking's
 *   CONFIRMED assignment.
 * - A booking's day is the first 10 characters of its `date`; "today" is Asia/Manila's.
 * - Cancelled means the status "Cancelled" (normalizeBookingStatus maps nothing else to it).
 * - A sales row belongs to its booking; its day is its business date. Revenue is every row's
 *   amount (refunds are negative rows); Cash, BDO, GCash and Xendit are each method's rows.
 * - A paid trip is a booking whose rows in the period add up to more than zero.
 */

/** Longest Monthly period: the page offers 6, 12 or 24 months. */
const MAX_MONTHS = 25;

export interface DailyReport {
  today: string;
  /** Today's bookings matching the filters, all statuses, newest first (the page sorts them by time). */
  bookings: { id: string; bookingId: string; bookingNo: string | null; client: string; service: string; preferredTime: string | null; status: string; amount: number | null }[];
  /** Verified payments for today's active bookings matching the filters, whatever their date. */
  payments: { cash: number; bdo: number; gcash: number; xendit: number };
  /** Bookings (any date, not cancelled, matching the filters) with a sales row above zero today. */
  completedFromSales: string[];
}

export interface MonthlyReport {
  from: string;
  to: string;
  today: string;
  trips: {
    /** Bookings in the period that aren't cancelled and whose day has come (up to today), by month. */
    byMonth: Record<string, number>;
    total: number;
    /** The same bookings later than today. */
    upcoming: number;
    /** Trips by service, in the order the page met them (the service with the newest booking first). */
    byService: { name: string; value: number }[];
  };
  /** Every booking in the period matching the filters, by raw status (the page normalizes them). */
  statuses: { status: string; count: number }[];
  sales: {
    byMonth: { month: string; revenue: number; cash: number; bdo: number; gcash: number; xendit: number; paidTrips: number }[];
    total: { revenue: number; cash: number; bdo: number; gcash: number; xendit: number; paidTrips: number };
  };
}

const dayAfter = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const manilaDay = (now: Date) => now.toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
const money = (value: unknown) => Number(value ?? 0);

@Injectable()
export class PeriodicReportService {
  constructor(private readonly prisma: PrismaService) {}

  async daily(query: DailyReportQueryDto, now = new Date()): Promise<DailyReport> {
    const today = manilaDay(now);
    const filters = this.filters(query);
    const todays = Prisma.sql`b.date >= ${today} AND b.date < ${dayAfter(today)} AND left(b.date, 10) = ${today}`;
    const [bookings, payments, completed] = await Promise.all([
      this.prisma.$queryRaw<(Omit<DailyReport['bookings'][number], 'amount'> & { amount: string | null })[]>`
        SELECT b.id::text AS id, b.booking_id AS "bookingId", b.booking_no AS "bookingNo", b.client, b.service,
          b.time AS "preferredTime", b.status, b.amount::text AS amount
        FROM bookings b
        LEFT JOIN scheduled_bookings sb ON sb.booking_id = b.id
        WHERE ${todays} ${filters}
        ORDER BY b.created_at DESC`,
      this.prisma.$queryRaw<Record<'cash' | 'bdo' | 'gcash' | 'xendit', string>[]>`
        SELECT coalesce(sum(s.amount) FILTER (WHERE s.method = 'Cash'), 0)::text AS cash,
          coalesce(sum(s.amount) FILTER (WHERE s.method = 'BDO'), 0)::text AS bdo,
          coalesce(sum(s.amount) FILTER (WHERE s.method = 'GCash'), 0)::text AS gcash,
          coalesce(sum(s.amount) FILTER (WHERE s.method = 'Xendit'), 0)::text AS xendit
        FROM bms_sales s
        JOIN bookings b ON b.id = s.booking_uuid
        LEFT JOIN scheduled_bookings sb ON sb.booking_id = b.id
        WHERE ${todays} AND b.status <> 'Cancelled' ${filters}`,
      this.prisma.$queryRaw<{ id: string }[]>`
        SELECT DISTINCT b.id::text AS id
        FROM bms_sales s
        JOIN bookings b ON b.id = s.booking_uuid
        LEFT JOIN scheduled_bookings sb ON sb.booking_id = b.id
        WHERE left(s.business_date, 10) = ${today} AND s.amount > 0 AND b.status <> 'Cancelled' ${filters}`,
    ]);
    const [paid] = payments;
    return {
      today,
      bookings: bookings.map((booking) => ({ ...booking, amount: booking.amount === null ? null : Number(booking.amount) })),
      payments: { cash: money(paid?.cash), bdo: money(paid?.bdo), gcash: money(paid?.gcash), xendit: money(paid?.xendit) },
      completedFromSales: completed.map((row) => row.id),
    };
  }

  async monthly(query: MonthlyReportQueryDto, now = new Date()): Promise<MonthlyReport> {
    const { from, to } = query;
    if (from > to) throw new BadRequestException('The start date must be on or before the end date.');
    const months = (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;
    if (months > MAX_MONTHS) throw new BadRequestException(`Choose ${MAX_MONTHS - 1} months or fewer.`);
    const today = manilaDay(now);
    const filters = this.filters(query);
    const [bookingGroups, salesByMonth, [paid]] = await Promise.all([
      this.prisma.$queryRaw<{ month: string; service: string; status: string; arrived: boolean; count: number; latest: Date }[]>`
        SELECT left(b.date, 7) AS month, b.service, b.status, left(b.date, 10) <= ${today} AS arrived,
          count(*)::int AS count, max(b.created_at) AS latest
        FROM bookings b
        LEFT JOIN scheduled_bookings sb ON sb.booking_id = b.id
        WHERE b.date >= ${from} AND b.date < ${dayAfter(to)} AND left(b.date, 10) >= ${from} AND left(b.date, 10) <= ${to} ${filters}
        GROUP BY 1, 2, 3, 4`,
      this.prisma.$queryRaw<(Record<'month' | 'revenue' | 'cash' | 'bdo' | 'gcash' | 'xendit', string> & { paidTrips: number })[]>`
        WITH rows AS (${this.salesRows(from, to, filters)}),
          per_booking AS (SELECT month, booking_uuid, sum(amount) AS net FROM rows GROUP BY 1, 2)
        SELECT r.month, sum(r.amount)::text AS revenue,
          coalesce(sum(r.amount) FILTER (WHERE r.method = 'Cash'), 0)::text AS cash,
          coalesce(sum(r.amount) FILTER (WHERE r.method = 'BDO'), 0)::text AS bdo,
          coalesce(sum(r.amount) FILTER (WHERE r.method = 'GCash'), 0)::text AS gcash,
          coalesce(sum(r.amount) FILTER (WHERE r.method = 'Xendit'), 0)::text AS xendit,
          (SELECT count(*) FROM per_booking p WHERE p.month = r.month AND p.net > 0)::int AS "paidTrips"
        FROM rows r
        GROUP BY r.month
        ORDER BY r.month`,
      this.prisma.$queryRaw<{ paidTrips: number }[]>`
        WITH rows AS (${this.salesRows(from, to, filters)})
        SELECT count(*)::int AS "paidTrips" FROM (SELECT booking_uuid FROM rows GROUP BY 1 HAVING sum(amount) > 0) paid`,
    ]);

    const byMonth: Record<string, number> = {};
    const services = new Map<string, { value: number; latest: number }>();
    const statuses = new Map<string, number>();
    let upcoming = 0;
    for (const group of bookingGroups) {
      statuses.set(group.status, (statuses.get(group.status) ?? 0) + group.count);
      if (group.status === 'Cancelled') continue;
      if (!group.arrived) { upcoming += group.count; continue; }
      byMonth[group.month] = (byMonth[group.month] ?? 0) + group.count;
      const service = services.get(group.service) ?? { value: 0, latest: 0 };
      service.value += group.count;
      service.latest = Math.max(service.latest, new Date(group.latest).getTime());
      services.set(group.service, service);
    }
    const sales = salesByMonth.map((row) => ({
      month: row.month, revenue: money(row.revenue), cash: money(row.cash), bdo: money(row.bdo), gcash: money(row.gcash), xendit: money(row.xendit),
      paidTrips: Number(row.paidTrips),
    }));
    const add = (key: 'revenue' | 'cash' | 'bdo' | 'gcash' | 'xendit') => Math.round(sales.reduce((sum, row) => sum + row[key], 0) * 100) / 100;
    return {
      from, to, today,
      trips: {
        byMonth,
        total: Object.values(byMonth).reduce((sum, value) => sum + value, 0),
        upcoming,
        byService: [...services.entries()].sort((a, b) => b[1].latest - a[1].latest).map(([name, entry]) => ({ name: name || 'Unknown', value: entry.value })),
      },
      statuses: [...statuses.entries()].map(([status, count]) => ({ status, count })),
      sales: {
        byMonth: sales,
        total: { revenue: add('revenue'), cash: add('cash'), bdo: add('bdo'), gcash: add('gcash'), xendit: add('xendit'), paidTrips: paid?.paidTrips ?? 0 },
      },
    };
  }

  /** Sales rows dated in the period whose booking (any date) matches the filters. */
  private salesRows(from: string, to: string, filters: Prisma.Sql) {
    return Prisma.sql`
      SELECT left(s.business_date, 7) AS month, s.booking_uuid, s.method, s.amount
      FROM bms_sales s
      JOIN bookings b ON b.id = s.booking_uuid
      LEFT JOIN scheduled_bookings sb ON sb.booking_id = b.id
      WHERE left(s.business_date, 10) >= ${from} AND left(s.business_date, 10) <= ${to} ${filters}`;
  }

  /** The Services filter (the Operational Report's rule, spec bms/0044) and the Vehicle filter (the confirmed assignment's vehicle). */
  private filters(query: DailyReportQueryDto) {
    const service = query.serviceId && query.serviceId !== 'All' ? query.serviceId : null;
    const vehicle = query.vehicleId && query.vehicleId !== 'All' ? query.vehicleId : null;
    return Prisma.sql`${service ? serviceMatches(service) : Prisma.empty} ${vehicle ? Prisma.sql`AND sb.vehicle_id::text = ${vehicle}` : Prisma.empty}`;
  }
}

/**
 * Spec bms/0044: matchesService (operational-report.ts) in SQL. The booking's service or service
 * type, letters only and in lower case, contains the filter's. So "Office Pull out" finds the
 * bookings saved as "Office Pull Out", as the Operational Report always did.
 */
export function serviceMatches(serviceId: string) {
  const key = (column: string) => Prisma.sql`regexp_replace(lower(coalesce(${Prisma.raw(column)}, '')), '[^a-z]', '', 'g')`;
  const wanted = normalizeService(serviceId);
  return Prisma.sql`AND ((${key('b.service')} <> '' AND strpos(${key('b.service')}, ${wanted}) > 0)
    OR (${key('b.service_type')} <> '' AND strpos(${key('b.service_type')}, ${wanted}) > 0))`;
}
