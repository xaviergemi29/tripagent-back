ALTER TABLE "vehicles" DROP CONSTRAINT "vehicles_template_id_vehicle_templates_id_fk";
--> statement-breakpoint
DROP INDEX "idx_vehicles_agency_template";--> statement-breakpoint
ALTER TABLE "vehicles" ALTER COLUMN "template_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_template_id_vehicle_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."vehicle_templates"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_vehicles_agency_template" ON "vehicles" USING btree ("agency_id","template_id");--> statement-breakpoint
ALTER TABLE "agencies" DROP COLUMN "privacy_notice_url";--> statement-breakpoint
ALTER TABLE "tours" DROP COLUMN "destination_type";--> statement-breakpoint
DROP TYPE "public"."destination_type";