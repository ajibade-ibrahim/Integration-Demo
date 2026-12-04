-- One-off, idempotent rename of the Slack-specific conversation tables to the
-- provider-neutral Conversation tables.
--
-- This repository has no `prisma/migrations` history and deploys with
-- `prisma db push`. A plain `db push` would treat the renamed models as
-- drop-and-create and destroy Slack data, so this script must run first:
--
--   psql "$DIRECT_URL" -f prisma/sql/001-conversation-model.sql
--   npx prisma generate
--   npm run db:push
--
-- Every step is guarded so a partially applied run can be executed again.

-- ---------------------------------------------------------------------------
-- 1. Rename tables
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('"SlackConversationMapping"') IS NOT NULL
     AND to_regclass('"ConversationMapping"') IS NULL THEN
    ALTER TABLE "SlackConversationMapping" RENAME TO "ConversationMapping";
  END IF;

  IF to_regclass('"SlackConversationMember"') IS NOT NULL
     AND to_regclass('"ConversationMember"') IS NULL THEN
    ALTER TABLE "SlackConversationMember" RENAME TO "ConversationMember";
  END IF;

  IF to_regclass('"SlackMessage"') IS NOT NULL
     AND to_regclass('"ConversationMessage"') IS NULL THEN
    ALTER TABLE "SlackMessage" RENAME TO "ConversationMessage";
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Rename columns
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  tbl text;
  old_name text;
  new_name text;
BEGIN
  FOR tbl, old_name, new_name IN
    SELECT * FROM (VALUES
      ('ConversationMember',  'slackUserId',  'providerUserId'),
      ('ConversationMessage', 'threadRootTs', 'threadRootId')
    ) AS t(a, b, c)
  LOOP
    IF to_regclass(format('%I', tbl)) IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name = tbl AND column_name = old_name
       )
       AND NOT EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name = tbl AND column_name = new_name
       ) THEN
      EXECUTE format('ALTER TABLE %I RENAME COLUMN %I TO %I', tbl, old_name, new_name);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Add the soft-delete tombstone
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('"ConversationMessage"') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name = 'ConversationMessage'
         AND column_name = 'deletedAt'
     ) THEN
    ALTER TABLE "ConversationMessage" ADD COLUMN "deletedAt" TIMESTAMP(3);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Rename constraints to the names Prisma expects for the new models.
--    Renaming a constraint also renames its backing index in PostgreSQL.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  relation text;
  old_name text;
  new_name text;
BEGIN
  FOR relation, old_name, new_name IN
    SELECT * FROM (VALUES
      ('ConversationMapping', 'SlackConversationMapping_pkey', 'ConversationMapping_pkey'),
      ('ConversationMapping', 'SlackConversationMapping_integrationId_conversationId_key', 'ConversationMapping_integrationId_conversationId_key'),
      ('ConversationMapping', 'SlackConversationMapping_integrationId_fkey', 'ConversationMapping_integrationId_fkey'),
      ('ConversationMapping', 'SlackConversationMapping_customerId_fkey', 'ConversationMapping_customerId_fkey'),

      ('ConversationMember', 'SlackConversationMember_pkey', 'ConversationMember_pkey'),
      ('ConversationMember', 'SlackConversationMember_mappingId_slackUserId_key', 'ConversationMember_mappingId_providerUserId_key'),
      ('ConversationMember', 'SlackConversationMember_integrationId_fkey', 'ConversationMember_integrationId_fkey'),
      ('ConversationMember', 'SlackConversationMember_mappingId_fkey', 'ConversationMember_mappingId_fkey'),

      ('ConversationMessage', 'SlackMessage_pkey', 'ConversationMessage_pkey'),
      ('ConversationMessage', 'SlackMessage_integrationId_externalSourceId_key', 'ConversationMessage_integrationId_externalSourceId_key'),
      ('ConversationMessage', 'SlackMessage_integrationId_fkey', 'ConversationMessage_integrationId_fkey'),
      ('ConversationMessage', 'SlackMessage_mappingId_fkey', 'ConversationMessage_mappingId_fkey'),
      ('ConversationMessage', 'SlackMessage_authorContactId_fkey', 'ConversationMessage_authorContactId_fkey')
    ) AS t(r, o, n)
  LOOP
    IF to_regclass(format('%I', relation)) IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM pg_constraint c
         WHERE c.conrelid = to_regclass(format('%I', relation))
           AND c.conname = old_name
       )
       AND NOT EXISTS (
         SELECT 1 FROM pg_constraint c
         WHERE c.conrelid = to_regclass(format('%I', relation))
           AND c.conname = new_name
       ) THEN
      EXECUTE format(
        'ALTER TABLE %I RENAME CONSTRAINT %I TO %I',
        relation, old_name, new_name
      );
    END IF;
  END LOOP;
END $$;

-- Postgres does not rename the underlying index when a *unique index* was
-- created outside a constraint in the old schema. Handle that case, and rename
-- the ordinary indexes, to the names Prisma expects.
DO $$
DECLARE
  old_name text;
  new_name text;
BEGIN
  FOR old_name, new_name IN
    SELECT * FROM (VALUES
      ('SlackConversationMapping_integrationId_idx', 'ConversationMapping_integrationId_idx'),
      ('SlackConversationMapping_customerId_idx', 'ConversationMapping_customerId_idx'),

      ('SlackConversationMember_integrationId_idx', 'ConversationMember_integrationId_idx'),
      ('SlackConversationMember_mappingId_idx', 'ConversationMember_mappingId_idx'),
      ('SlackConversationMember_mappingId_slackUserId_key', 'ConversationMember_mappingId_providerUserId_key'),

      ('SlackMessage_integrationId_sentAt_idx', 'ConversationMessage_integrationId_sentAt_idx'),
      ('SlackMessage_mappingId_threadRootTs_idx', 'ConversationMessage_mappingId_threadRootId_idx'),
      ('SlackMessage_sentAt_idx', 'ConversationMessage_sentAt_idx'),
      ('SlackMessage_authorContactId_idx', 'ConversationMessage_authorContactId_idx')
    ) AS t(o, n)
  LOOP
    IF to_regclass(format('%I', old_name)) IS NOT NULL
       AND to_regclass(format('%I', new_name)) IS NULL THEN
      EXECUTE format('ALTER INDEX %I RENAME TO %I', old_name, new_name);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 5. Provider-neutral conversation kinds
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('"ConversationMapping"') IS NOT NULL THEN
    UPDATE "ConversationMapping"
       SET "conversationKind" = 'direct_chat'
     WHERE "conversationKind" = 'connect_dm';
    UPDATE "ConversationMapping"
       SET "conversationKind" = 'group_chat'
     WHERE "conversationKind" = 'group_dm';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 6. Rewrite stored target-object strings and Slack field paths
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('"FieldMapping"') IS NOT NULL THEN
    UPDATE "FieldMapping"
       SET "targetObject" = 'conversationMessage'
     WHERE "targetObject" = 'slackMessage';

    UPDATE "FieldMapping"
       SET "sourceFieldPath" = 'threadRootId'
     WHERE "targetObject" = 'conversationMessage'
       AND "sourceFieldPath" = 'threadRootTs';

    UPDATE "FieldMapping"
       SET "targetFieldPath" = 'threadRootId'
     WHERE "targetObject" = 'conversationMessage'
       AND "targetFieldPath" = 'threadRootTs';

    -- Resolve rows that collided during the rewrite, keeping the oldest.
    DELETE FROM "FieldMapping" a
     USING "FieldMapping" b
     WHERE a.ctid < b.ctid
       AND a."integrationId" = b."integrationId"
       AND a."functionName" = b."functionName"
       AND a."targetObject" = b."targetObject"
       AND a."targetFieldPath" = b."targetFieldPath";
  END IF;

  IF to_regclass('"DiscoveredField"') IS NOT NULL THEN
    UPDATE "DiscoveredField"
       SET "targetObject" = 'conversationMessage'
     WHERE "targetObject" = 'slackMessage';

    UPDATE "DiscoveredField"
       SET "path" = 'threadRootId'
     WHERE "targetObject" = 'conversationMessage'
       AND "path" = 'threadRootTs';

    DELETE FROM "DiscoveredField" a
     USING "DiscoveredField" b
     WHERE a.ctid < b.ctid
       AND a."integrationId" = b."integrationId"
       AND a."functionName" = b."functionName"
       AND a."targetObject" = b."targetObject"
       AND a."path" = b."path";
  END IF;
END $$;
