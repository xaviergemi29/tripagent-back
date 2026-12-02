DROP INDEX "public"."idx_unique_active_tour_traveler";--> statement-breakpoint
ALTER TABLE "bookings" ALTER COLUMN "booking_status" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "bookings" ALTER COLUMN "booking_status" SET DEFAULT 'PENDING'::text;--> statement-breakpoint
DROP TYPE "public"."booking_status";--> statement-breakpoint
CREATE TYPE "public"."booking_status" AS ENUM('AWAITING_REGISTRATION', 'PENDING', 'CONFIRMED', 'CANCELLED');--> statement-breakpoint
ALTER TABLE "bookings" ALTER COLUMN "booking_status" SET DEFAULT 'PENDING'::"public"."booking_status";--> statement-breakpoint
ALTER TABLE "bookings" ALTER COLUMN "booking_status" SET DATA TYPE "public"."booking_status" USING "booking_status"::"public"."booking_status";--> statement-breakpoint
CREATE UNIQUE INDEX "idx_unique_active_tour_traveler" ON "bookings" USING btree ("tour_id","traveler_id") WHERE "bookings"."booking_status" <> 'CANCELLED';
