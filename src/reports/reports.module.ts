import { Module } from '@nestjs/common';
import SharedModule from '../shared/shared.module';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';
import { DemandForecastService } from './forecasting/demand-forecast.service';
import { OperationalReportService } from './operational/operational-report.service';
import { PeriodicReportService } from './periodic/periodic-report.service';

@Module({
  imports: [SharedModule],
  controllers: [ReportsController],
  providers: [ReportsService, DemandForecastService, OperationalReportService, PeriodicReportService],
})
export class ReportsModule {}
