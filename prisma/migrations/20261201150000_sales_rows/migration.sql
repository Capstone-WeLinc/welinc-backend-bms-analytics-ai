-- Spec bms/0036: the Daily Sales rows (verified collections, and refunds of verified collections as
-- negative rows, each on its own business date). The projection replaces them on every run; the
-- Admin Reports page's Daily and Monthly reports count them here.
CREATE TABLE IF NOT EXISTS "bms_sales" (
  "id" TEXT PRIMARY KEY,
  "booking_uuid" UUID NOT NULL,
  "business_date" TEXT NOT NULL,
  "method" TEXT NOT NULL,
  "amount" DECIMAL(12, 2) NOT NULL
);
CREATE INDEX IF NOT EXISTS "bms_sales_business_date_idx" ON "bms_sales"("business_date");
CREATE INDEX IF NOT EXISTS "bms_sales_booking_uuid_idx" ON "bms_sales"("booking_uuid");
