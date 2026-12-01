import {
  Controller,
  Get,
  UseGuards,
  Headers,
  ServiceUnavailableException,
} from "@nestjs/common";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";

/**
 * Read-only data endpoints for the standalone Reports page (GET /data/vehicles,
 * /data/drivers, /data/helpers), passed through from the dispatch service.
 * GET /data/booking, which returned every booking, was removed in spec bms/0034:
 * nothing called it.
 */
@Controller("data")
@UseGuards(JwtAuthGuard)
export class DataController {
  private async dispatch(path: string, authorization: string | undefined) {
    let res: Response;
    try {
      res = await fetch(
        new URL(
          path,
          process.env.DISPATCH_API_URL ?? "http://bms-dispatch:3022",
        ),
        {
          headers: authorization ? { authorization } : {},
          signal: AbortSignal.timeout(3000),
        },
      );
    } catch {
      throw new ServiceUnavailableException("Dispatch unavailable");
    }
    if (!res.ok) throw new ServiceUnavailableException("Dispatch unavailable");
    return res.json();
  }
  @Get("vehicles")
  getVehicles(@Headers("authorization") authorization: string) {
    return this.dispatch("/bms/config/vehicles", authorization);
  }
  @Get("drivers")
  getDrivers(@Headers("authorization") authorization: string) {
    return this.dispatch("/bms/config/drivers", authorization);
  }
  @Get("helpers")
  getHelpers(@Headers("authorization") authorization: string) {
    return this.dispatch("/bms/config/helpers", authorization);
  }
}
