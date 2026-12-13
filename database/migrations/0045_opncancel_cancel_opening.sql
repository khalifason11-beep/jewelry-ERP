-- OPN-CANCEL (plan docs/plans/OPN-CANCEL.md, D-opncancel-1, D-opncancel-2; owner approval 2026-12-13): a sealed opening
-- that was never used may be CANCELLED by reversal (its pieces voided, its scrap taken back out of the pool, by the
-- service in one transaction), and the branch may then start a new opening. Nothing is deleted. No existing row
-- changes: every existing opening is DRAFT or SEALED, and holds one per branch.
-- Additive: who cancelled, when and why.
ALTER TABLE "openings" ADD COLUMN "cancelled_by" integer;--> statement-breakpoint
ALTER TABLE "openings" ADD COLUMN "cancelled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "openings" ADD COLUMN "cancel_reason" text;--> statement-breakpoint
ALTER TABLE "openings" ADD CONSTRAINT "openings_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- One CURRENT opening per branch: the new partial unique index first (it holds on every existing row), then the old
-- whole-table rule goes.
CREATE UNIQUE INDEX "openings_branch_current_uq" ON "openings" USING btree ("branch_id") WHERE status <> 'CANCELLED';--> statement-breakpoint
-- allow-destructive: D-opncancel-1 one opening per branch becomes one current (not cancelled) opening per branch; the partial unique index above replaces it; no row changes
ALTER TABLE "openings" DROP CONSTRAINT "openings_branch_id_unique";--> statement-breakpoint
-- allow-destructive: D-opncancel-1 the status list gains CANCELLED; no row changes
ALTER TABLE "openings" DROP CONSTRAINT "ck_openings_status";--> statement-breakpoint
ALTER TABLE "openings" ADD CONSTRAINT "ck_openings_status" CHECK (status IN ('DRAFT', 'SEALED', 'CANCELLED'));--> statement-breakpoint
-- allow-destructive: D-opncancel-1 a cancelled opening was sealed (it keeps who sealed it and when); no row changes
ALTER TABLE "openings" DROP CONSTRAINT "ck_openings_sealed";--> statement-breakpoint
ALTER TABLE "openings" ADD CONSTRAINT "ck_openings_sealed" CHECK ((status IN ('SEALED', 'CANCELLED')) = (sealed_at IS NOT NULL AND sealed_by IS NOT NULL));--> statement-breakpoint
ALTER TABLE "openings" ADD CONSTRAINT "ck_openings_cancelled" CHECK ((status = 'CANCELLED') = (cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL AND cancel_reason IS NOT NULL AND length(btrim(cancel_reason)) BETWEEN 3 AND 200));--> statement-breakpoint
-- An opening is created as a DRAFT, sealed once, cancelled at most once after the seal (only the status and the
-- cancellation's who, when and why change then), and never changed or deleted afterwards.
CREATE OR REPLACE FUNCTION jerp_opening_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'openings: an opening is never deleted';
  END IF;
  IF OLD.status = 'CANCELLED' THEN
    RAISE EXCEPTION 'openings: opening % is cancelled', OLD.id;
  END IF;
  IF OLD.status = 'SEALED' THEN
    IF NEW.status <> 'CANCELLED' OR NEW.branch_id <> OLD.branch_id OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at
       OR NEW.sealed_by IS DISTINCT FROM OLD.sealed_by OR NEW.sealed_at IS DISTINCT FROM OLD.sealed_at OR NEW.session_id IS DISTINCT FROM OLD.session_id THEN
      RAISE EXCEPTION 'openings: opening % is sealed: it may only be cancelled', OLD.id;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status = 'CANCELLED' THEN
    RAISE EXCEPTION 'openings: only a sealed opening may be cancelled';
  END IF;
  IF NEW.branch_id <> OLD.branch_id OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'openings: only the seal may change an opening';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
-- The lines (0042) and the scrap lines (0037) of a cancelled opening are closed like a sealed one's.
CREATE OR REPLACE FUNCTION jerp_opening_line_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE st text;
BEGIN
  SELECT status INTO st FROM openings WHERE id = COALESCE(NEW.opening_id, OLD.opening_id);
  IF st IN ('SEALED', 'CANCELLED') THEN
    RAISE EXCEPTION 'opening_lines: opening % is %', COALESCE(NEW.opening_id, OLD.opening_id), lower(st);
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF NEW.condition IS NULL THEN
    RAISE EXCEPTION 'opening_lines: line % of opening % has no condition (new or used)', NEW.line_no, NEW.opening_id;
  END IF;
  IF NEW.import_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM opening_imports oi WHERE oi.id = NEW.import_id AND oi.opening_id = NEW.opening_id) THEN
    RAISE EXCEPTION 'opening_lines: import % is not an import of opening %', NEW.import_id, NEW.opening_id;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.reserved_code IS NOT NULL AND (NEW.reserved_code IS DISTINCT FROM OLD.reserved_code OR NEW.reserved_barcode IS DISTINCT FROM OLD.reserved_barcode) THEN
    RAISE EXCEPTION 'opening_lines: line % of opening % keeps its code %', OLD.line_no, OLD.opening_id, OLD.reserved_code;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION jerp_opening_scrap_line_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE st text;
BEGIN
  SELECT status INTO st FROM openings WHERE id = COALESCE(NEW.opening_id, OLD.opening_id);
  IF st IN ('SEALED', 'CANCELLED') THEN
    RAISE EXCEPTION 'opening_scrap_lines: opening % is %', COALESCE(NEW.opening_id, OLD.opening_id), lower(st);
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.opening_id <> OLD.opening_id OR NEW.line_no <> OLD.line_no OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at) THEN
    RAISE EXCEPTION 'opening_scrap_lines: only the karat, the weight and the note of a draft line may change';
  END IF;
  RETURN NEW;
END $$;
