BEGIN;

ALTER TABLE "hh_platform_settings"
  ADD COLUMN "supportContacts" JSONB,
  ADD CONSTRAINT "hh_platform_settings_support_contacts_array"
    CHECK ("supportContacts" IS NULL OR jsonb_typeof("supportContacts") = 'array');

COMMIT;
