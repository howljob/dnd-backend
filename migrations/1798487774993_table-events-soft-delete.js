/**
 * Лента стола: удаление записей. Запись не стирается из базы, а помечается удалённой
 * (кто и когда) — в ленте и истории её больше не видно.
 *
 * @param {import('node-pg-migrate').MigrationBuilder} pgm
 */
exports.up = (pgm) => {
  pgm.addColumns('table_events', {
    deleted_at: {
      type: 'timestamptz',
      notNull: false
    },
    deleted_by: {
      type: 'uuid',
      notNull: false,
      references: 'users',
      onDelete: 'SET NULL'
    }
  });
};

/**
 * @param {import('node-pg-migrate').MigrationBuilder} pgm
 */
exports.down = (pgm) => {
  pgm.dropColumns('table_events', ['deleted_at', 'deleted_by']);
};
