ALTER TABLE "poly_algorithm_controls" ADD COLUMN "enabled_revision" integer;--> statement-breakpoint
-- bug.5306: backfill before the trigger exists, so the trigger cannot null it.
UPDATE "poly_algorithm_controls" SET "enabled_revision" = "revision" WHERE "desired_enabled" = 1;--> statement-breakpoint
-- bug.5306: enabled_revision is the revision of the last enable. Only this trigger
-- writes it, so every build (old or new, and a rollback) keeps it true: an Off
-- nulls it, an On (insert of an On row, or desired_enabled 0 -> 1) sets it to the
-- new revision, and any other write keeps the previous value.
CREATE OR REPLACE FUNCTION "poly_algorithm_controls_enabled_revision"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.desired_enabled = 0 THEN
		NEW.enabled_revision := NULL;
	ELSIF TG_OP = 'INSERT' OR OLD.desired_enabled = 0 THEN
		NEW.enabled_revision := NEW.revision;
	ELSE
		NEW.enabled_revision := OLD.enabled_revision;
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "poly_algorithm_controls_enabled_revision"
BEFORE INSERT OR UPDATE ON "poly_algorithm_controls"
FOR EACH ROW EXECUTE FUNCTION "poly_algorithm_controls_enabled_revision"();
