-- The slicer a person chooses for the ticket's button (#102). One nullable
-- column and nothing else: null is "the instance's default", which is every
-- existing account, so every button keeps saying what it said.
--
-- Additive on purpose, like the language's column: the deploy wizard rolls
-- back to the previous image when a deploy fails its health check, and it does
-- not undo migrations. That image's client names its columns, has never heard
-- of this one, and reads and writes users exactly as before.
ALTER TABLE "user" ADD COLUMN "preferredSlicer" TEXT;
