import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../shared/prisma.service';
import {
  BookingGroup, ClosedGroup, CrewInput, INCLUDE_CANCELLED_IN_TOTAL, JobOrderGroup, OperationalReport, ResourcesSnapshot, VehicleInput,
  computeResourcesSnapshot, operationalReportFromGroups,
} from './operational-report';
import { OperationalReportQueryDto } from './operational-report.dto';

/** Longest range the report accepts, so a typo cannot ask for decades of months. */
const MAX_RANGE_DAYS = 366 * 5;
const DATE_PATTERN = '^[0-9]{4}-[0-9]{2}-[0-9]{2}$';

const dayAfter = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
/** The first instant of a Manila calendar day. */
const manilaStart = (day: string) => new Date(`${day}T00:00:00+08:00`);

interface IssuedJobOrders { total: number; notDistributed: number; bookings?: { bookingUuid: string; notDistributed: boolean }[] }

/**
 * Counts the Operational Report in the analytics database, the copy of bookings, confirmed
 * assignments and completion dates the projection keeps (spec bms/0034). Job orders are
 * counted by the dispatch service, and the fleet's plates come from it too. Definitions:
 * ./operational-report.ts.
 */
@Injectable()
export class OperationalReportService {
  private readonly logger = new Logger(OperationalReportService.name);

  constructor(private readonly config: ConfigService, private readonly prisma: PrismaService) {}

  async report(query: OperationalReportQueryDto, authorization: string | undefined): Promise<OperationalReport> {
    if (query.from > query.to) throw new BadRequestException('The start date must be on or before the end date.');
    if ((Date.parse(`${query.to}T00:00:00Z`) - Date.parse(`${query.from}T00:00:00Z`)) / 86_400_000 > MAX_RANGE_DAYS) {
      throw new BadRequestException('Choose a range of five years or less.');
    }
    const filtered = [query.serviceId, query.vehicleId].some((value) => value && value !== 'All');
    const [inPeriod, closed, issued, vehicles] = await Promise.all([
      this.inPeriod(query.from, query.to),
      this.closed(query.from, query.to),
      this.get<IssuedJobOrders>('/dispatch/job-orders/issued?' + new URLSearchParams({ from: query.from, to: query.to, bookings: String(filtered) }), authorization),
      this.get<VehicleInput[]>('/bms/config/vehicles', authorization),
    ]);
    const byBooking = filtered ? await this.jobOrdersByBooking(issued.bookings ?? []) : null;
    return operationalReportFromGroups(
      { inPeriod, closed, jobOrders: { total: issued.total, notDistributed: issued.notDistributed, byBooking } },
      Array.isArray(vehicles) ? vehicles : [],
      query,
    );
  }

  async resourcesSnapshot(authorization: string | undefined): Promise<ResourcesSnapshot> {
    const [vehicles, drivers, helpers] = await Promise.all([
      // The real, active fleet with today's assignment flag. The availability endpoint also
      // returns display-only sample vehicles whose statuses are not real, so it is not used here.
      this.get<VehicleInput[]>('/bms/config/vehicles', authorization),
      this.get<CrewInput[]>('/bms/config/drivers', authorization),
      this.get<CrewInput[]>('/bms/config/helpers', authorization),
    ]);
    const list = <T>(value: T[]) => (Array.isArray(value) ? value : []);
    return computeResourcesSnapshot({ vehicles: list(vehicles), drivers: list(drivers), helpers: list(helpers) });
  }

  /** Bookings dated in the range (the first 10 characters of `date`), by service names and confirmed vehicle. */
  private inPeriod(from: string, to: string) {
    return this.prisma.$queryRaw<BookingGroup[]>`
      SELECT b.service, b.service_type AS "serviceType", sb.vehicle_id::text AS "vehicleId", count(*)::int AS count
      FROM bookings b
      LEFT JOIN scheduled_bookings sb ON sb.booking_id = b.id
      WHERE b.date >= ${from} AND b.date < ${dayAfter(to)} AND left(b.date, 10) ~ ${DATE_PATTERN}
        AND (${INCLUDE_CANCELLED_IN_TOTAL}::boolean OR b.status !~* 'cancel')
      GROUP BY 1, 2, 3`;
  }

  /**
   * Completed and cancelled bookings by the Manila month they closed: a completed job on its
   * finalizedAt (else its last update), a cancelled one on its last update.
   */
  private closed(from: string, to: string) {
    return this.prisma.$queryRaw<ClosedGroup[]>`
      SELECT c.service, c."serviceType", c."vehicleId", to_char(c.closed_at AT TIME ZONE 'Asia/Manila', 'YYYY-MM') AS month,
        c.completed, count(*)::int AS count
      FROM (
        SELECT b.service, b.service_type AS "serviceType", sb.vehicle_id::text AS "vehicleId", k.completed,
          CASE WHEN k.completed THEN coalesce(b.finalized_at, b.updated_at) ELSE b.updated_at END AS closed_at
        FROM bookings b
        LEFT JOIN scheduled_bookings sb ON sb.booking_id = b.id
        CROSS JOIN LATERAL (SELECT lower(btrim(b.status)) = 'completed' AS completed) k
        WHERE k.completed OR b.status ~* 'cancel'
      ) c
      WHERE c.closed_at >= ${manilaStart(from)} AND c.closed_at < ${manilaStart(dayAfter(to))}
      GROUP BY 1, 2, 3, 4, 5`;
  }

  /** The issued job orders' bookings, grouped like the others; a job order whose booking is unknown is left out. */
  private jobOrdersByBooking(issued: { bookingUuid: string; notDistributed: boolean }[]) {
    if (!issued.length) return Promise.resolve([] as JobOrderGroup[]);
    return this.prisma.$queryRaw<JobOrderGroup[]>`
      SELECT b.service, b.service_type AS "serviceType", sb.vehicle_id::text AS "vehicleId", j.not_distributed AS "notDistributed",
        count(*)::int AS count
      FROM unnest(${issued.map((item) => item.bookingUuid)}::uuid[], ${issued.map((item) => item.notDistributed)}::boolean[]) AS j(id, not_distributed)
      JOIN bookings b ON b.id = j.id
      LEFT JOIN scheduled_bookings sb ON sb.booking_id = b.id
      GROUP BY 1, 2, 3, 4`;
  }

  private async get<T>(path: string, authorization: string | undefined): Promise<T> {
    const base = this.config.get<string>('DISPATCH_API_URL') || 'http://127.0.0.1:3022';
    try {
      const response = await fetch(new URL(path, base), { headers: authorization ? { authorization } : {}, signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`${path.split('?')[0]} returned ${response.status}`);
      return (await response.json()) as T;
    } catch (error) {
      this.logger.warn(`Operational report source unavailable: ${error instanceof Error ? error.message : error}`);
      throw new ServiceUnavailableException('Some report records couldn’t be loaded. Try again in a moment.');
    }
  }
}
