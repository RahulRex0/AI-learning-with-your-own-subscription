CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE,
  name text NOT NULL DEFAULT 'Learner',
  password_hash text,
  settings jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((email IS NULL) = (password_hash IS NULL))
);

CREATE TABLE IF NOT EXISTS login_sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS login_sessions_expiry ON login_sessions(expires_at);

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
  evidence_count integer NOT NULL DEFAULT 1,
  misconception text,
  due_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (user_id, project_id, normalized),
  FOREIGN KEY (project_id, user_id) REFERENCES projects(id, user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS concept_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  concept_id uuid NOT NULL REFERENCES concepts(id) ON DELETE CASCADE,
  source_type text NOT NULL CHECK (source_type IN ('card', 'quiz', 'tutor')),
  source_id uuid NOT NULL,
  score real NOT NULL CHECK (score BETWEEN 0 AND 100),
  misconception text,
  created_at timestamptz NOT NULL DEFAULT now()
);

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
