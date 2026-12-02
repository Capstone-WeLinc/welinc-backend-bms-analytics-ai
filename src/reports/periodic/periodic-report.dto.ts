import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** GET /reports/daily?serviceId=&vehicleId= (spec bms/0036). Today is Asia/Manila's. */
export class DailyReportQueryDto {
  /** A service name exactly as on the booking, or "All". */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  serviceId?: string;

  /** A vehicle id from /bms/config/vehicles, or "All". */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  vehicleId?: string;
}

/** GET /reports/monthly?from=&to=&serviceId=&vehicleId= (dates inclusive, YYYY-MM-DD). */
export class MonthlyReportQueryDto extends DailyReportQueryDto {
  @Matches(DAY, { message: 'from must be a date like 2026-11-10' })
  from: string;

  @Matches(DAY, { message: 'to must be a date like 2026-11-10' })
  to: string;
}
