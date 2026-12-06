-- Transient send failures per delivery: a 5xx leaves the row QUEUED for the
-- retried job instead of FAILED, up to a cap. Existing rows read 0.
ALTER TABLE "EmailDelivery" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;
