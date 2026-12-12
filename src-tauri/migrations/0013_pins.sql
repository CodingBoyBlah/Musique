-- Sidebar pins, kept per account so nothing an account flow does to the
-- library tables can take them away. `owner` is "<provider>:<user id>".
--
-- Deliberately outside the library: an account switch does not stash this
-- table and a sign-in by another account does not purge it (rows are scoped by
-- owner, so one account never sees another's). Only signing out of the last
-- account clears it. A row goes away when, and only when, it is unpinned.
CREATE TABLE IF NOT EXISTS pins (
    owner     TEXT    NOT NULL,
    id        TEXT    NOT NULL,
    kind      TEXT    NOT NULL CHECK (kind IN ('playlist', 'album')),
    name      TEXT    NOT NULL DEFAULT '',
    image_url TEXT,
    pinned_at INTEGER NOT NULL,
    PRIMARY KEY (owner, id)
);
