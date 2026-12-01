-- Spec bms/0034: the forecast and the Operational Report count bookings by service date.
-- IF NOT EXISTS: databases set up by the older 20261115120000_bms_analytics_database migration already have it.
CREATE INDEX IF NOT EXISTS "bookings_date_idx" ON "bookings"("date");
