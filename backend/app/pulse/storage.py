"""Transactions scoped to Pulse, including SQLite's single-writer lock."""

from contextlib import contextmanager
from threading import Lock

from sqlalchemy import bindparam, cast, column, update, values

from app.db import db
from app.shared.pools import get_pool


def pulse_pool():
    return get_pool("pulse", workers=4)


@contextmanager
def write_session(lock: Lock):
    with lock:
        session = db.session()
        try:
            if session.bind.dialect.name == "sqlite":
                session.connection().exec_driver_sql("BEGIN IMMEDIATE")
            yield session
            session.commit()
        except BaseException:
            session.rollback()
            raise


def update_rows(session, table, rows):
    """Update one batch in a single PostgreSQL command or SQLite executemany."""
    if not rows:
        return
    connection = session.connection()
    fields = tuple(name for name in rows[0] if name != "id")
    if connection.dialect.name == "postgresql":
        columns = ("id", *fields)
        incoming = values(*(column(name, table.c[name].type) for name in columns), name="pulse_batch")
        incoming = incoming.data([tuple(row[name] for name in columns) for row in rows])
        connection.execute(update(table).where(table.c.id == incoming.c.id)
                           .values({name: cast(incoming.c[name], table.c[name].type) for name in fields})
                           .values(updated_at=table.c.updated_at))
        return
    query = update(table).where(table.c.id == bindparam("row_id"))
    query = query.values({name: bindparam("row_" + name) for name in fields})
    connection.execute(query.values(updated_at=table.c.updated_at),
                       [{"row_" + name: value for name, value in row.items()} for row in rows])
