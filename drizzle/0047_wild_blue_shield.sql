CREATE TYPE "public"."booking_charge_type" AS ENUM('CANCELLATION_RETENTION');--> statement-breakpoint
ALTER TYPE "public"."payment_type" ADD VALUE 'VOID';--> statement-breakpoint
CREATE TABLE "booking_charges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agency_id" uuid NOT NULL,
	"booking_id" uuid NOT NULL,
	"booking_passenger_id" uuid,
	"type" "booking_charge_type" NOT NULL,
	"amount" numeric(10, 2) NOT NULL,
	"collected_mxn_equivalent" numeric(12, 2),
	"reason" varchar(300),
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"voided_at" timestamp with time zone,
	"voided_by_user_id" uuid,
	"voided_reason" varchar(300),
	CONSTRAINT "booking_charges_amount_positive" CHECK ("booking_charges"."amount" > 0)
);
--> statement-breakpoint
ALTER TABLE "bookings" ALTER COLUMN "unit_price" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "voided_payment_id" uuid;--> statement-breakpoint
ALTER TABLE "booking_charges" ADD CONSTRAINT "booking_charges_agency_id_agencies_id_fk" FOREIGN KEY ("agency_id") REFERENCES "public"."agencies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_charges" ADD CONSTRAINT "booking_charges_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_charges" ADD CONSTRAINT "booking_charges_booking_passenger_id_booking_passengers_id_fk" FOREIGN KEY ("booking_passenger_id") REFERENCES "public"."booking_passengers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_charges" ADD CONSTRAINT "booking_charges_created_by_user_id_agency_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."agency_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_charges" ADD CONSTRAINT "booking_charges_voided_by_user_id_agency_users_id_fk" FOREIGN KEY ("voided_by_user_id") REFERENCES "public"."agency_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_booking_charges_booking_created" ON "booking_charges" USING btree ("booking_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_booking_charges_agency" ON "booking_charges" USING btree ("agency_id");--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_voided_payment_id_payments_id_fk" FOREIGN KEY ("voided_payment_id") REFERENCES "public"."payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_payments_unique_voided_payment" ON "payments" USING btree ("voided_payment_id") WHERE "payments"."voided_payment_id" IS NOT NULL;--> statement-breakpoint
-- Columnas de la migración descartada `0047_certain_wasp` (retención por pasajero), que ya se había
-- aplicado en Neon (todas en NULL). La sustituye `booking_charges`. IF EXISTS: en una base nueva no existen.
ALTER TABLE "booking_passengers" DROP COLUMN IF EXISTS "cancelled_at";--> statement-breakpoint
ALTER TABLE "booking_passengers" DROP COLUMN IF EXISTS "cancellation_penalty_amount";
