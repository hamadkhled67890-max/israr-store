// Picks the database: Postgres when DATABASE_URL is set (permanent, e.g. Neon free),
// otherwise a local SQLite file in DATA_DIR. Both expose the same async API.
module.exports = process.env.DATABASE_URL ? require('./db-pg') : require('./db-sqlite');
module.exports.kind = process.env.DATABASE_URL ? 'postgres' : 'sqlite';
