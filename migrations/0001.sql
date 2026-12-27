CREATE TABLE reminders (
 id TEXT PRIMARY KEY, channel TEXT NOT NULL, root TEXT NOT NULL, owner TEXT NOT NULL,
 due INTEGER NOT NULL, ready INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
 parent TEXT, last TEXT, failures INTEGER NOT NULL DEFAULT 0, error TEXT
);
CREATE INDEX queue ON reminders(state,ready);
