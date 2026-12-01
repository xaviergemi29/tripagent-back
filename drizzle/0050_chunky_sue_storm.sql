CREATE TYPE "public"."lodging_deletion_action" AS ENUM('DELETE_HOTEL', 'DELETE_ROOM', 'DELETE_BED');--> statement-breakpoint
CREATE TABLE "lodging_deletion_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agency_id" uuid NOT NULL,
	"tour_id" uuid NOT NULL,
	"hotel_id" uuid NOT NULL,
	"room_id" uuid,
	"action" "lodging_deletion_action" NOT NULL,
	"summary" jsonb NOT NULL,
	"deleted_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agencies" ADD COLUMN "updated_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "booking_passengers" ADD COLUMN "cancelled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "booking_passengers" ADD COLUMN "cancelled_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "booking_passengers" ADD COLUMN "transferred_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "booking_passengers" ADD COLUMN "transferred_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "booking_passengers" ADD COLUMN "previous_traveler_id" uuid;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "cancelled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "cancelled_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "lodging_deletion_logs" ADD CONSTRAINT "lodging_deletion_logs_agency_id_agencies_id_fk" FOREIGN KEY ("agency_id") REFERENCES "public"."agencies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lodging_deletion_logs" ADD CONSTRAINT "lodging_deletion_logs_deleted_by_user_id_agency_users_id_fk" FOREIGN KEY ("deleted_by_user_id") REFERENCES "public"."agency_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_lodging_deletion_logs_agency_tour" ON "lodging_deletion_logs" USING btree ("agency_id","tour_id");--> statement-breakpoint
ALTER TABLE "agencies" ADD CONSTRAINT "agencies_updated_by_user_id_agency_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."agency_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_passengers" ADD CONSTRAINT "booking_passengers_cancelled_by_user_id_agency_users_id_fk" FOREIGN KEY ("cancelled_by_user_id") REFERENCES "public"."agency_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_passengers" ADD CONSTRAINT "booking_passengers_transferred_by_user_id_agency_users_id_fk" FOREIGN KEY ("transferred_by_user_id") REFERENCES "public"."agency_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_passengers" ADD CONSTRAINT "booking_passengers_previous_traveler_id_travelers_id_fk" FOREIGN KEY ("previous_traveler_id") REFERENCES "public"."travelers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_cancelled_by_user_id_agency_users_id_fk" FOREIGN KEY ("cancelled_by_user_id") REFERENCES "public"."agency_users"("id") ON DELETE set null ON UPDATE no action;