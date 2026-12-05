CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE,
  name text NOT NULL DEFAULT 'Learner',
  password_hash text,
  settings jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((email IS NULL) = (password_hash IS NULL))
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS chatgpt_subject text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS chatgpt_login_client_id text;
CREATE UNIQUE INDEX IF NOT EXISTS users_chatgpt_subject ON users(chatgpt_subject);

CREATE TABLE IF NOT EXISTS login_sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS login_sessions_expiry ON login_sessions(expires_at);
CREATE INDEX IF NOT EXISTS login_sessions_user_expiry ON login_sessions(user_id, expires_at);
CREATE INDEX IF NOT EXISTS users_unclaimed_created ON users(created_at, id) WHERE email IS NULL;

CREATE TABLE IF NOT EXISTS shared_inference_grants (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS shared_inference_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL,
  usage_day date NOT NULL,
  tokens bigint NOT NULL CHECK (tokens >= 0),
  expires_at timestamptz NOT NULL,
  released_at timestamptz
);
CREATE INDEX IF NOT EXISTS shared_inference_usage_day ON shared_inference_usage(usage_day);

CREATE TABLE IF NOT EXISTS projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  color text NOT NULL DEFAULT 'violet',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id)
);

CREATE TABLE IF NOT EXISTS study_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid,
  parent_session_id uuid,
  title text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('adaptive', 'personal', 'flashcards', 'plan', 'quiz')),
  archived boolean NOT NULL DEFAULT false,
  temporary boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id),
  FOREIGN KEY (project_id, user_id) REFERENCES projects(id, user_id) ON DELETE SET NULL (project_id),
  FOREIGN KEY (parent_session_id, user_id) REFERENCES study_sessions(id, user_id) ON DELETE SET NULL (parent_session_id)
);
CREATE INDEX IF NOT EXISTS study_sessions_user_updated ON study_sessions(user_id, updated_at DESC);
ALTER TABLE study_sessions ADD COLUMN IF NOT EXISTS branch_snapshot boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL,
  user_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL,
  activity text,
  provider text,
  model text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id, session_id, user_id),
  FOREIGN KEY (session_id, user_id) REFERENCES study_sessions(id, user_id) ON DELETE CASCADE
);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS prompt_version text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS interaction_intent text;
CREATE INDEX IF NOT EXISTS messages_session_time ON messages(session_id, created_at);

CREATE TABLE IF NOT EXISTS artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id uuid NOT NULL,
  session_id uuid NOT NULL,
  user_id uuid NOT NULL,
  component jsonb NOT NULL,
  state jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id, user_id),
  FOREIGN KEY (message_id, session_id, user_id) REFERENCES messages(id, session_id, user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS artifacts_user_updated ON artifacts(user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS artifacts_session ON artifacts(session_id);
CREATE INDEX IF NOT EXISTS artifacts_message ON artifacts(message_id);
ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS state_version integer NOT NULL DEFAULT 0;

-- Cover every write path, including review, grading, and quiz continuation.
CREATE OR REPLACE FUNCTION bump_artifact_state_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.state_version := OLD.state_version + 1;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS artifact_state_version ON artifacts;
CREATE TRIGGER artifact_state_version
  BEFORE UPDATE OF state, component ON artifacts
  FOR EACH ROW EXECUTE FUNCTION bump_artifact_state_version();

CREATE TABLE IF NOT EXISTS materials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid,
  project_id uuid,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  mime_type text NOT NULL,
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (session_id, user_id) REFERENCES study_sessions(id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, user_id) REFERENCES projects(id, user_id) ON DELETE SET NULL (project_id)
);
CREATE INDEX IF NOT EXISTS materials_user ON materials(user_id, created_at DESC);
ALTER TABLE materials ADD COLUMN IF NOT EXISTS upload_request_hash text;

CREATE TABLE IF NOT EXISTS notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid,
  project_id uuid,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  content text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (session_id, user_id) REFERENCES study_sessions(id, user_id) ON DELETE SET NULL (session_id),
  FOREIGN KEY (project_id, user_id) REFERENCES projects(id, user_id) ON DELETE SET NULL (project_id)
);
CREATE INDEX IF NOT EXISTS notes_user ON notes(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS concepts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  concept text NOT NULL,
  normalized text NOT NULL,
  mastery real NOT NULL CHECK (mastery BETWEEN 0 AND 100),
  evidence_count integer NOT NULL DEFAULT 0,
  misconception text,
  due_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (user_id, project_id, normalized),
  FOREIGN KEY (project_id, user_id) REFERENCES projects(id, user_id) ON DELETE CASCADE
);
ALTER TABLE concepts ALTER COLUMN evidence_count SET DEFAULT 0;
ALTER TABLE concepts ALTER COLUMN due_at DROP NOT NULL;
ALTER TABLE concepts ADD COLUMN IF NOT EXISTS mastery_status text NOT NULL DEFAULT 'unassessed'
  CHECK (mastery_status IN ('unassessed', 'practicing', 'provisional', 'verified'));
ALTER TABLE concepts ADD COLUMN IF NOT EXISTS verification_due_at timestamptz;
ALTER TABLE concepts ADD COLUMN IF NOT EXISTS mastery_cycle integer NOT NULL DEFAULT 0 CHECK (mastery_cycle >= 0);
CREATE INDEX IF NOT EXISTS concepts_verification_due ON concepts(user_id, verification_due_at)
  WHERE verification_due_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS concept_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  concept_id uuid NOT NULL REFERENCES concepts(id) ON DELETE CASCADE,
  source_type text NOT NULL CHECK (source_type IN ('card', 'quiz', 'tutor')),
  source_id uuid NOT NULL,
  score real NOT NULL CHECK (score BETWEEN 0 AND 100),
  misconception text,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE concept_evidence ADD COLUMN IF NOT EXISTS purpose text
  CHECK (purpose IN ('diagnostic', 'practice', 'transfer', 'delayed'));
ALTER TABLE concept_evidence ADD COLUMN IF NOT EXISTS outcome text
  CHECK (outcome IN ('independent', 'supported', 'partial', 'incorrect'));
ALTER TABLE concept_evidence ADD COLUMN IF NOT EXISTS hint_count integer CHECK (hint_count >= 0);
ALTER TABLE concept_evidence ADD COLUMN IF NOT EXISTS attempts integer CHECK (attempts >= 1);
ALTER TABLE concept_evidence ADD COLUMN IF NOT EXISTS item_key text;
ALTER TABLE concept_evidence ADD COLUMN IF NOT EXISTS missed_criterion text;
ALTER TABLE concept_evidence ADD COLUMN IF NOT EXISTS mastery_cycle integer CHECK (mastery_cycle >= 0);
CREATE INDEX IF NOT EXISTS concept_evidence_concept_time ON concept_evidence(concept_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS concept_evidence_assessed_item ON concept_evidence(source_id)
  WHERE source_type='quiz' AND purpose IS NOT NULL;

CREATE TABLE IF NOT EXISTS card_reviews (
  artifact_id uuid NOT NULL,
  user_id uuid NOT NULL,
  card_index integer NOT NULL CHECK (card_index >= 0),
  due_at timestamptz NOT NULL,
  interval_days integer NOT NULL CHECK (interval_days >= 0),
  ease real NOT NULL CHECK (ease BETWEEN 1.3 AND 5),
  last_rating text NOT NULL CHECK (last_rating IN ('again', 'hard', 'good', 'easy')),
  repetitions integer NOT NULL CHECK (repetitions >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (artifact_id, card_index),
  FOREIGN KEY (artifact_id, user_id) REFERENCES artifacts(id, user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS card_reviews_user_due ON card_reviews(user_id, due_at);

CREATE TABLE IF NOT EXISTS generation_locks (
  session_id uuid PRIMARY KEY REFERENCES study_sessions(id) ON DELETE CASCADE,
  token uuid NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_turns (
  session_id uuid NOT NULL REFERENCES study_sessions(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  request_hash text,
  attempt_id uuid,
  cancelled boolean NOT NULL DEFAULT false,
  result jsonb,
  PRIMARY KEY (session_id, request_id)
);

CREATE TABLE IF NOT EXISTS siwc_installation (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  host_id uuid NOT NULL DEFAULT gen_random_uuid()
);

CREATE TABLE IF NOT EXISTS siwc_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id text NOT NULL,
  sealed_profile text NOT NULL,
  models jsonb NOT NULL DEFAULT '[]'::jsonb,
  active boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, client_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS siwc_one_active_connection ON siwc_connections(user_id) WHERE active;

-- Durable study storage quotas.
-- Persist ownership for study rows whose parent may already be gone during a cascade.
CREATE OR REPLACE FUNCTION set_study_storage_owner() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF TG_TABLE_NAME = 'concept_evidence' THEN
    SELECT user_id INTO NEW.user_id FROM concepts WHERE id = NEW.concept_id;
  ELSE
    SELECT user_id INTO NEW.user_id FROM study_sessions WHERE id = NEW.session_id;
  END IF;
  IF NEW.user_id IS NULL THEN
    RAISE EXCEPTION 'The parent study item no longer exists' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;

DO $$
DECLARE
  child record;
BEGIN
  FOR child IN SELECT * FROM (VALUES
    ('concept_evidence', 'concepts', 'concept_id'),
    ('generation_locks', 'study_sessions', 'session_id'),
    ('conversation_turns', 'study_sessions', 'session_id')
  ) AS children(name, parent_name, parent_key)
  LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS user_id uuid', child.name);
    IF EXISTS (
      SELECT 1 FROM pg_attribute
      WHERE attrelid = to_regclass(child.name) AND attname = 'user_id' AND NOT attnotnull
    ) THEN
      EXECUTE format('UPDATE %I AS child SET user_id = parent.user_id
        FROM %I AS parent WHERE child.%I = parent.id AND child.user_id IS NULL',
        child.name, child.parent_name, child.parent_key);
      EXECUTE format('ALTER TABLE %I ALTER COLUMN user_id SET NOT NULL', child.name);
    END IF;
    EXECUTE format('DROP TRIGGER IF EXISTS study_storage_owner ON %I', child.name);
    EXECUTE format('CREATE TRIGGER study_storage_owner
      BEFORE INSERT OR UPDATE OF user_id, %I ON %I
      FOR EACH ROW EXECUTE FUNCTION set_study_storage_owner()', child.parent_key, child.name);
  END LOOP;
END;
$$;

CREATE TABLE IF NOT EXISTS storage_quota_limits (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  account_rows bigint NOT NULL DEFAULT 10000 CHECK (account_rows >= 0),
  account_bytes bigint NOT NULL DEFAULT 134217728 CHECK (account_bytes >= 0),
  instance_rows bigint NOT NULL DEFAULT 200000 CHECK (instance_rows >= 0),
  instance_bytes bigint NOT NULL DEFAULT 2147483648 CHECK (instance_bytes >= 0),
  instance_accounts bigint NOT NULL DEFAULT 5000 CHECK (instance_accounts >= 0)
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM storage_quota_limits) THEN
    INSERT INTO storage_quota_limits DEFAULT VALUES;
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS storage_quota_usage (
  scope text NOT NULL CHECK (scope IN ('study', 'accounts')),
  account_id uuid CHECK (scope = 'study' OR account_id IS NULL),
  used_rows bigint NOT NULL CHECK (used_rows >= 0),
  used_bytes bigint NOT NULL CHECK (used_bytes >= 0),
  UNIQUE NULLS NOT DISTINCT (scope, account_id)
);

-- The app takes this lock at the start of multi-statement study and account
-- transactions. The statement trigger also covers writes made in autocommit.
CREATE OR REPLACE FUNCTION lock_study_storage() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(78520932);
  RETURN NULL;
END;
$$;

-- Count the logical UTF-8 payload. A separate row limit bounds fixed metadata.
CREATE OR REPLACE FUNCTION study_storage_bytes(payload jsonb, fields text[]) RETURNS bigint
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(sum(octet_length(convert_to(payload ->> field, 'UTF8'))), 0)
  FROM unnest(fields) AS field;
$$;

CREATE OR REPLACE FUNCTION change_study_storage(
  quota_scope text, owner_id uuid, row_delta bigint, byte_delta bigint,
  row_limit bigint, byte_limit bigint, quota_error text
) RETURNS void
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  current_rows bigint;
  current_bytes bigint;
BEGIN
  IF row_delta = 0 AND byte_delta = 0 THEN
    RETURN;
  END IF;
  SELECT used_rows, used_bytes INTO current_rows, current_bytes
    FROM storage_quota_usage
    WHERE scope = quota_scope AND (account_id = owner_id OR (account_id IS NULL AND owner_id IS NULL));
  current_rows := COALESCE(current_rows, 0) + row_delta;
  current_bytes := COALESCE(current_bytes, 0) + byte_delta;

  -- Existing installations may start above the new ceiling. Always allow
  -- changes that reduce usage or leave the constrained dimension unchanged.
  IF (row_delta > 0 AND current_rows > row_limit)
    OR (byte_delta > 0 AND current_bytes > byte_limit) THEN
    RAISE EXCEPTION 'Storage quota exceeded' USING ERRCODE = quota_error;
  END IF;
  IF owner_id IS NOT NULL AND current_rows = 0 AND current_bytes = 0 THEN
    DELETE FROM storage_quota_usage WHERE scope = quota_scope AND account_id = owner_id;
  ELSE
    INSERT INTO storage_quota_usage(scope, account_id, used_rows, used_bytes)
      VALUES (quota_scope, owner_id, current_rows, current_bytes)
      ON CONFLICT (scope, account_id) DO UPDATE
        SET used_rows = excluded.used_rows, used_bytes = excluded.used_bytes;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION account_study_storage() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  limits storage_quota_limits%ROWTYPE;
  before_bytes bigint := 0;
  after_bytes bigint := 0;
  row_delta bigint := 0;
  before_owner uuid;
  after_owner uuid;
  payload_fields text[] := TG_ARGV;
BEGIN
  IF TG_TABLE_NAME = 'users' THEN
    SELECT * INTO STRICT limits FROM storage_quota_limits;
    PERFORM change_study_storage('accounts', NULL,
      CASE WHEN TG_OP = 'INSERT' THEN 1 ELSE -1 END, 0, limits.instance_accounts, 0, 'P5103');
    RETURN NULL;
  END IF;

  IF TG_OP <> 'INSERT' THEN
    before_owner := OLD.user_id;
    before_bytes := study_storage_bytes(to_jsonb(OLD), payload_fields);
    row_delta := row_delta - 1;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    after_owner := NEW.user_id;
    after_bytes := study_storage_bytes(to_jsonb(NEW), payload_fields);
    row_delta := row_delta + 1;
  END IF;

  IF row_delta = 0 AND before_bytes = after_bytes AND before_owner = after_owner THEN
    RETURN NULL;
  END IF;
  SELECT * INTO STRICT limits FROM storage_quota_limits;
  PERFORM change_study_storage('study', NULL, row_delta, after_bytes - before_bytes,
    limits.instance_rows, limits.instance_bytes, 'P5102');
  IF before_owner IS NOT NULL AND after_owner IS NOT NULL AND before_owner <> after_owner THEN
    PERFORM change_study_storage('study', before_owner, -1, -before_bytes,
      limits.account_rows, limits.account_bytes, 'P5101');
    PERFORM change_study_storage('study', after_owner, 1, after_bytes,
      limits.account_rows, limits.account_bytes, 'P5101');
  ELSE
    PERFORM change_study_storage('study', COALESCE(after_owner, before_owner), row_delta, after_bytes - before_bytes,
      limits.account_rows, limits.account_bytes, 'P5101');
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS study_storage_lock ON storage_quota_limits;
CREATE TRIGGER study_storage_lock BEFORE INSERT OR UPDATE OR DELETE ON storage_quota_limits
  FOR EACH STATEMENT EXECUTE FUNCTION lock_study_storage();
DROP TRIGGER IF EXISTS study_storage_lock ON users;
CREATE TRIGGER study_storage_lock BEFORE INSERT OR UPDATE OR DELETE ON users
  FOR EACH STATEMENT EXECUTE FUNCTION lock_study_storage();
DROP TRIGGER IF EXISTS study_storage_accounting ON users;
CREATE TRIGGER study_storage_accounting AFTER INSERT OR DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION account_study_storage();

DO $$
DECLARE
  source record;
  tables text := 'users';
  trigger_args text;
  seed_queries text := '';
BEGIN
  FOR source IN SELECT * FROM (VALUES
    ('projects', ARRAY['title', 'color']),
    ('study_sessions', ARRAY['title', 'mode']),
    ('messages', ARRAY['role', 'content', 'activity', 'provider', 'model', 'prompt_version', 'interaction_intent']),
    ('artifacts', ARRAY['component', 'state']),
    ('materials', ARRAY['name', 'mime_type', 'content', 'upload_request_hash']),
    ('notes', ARRAY['title', 'content']),
    ('concepts', ARRAY['concept', 'normalized', 'misconception']),
    ('concept_evidence', ARRAY['source_type', 'misconception', 'purpose', 'outcome', 'item_key', 'missed_criterion']),
    ('card_reviews', ARRAY['last_rating']),
    ('generation_locks', ARRAY[]::text[]),
    ('conversation_turns', ARRAY['request_hash', 'result'])
  ) AS sources(name, payload_fields)
  LOOP
    SELECT COALESCE(string_agg(quote_literal(field), ', '), '') INTO trigger_args
      FROM unnest(source.payload_fields) AS field;
    EXECUTE format('DROP TRIGGER IF EXISTS study_storage_lock ON %I', source.name);
    EXECUTE format('CREATE TRIGGER study_storage_lock BEFORE INSERT OR UPDATE OR DELETE ON %I
      FOR EACH STATEMENT EXECUTE FUNCTION lock_study_storage()', source.name);
    EXECUTE format('DROP TRIGGER IF EXISTS study_storage_accounting ON %I', source.name);
    EXECUTE format('CREATE TRIGGER study_storage_accounting AFTER INSERT OR UPDATE OR DELETE ON %I
      FOR EACH ROW EXECUTE FUNCTION account_study_storage(%s)', source.name, trigger_args);

    tables := tables || ', ' || quote_ident(source.name);
    seed_queries := concat_ws(' UNION ALL ', NULLIF(seed_queries, ''), format(
      'SELECT t.user_id, count(*) AS rows, sum(study_storage_bytes(to_jsonb(t), %L)) AS bytes
       FROM %I AS t GROUP BY t.user_id', source.payload_fields, source.name));
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM storage_quota_usage WHERE scope = 'study' AND account_id IS NULL) THEN
    EXECUTE 'LOCK TABLE ' || tables || ' IN SHARE ROW EXCLUSIVE MODE';
    EXECUTE format('INSERT INTO storage_quota_usage(scope, account_id, used_rows, used_bytes)
      SELECT ''study'', user_id, COALESCE(sum(rows), 0), COALESCE(sum(bytes), 0)
      FROM (%s) AS totals GROUP BY GROUPING SETS ((user_id), ())', seed_queries);
    INSERT INTO storage_quota_usage(scope, account_id, used_rows, used_bytes)
      SELECT 'accounts', NULL, count(*), 0 FROM users;
  END IF;
END;
$$;
