-- The settings page's table (#104): one row, the owner's choices for what never
-- needed to be an environment variable.
--
-- FORK CHANGE: upstream creates "instanceSettings" here. This fork created it
-- earlier, in 20261029120000_instance_settings (with 20261030120000_preferences
-- and 20261031120000_setup_completed adding columns), and every deployment of
-- the fork, fresh or upgraded, has it by now: upstream's CREATE TABLE would
-- stop the deploy with "relation already exists". So on the fork this
-- migration turns that table into upstream's shape and keeps its row:
--
--   - "id" goes from the integer 1 to upstream's text 'instance', with the
--     single-row check redrawn for it;
--   - "importSources" goes from one comma-separated string, in
--     IMPORT_SOURCES's own format, to upstream's array of names. NULL (nothing
--     saved: importing off unless IMPORT_SOURCES says otherwise) becomes the
--     empty array, which upstream reads the same way;
--   - "passkeyRpName" is added, empty, as upstream adds it.
--
-- "mailFromName", "defaultLocale", "defaultTheme", "defaultSlicer" and
-- "updatedAt" are already there with upstream's types. "setupCompletedAt"
-- (the first-run setup, fork only) stays.
ALTER TABLE "instanceSettings" DROP CONSTRAINT "instanceSettings_single_row";
ALTER TABLE "instanceSettings" ALTER COLUMN "id" DROP DEFAULT;
ALTER TABLE "instanceSettings" ALTER COLUMN "id" TYPE TEXT USING 'instance';
ALTER TABLE "instanceSettings" ALTER COLUMN "id" SET DEFAULT 'instance';
ALTER TABLE "instanceSettings" ADD CONSTRAINT "instanceSettings_single_row" CHECK ("id" = 'instance');

ALTER TABLE "instanceSettings" ALTER COLUMN "importSources" TYPE TEXT[] USING
  COALESCE(
    array_remove(string_to_array(regexp_replace(lower("importSources"), '\s+', '', 'g'), ','), ''),
    ARRAY[]::TEXT[]
  );
ALTER TABLE "instanceSettings" ALTER COLUMN "importSources" SET DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "instanceSettings" ADD COLUMN "passkeyRpName" TEXT;
