import express from "express";
import { createServer as createViteServer } from "vite";
import Database from "better-sqlite3";
import path from "path";
import fs from "fs";
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import * as XLSX from 'xlsx';

import { downloadDbFromFirestore, scheduleDbSync, forceSyncDbToFirestore, getCloudSyncStatus, reconcileCloudBase } from './src/firestore-sync.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Vercel compatibility
const isVercel = process.env.VERCEL === '1';
const dbPath = process.env.RAPPORTINI_DB_PATH
  ? path.resolve(process.env.RAPPORTINI_DB_PATH)
  : isVercel
    ? path.resolve("/tmp", "rapportini.db")
    : path.resolve(__dirname, "storage", "rapportini.db");

console.log(`[SERVER] Database path: ${dbPath} (Vercel: ${isVercel})`);

const storageDir = path.dirname(dbPath);
if (!fs.existsSync(storageDir)) {
  fs.mkdirSync(storageDir, { recursive: true });
}

let db: Database.Database;

export function saveDatabaseJsonBackup() {
  try {
    if (!db) return;
    const backupData = {
      timestamp: new Date().toISOString(),
      clients: db.prepare("SELECT * FROM clients").all(),
      client_machines: db.prepare("SELECT * FROM client_machines").all(),
      technicians: db.prepare("SELECT * FROM technicians").all(),
      articles: db.prepare("SELECT * FROM articles").all(),
      companies: db.prepare("SELECT * FROM companies").all(),
      reports: db.prepare("SELECT * FROM reports").all(),
      report_days: db.prepare("SELECT * FROM report_days").all(),
      report_items: db.prepare("SELECT * FROM report_items").all(),
      report_technicians: db.prepare("SELECT * FROM report_technicians").all(),
      technician_events: db.prepare("SELECT * FROM technician_events").all(),
      settings: db.prepare("SELECT * FROM settings").all(),
      deleted_records: db.prepare("SELECT * FROM deleted_records").all()
    };
    const jsonPath = path.resolve(storageDir, 'backup_data.json');
    fs.writeFileSync(jsonPath, JSON.stringify(backupData), 'utf8');
    if (fs.existsSync(dbPath)) {
      try {
        fs.copyFileSync(dbPath, `${dbPath}.bak`);
      } catch (_) {}
    }
  } catch (e) {
    console.warn("[BACKUP] Warning creating database backup:", e);
  }
}

export function restoreBackupToDatabase(backup: any) {
  if (!backup || !db) return;
  try {
    db.pragma('foreign_keys = OFF');
    const tx = db.transaction(() => {
      const tables = [
        'clients', 'client_machines', 'technicians', 'articles', 'companies',
        'reports', 'report_technicians', 'report_days', 'report_items',
        'technician_events', 'settings', 'deleted_records'
      ];
      for (const t of tables) {
        const rows = backup[t];
        if (Array.isArray(rows) && rows.length > 0) {
          db.prepare(`DELETE FROM "${t}"`).run();
          const keys = Object.keys(rows[0]);
          const cols = keys.map(k => `"${k}"`).join(', ');
          const placeholders = keys.map(() => '?').join(', ');
          const stmt = db.prepare(`INSERT OR REPLACE INTO "${t}" (${cols}) VALUES (${placeholders})`);
          for (const row of rows) {
            const values = keys.map(k => row[k] !== undefined ? row[k] : null);
            stmt.run(...values);
          }
        }
      }
    });
    tx();
    db.pragma('foreign_keys = ON');
    console.log("[DB] Restored tables from backup successfully.");
  } catch (err) {
    console.error("[DB] Failed to restore tables from backup:", err);
  }
}

export function recordDeletion(entity: string, id: number | null, uuid?: string | null) {
  try {
    if (!db) return;
    db.prepare(`
      INSERT INTO deleted_records (entity, record_id, record_uuid, deleted_at)
      VALUES (?, ?, ?, ?)
    `).run(
      entity,
      id || null,
      uuid ? uuid.toLowerCase().trim() : null,
      new Date().toISOString()
    );
  } catch (e) {
    console.warn(`[DELETION] Failed to record deletion for ${entity}:`, e);
  }
}

// A deletion tombstone must be honoured by EVERY write path, not
// only by the merge: a stale client (old tab/phone cache) that saves
// or syncs a report deleted elsewhere must never resurrect it.
// Match by UUID when present; numeric id only when no UUID is given
// (ids are reassigned after restores and may belong to a new record).
export function isRecordDeleted(entity: string, id?: number | null, uuid?: string | null): boolean {
  try {
    if (!db) return false;
    if (uuid) {
      const row = db.prepare(
        "SELECT id FROM deleted_records WHERE entity = ? AND LOWER(TRIM(record_uuid)) = LOWER(TRIM(?)) LIMIT 1"
      ).get(entity, uuid) as any;
      return !!row;
    }
    if (id !== undefined && id !== null && Number(id) > 0) {
      const row = db.prepare(
        "SELECT id FROM deleted_records WHERE entity = ? AND record_id = ? LIMIT 1"
      ).get(entity, Number(id)) as any;
      return !!row;
    }
    return false;
  } catch { return false; }
}

export function checkpointDatabase() {
  try {
    if (db) {
      db.pragma('wal_checkpoint(TRUNCATE)');
      saveDatabaseJsonBackup();
    }
  } catch (e) {
    console.warn("[DB] Warning during wal_checkpoint:", e);
  }
}

export function closeDatabase() {
  try {
    if (db) {
      try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (e) {}
      saveDatabaseJsonBackup();
      db.close();
      console.log("[DB] Database closed cleanly.");
    }
  } catch (e) {
    console.warn("[DB] Warning during closeDatabase:", e);
  }
}

export function reloadDatabase() {
  try {
    if (db) {
      try { db.close(); } catch (e) {}
    }
    db = new Database(dbPath);
    db.pragma('foreign_keys = ON');
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    console.log("[DB] Database reloaded successfully from disk.");
  } catch (e) {
    console.error("[DB] Failed to reload database:", e);
  }
}

async function initDatabase() {
  const dbExists = fs.existsSync(dbPath);
  if (!dbExists || fs.statSync(dbPath).size < 100) {
    await downloadDbFromFirestore(dbPath, true);
  }
  
  console.log(`[DB] Initializing database at: ${dbPath}`);
  if (!dbExists) {
    console.log(`[DB] Database file not found. A new one will be created.`);
  } else {
    const stats = fs.statSync(dbPath);
    console.log(`[DB] Database file found. Size: ${stats.size} bytes. Last modified: ${stats.mtime}`);
  }

  try {
    db = new Database(dbPath);
    // Test that the database file is readable
    db.prepare("SELECT 1").get();
  } catch (openErr: any) {
    console.error(`[DB] Error opening database at ${dbPath}:`, openErr);
    if (fs.existsSync(dbPath)) {
      try {
        fs.renameSync(dbPath, `${dbPath}.corrupt.${Date.now()}`);
        console.log(`[DB] Corrupted database backed up and reset.`);
      } catch (e) {}
    }
    db = new Database(dbPath);
  }
  
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('cache_size = -64000');
  db.pragma('temp_store = MEMORY');

  // Migrations
  try { db.exec(`ALTER TABLE reports ADD COLUMN description_en TEXT;`); } catch (e) {}
  try { db.exec(`ALTER TABLE reports ADD COLUMN description_es TEXT;`); } catch (e) {}

  try {
    // Initialize Database
    db.exec(`
      CREATE TABLE IF NOT EXISTS clients (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        address TEXT,
        phone TEXT,
        email TEXT,
        km REAL DEFAULT 0,
        uuid TEXT
      );

      CREATE TABLE IF NOT EXISTS client_machines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_id INTEGER,
        brand TEXT,
        type TEXT,
        serial_number TEXT,
        year TEXT,
        FOREIGN KEY(client_id) REFERENCES clients(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS technicians (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        specialization TEXT,
        phone TEXT,
        email TEXT,
        notes TEXT,
        code TEXT UNIQUE,
        uuid TEXT
      );

      CREATE TABLE IF NOT EXISTS articles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT UNIQUE NOT NULL,
        description TEXT,
        price REAL DEFAULT 0,
        stock REAL DEFAULT 0,
        uuid TEXT
      );

      CREATE TABLE IF NOT EXISTS companies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        address TEXT,
        phone TEXT,
        vat TEXT,
        email TEXT,
        logo TEXT,
        uuid TEXT
      );

      CREATE TABLE IF NOT EXISTS reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_id INTEGER,
        technician_id INTEGER,
        machine_id INTEGER,
        company_id INTEGER,
        description TEXT,
        description_en TEXT,
        description_es TEXT,
        signature_client TEXT,
        signature_tech TEXT,
        client_km REAL DEFAULT 0,
        extra_km REAL DEFAULT 0,
        uuid TEXT,
        FOREIGN KEY(client_id) REFERENCES clients(id) ON DELETE CASCADE,
        FOREIGN KEY(technician_id) REFERENCES technicians(id) ON DELETE CASCADE,
        FOREIGN KEY(company_id) REFERENCES companies(id) ON DELETE CASCADE,
        FOREIGN KEY(machine_id) REFERENCES client_machines(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS report_technicians (
        report_id INTEGER,
        technician_id INTEGER,
        PRIMARY KEY (report_id, technician_id),
        FOREIGN KEY(report_id) REFERENCES reports(id) ON DELETE CASCADE,
        FOREIGN KEY(technician_id) REFERENCES technicians(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS report_days (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        report_id INTEGER,
        date TEXT,
        travel_hours REAL DEFAULT 0,
        work_hours REAL DEFAULT 0,
        meals INTEGER DEFAULT 0,
        overnight BOOLEAN DEFAULT 0,
        FOREIGN KEY(report_id) REFERENCES reports(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS report_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        report_id INTEGER,
        article_id INTEGER,
        quantity REAL,
        FOREIGN KEY(report_id) REFERENCES reports(id) ON DELETE CASCADE,
        FOREIGN KEY(article_id) REFERENCES articles(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS appointments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT,
        time TEXT,
        description TEXT,
        alert BOOLEAN
      );

      CREATE TABLE IF NOT EXISTS technician_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        technician_id INTEGER,
        report_id INTEGER,
        date TEXT,
        type TEXT,
        description TEXT,
        FOREIGN KEY(technician_id) REFERENCES technicians(id) ON DELETE CASCADE,
        FOREIGN KEY(report_id) REFERENCES reports(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT
      );

      CREATE TABLE IF NOT EXISTS deleted_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entity TEXT NOT NULL,
        record_id INTEGER,
        record_uuid TEXT,
        deleted_at TEXT
      );

      -- Default settings
      INSERT OR IGNORE INTO settings (key, value) VALUES ('password', 'pab2000srl');
      INSERT OR IGNORE INTO settings (key, value) VALUES ('admin_code', 'admin123');
      INSERT OR IGNORE INTO settings (key, value) VALUES ('logo', '');
    `);
    console.log("[DB] Database initialized successfully.");

    // Auto-restore from backup if database is fresh/empty
    try {
      const repC = (db.prepare("SELECT count(*) as c FROM reports").get() as any)?.c || 0;
      const clC = (db.prepare("SELECT count(*) as c FROM clients").get() as any)?.c || 0;
      const artC = (db.prepare("SELECT count(*) as c FROM articles").get() as any)?.c || 0;
      if (repC === 0 && clC === 0 && artC === 0) {
        console.log("[DB] Fresh database detected. Checking backup_data.json for restore...");
        const jsonPath = path.resolve(storageDir, 'backup_data.json');
        if (fs.existsSync(jsonPath)) {
          const raw = fs.readFileSync(jsonPath, 'utf8');
          const backup = JSON.parse(raw);
          restoreBackupToDatabase(backup);
        }
      } else {
        saveDatabaseJsonBackup();
      }
    } catch (checkErr) {
      console.warn("[DB] Backup check warning:", checkErr);
    }
  } catch (err) {
    console.error("CRITICAL: Database initialization failed:", err);
    process.exit(1);
  }

  // Add UUID columns if they don't exist
  try { db.prepare("ALTER TABLE articles ADD COLUMN price REAL DEFAULT 0").run(); } catch (e) {}
  try { db.prepare("ALTER TABLE articles ADD COLUMN stock REAL DEFAULT 0").run(); } catch (e) {}
  try { db.prepare("ALTER TABLE reports ADD COLUMN uuid TEXT").run(); } catch (e) {}
  try { db.prepare("ALTER TABLE clients ADD COLUMN uuid TEXT").run(); } catch (e) {}
  try { db.prepare("ALTER TABLE companies ADD COLUMN uuid TEXT").run(); } catch (e) {}
  try { db.prepare("ALTER TABLE technicians ADD COLUMN uuid TEXT").run(); } catch (e) {}
  try { db.prepare("ALTER TABLE articles ADD COLUMN uuid TEXT").run(); } catch (e) {}

  try { db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_reports_uuid ON reports(uuid)").run(); } catch (e) {}
  try { db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_uuid ON clients(uuid)").run(); } catch (e) {}
  try { db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_companies_uuid ON companies(uuid)").run(); } catch (e) {}
  try { db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_technicians_uuid ON technicians(uuid)").run(); } catch (e) {}
  try { db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_articles_uuid ON articles(uuid)").run(); } catch (e) {}
  try { db.prepare("CREATE INDEX IF NOT EXISTS idx_report_days_report_id ON report_days(report_id)").run(); } catch (e) {}
  try { db.prepare("CREATE INDEX IF NOT EXISTS idx_report_items_report_id ON report_items(report_id)").run(); } catch (e) {}
  try { db.prepare("CREATE INDEX IF NOT EXISTS idx_report_techs_report_id ON report_technicians(report_id)").run(); } catch (e) {}
  try { db.prepare("CREATE INDEX IF NOT EXISTS idx_reports_client_id ON reports(client_id)").run(); } catch (e) {}
  try { db.prepare("CREATE INDEX IF NOT EXISTS idx_reports_tech_id ON reports(technician_id)").run(); } catch (e) {}
  try { db.prepare("CREATE INDEX IF NOT EXISTS idx_tech_events_report_id ON technician_events(report_id)").run(); } catch (e) {}
  try { db.prepare("CREATE INDEX IF NOT EXISTS idx_tech_events_tech_date ON technician_events(technician_id, date)").run(); } catch (e) {}

  // Migration: Add missing columns and fix constraints
  const tablesToFix = [
    { name: 'clients', sql: `CREATE TABLE clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      address TEXT,
      phone TEXT,
      email TEXT,
      km REAL DEFAULT 0,
      uuid TEXT
    )` },
    { name: 'client_machines', sql: `CREATE TABLE client_machines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER,
      brand TEXT,
      type TEXT,
      serial_number TEXT,
      year TEXT,
      FOREIGN KEY(client_id) REFERENCES clients(id) ON DELETE CASCADE
    )` },
    { name: 'technicians', sql: `CREATE TABLE technicians (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      specialization TEXT,
      phone TEXT,
      email TEXT,
      notes TEXT,
      code TEXT UNIQUE,
      uuid TEXT
    )` },
    { name: 'articles', sql: `CREATE TABLE articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE NOT NULL,
      description TEXT,
      price REAL DEFAULT 0,
      stock REAL DEFAULT 0,
      uuid TEXT
    )` },
    { name: 'companies', sql: `CREATE TABLE companies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      address TEXT,
      phone TEXT,
      vat TEXT,
      email TEXT,
      logo TEXT,
      uuid TEXT
    )` },
    { name: 'reports', sql: `CREATE TABLE reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER,
      technician_id INTEGER,
      machine_id INTEGER,
      company_id INTEGER,
      description TEXT,
      signature_client TEXT,
      signature_tech TEXT,
      client_km REAL DEFAULT 0,
      extra_km REAL DEFAULT 0,
      uuid TEXT,
      FOREIGN KEY(client_id) REFERENCES clients(id) ON DELETE CASCADE,
      FOREIGN KEY(technician_id) REFERENCES technicians(id) ON DELETE CASCADE,
      FOREIGN KEY(machine_id) REFERENCES client_machines(id) ON DELETE SET NULL,
      FOREIGN KEY(company_id) REFERENCES companies(id) ON DELETE SET NULL
    )` },
    { name: 'report_days', sql: `CREATE TABLE report_days (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      report_id INTEGER,
      date TEXT,
      travel_hours REAL DEFAULT 0,
      work_hours REAL DEFAULT 0,
      meals INTEGER DEFAULT 0,
      overnight BOOLEAN DEFAULT 0,
      FOREIGN KEY(report_id) REFERENCES reports(id) ON DELETE CASCADE
    )` },
    { name: 'report_items', sql: `CREATE TABLE report_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      report_id INTEGER,
      article_id INTEGER,
      quantity REAL,
      FOREIGN KEY(report_id) REFERENCES reports(id) ON DELETE CASCADE,
      FOREIGN KEY(article_id) REFERENCES articles(id) ON DELETE CASCADE
    )` },
    { name: 'technician_events', sql: `CREATE TABLE technician_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      technician_id INTEGER,
      report_id INTEGER,
      date TEXT,
      type TEXT,
      description TEXT,
      FOREIGN KEY(technician_id) REFERENCES technicians(id) ON DELETE CASCADE,
      FOREIGN KEY(report_id) REFERENCES reports(id) ON DELETE CASCADE
    )` }
  ];

  db.pragma('foreign_keys = OFF');
  for (const table of tablesToFix) {
    const currentSql = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name=?`).get(table.name)?.sql;
    const needsMigration = !currentSql || 
                           (table.name !== 'clients' && table.name !== 'articles' && table.name !== 'companies' && table.name !== 'technicians' && !currentSql.includes('CASCADE')) ||
                           (table.name === 'technicians' && !currentSql.includes('UNIQUE')) ||
                           (table.name === 'technician_events' && !currentSql.includes('report_id')) ||
                           (table.name === 'reports' && !currentSql.includes('company_id')) ||
                           (table.name === 'reports' && currentSql.includes('REFERENCES client_machines(id) ON DELETE CASCADE')) ||
                           (table.name === 'articles' && (!currentSql.includes('price') || !currentSql.includes('stock'))) ||
                           (currentSql.includes('_old'));
    
    if (needsMigration) {
      console.log(`Force migrating ${table.name}...`);
      try {
        db.transaction(() => {
          db.exec(`DROP TABLE IF EXISTS ${table.name}_temp`);
          if (currentSql) {
            db.exec(`CREATE TABLE ${table.name}_temp AS SELECT * FROM ${table.name}`);
          }
          db.exec(`DROP TABLE IF EXISTS ${table.name}`);
          db.exec(`DROP TABLE IF EXISTS ${table.name}_old`);
          db.exec(table.sql);
          if (currentSql) {
            const columns = (db.prepare(`PRAGMA table_info(${table.name})`).all() as any[]).map(c => c.name);
            const tempColumns = (db.prepare(`PRAGMA table_info(${table.name}_temp)`).all() as any[]).map(c => c.name);
            const commonColumns = columns.filter(c => tempColumns.includes(c));
            if (commonColumns.length > 0) {
              const cols = commonColumns.join(', ');
              db.exec(`INSERT INTO ${table.name} (${cols}) SELECT ${cols} FROM ${table.name}_temp`);
            }
            db.exec(`DROP TABLE ${table.name}_temp`);
          }
        })();
      } catch (e) {
        console.error(`Failed to migrate ${table.name}:`, e);
      }
    }
  }
  db.pragma('foreign_keys = ON');

  const tables = {
    clients: ['km'],
    technicians: ['specialization', 'phone', 'email', 'notes', 'code'],
    reports: ['client_km', 'extra_km', 'machine_id', 'company_id']
  };

  for (const [table, columns] of Object.entries(tables)) {
    const tableInfo = db.prepare(`PRAGMA table_info(${table})`).all() as any[];
    const existingColumns = tableInfo.map(c => c.name);
    for (const col of columns) {
      if (!existingColumns.includes(col)) {
        try {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${col === 'km' || col.endsWith('_km') ? 'REAL DEFAULT 0' : 'TEXT'}`);
        } catch (e) {
          console.error(`Error adding column ${col} to ${table}:`, e);
        }
      }
    }
  }

  // Deduplication cleanup for existing database records to prevent distorted statistics
  try {
    db.transaction(() => {
      // 0. Ensure all records have stable UUIDs
      for (const table of ['clients', 'technicians', 'articles', 'companies', 'reports']) {
        const rows = db.prepare(`SELECT id FROM ${table} WHERE uuid IS NULL OR uuid = ''`).all() as { id: number }[];
        if (rows.length > 0) {
          const updateUuid = db.prepare(`UPDATE ${table} SET uuid = ? WHERE id = ?`);
          for (const row of rows) {
            const newUuid = crypto.randomUUID ? crypto.randomUUID() : `${table}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
            updateUuid.run(newUuid, row.id);
          }
          console.log(`[DB] Backfilled ${rows.length} missing UUIDs for table ${table}.`);
        }
      }

      // 1. Deduplicate report_days
      db.exec(`
        DELETE FROM report_days 
        WHERE id NOT IN (
          SELECT MIN(id) FROM report_days 
          GROUP BY report_id, date, travel_hours, work_hours, meals, overnight
        )
      `);

      // 2. Deduplicate report_items
      db.exec(`
        DELETE FROM report_items 
        WHERE id NOT IN (
          SELECT MIN(id) FROM report_items 
          GROUP BY report_id, article_id, quantity
        )
      `);

      // 3. Deduplicate client_machines
      db.exec(`
        DELETE FROM client_machines 
        WHERE id NOT IN (
          SELECT MIN(id) FROM client_machines 
          GROUP BY client_id, COALESCE(brand,''), COALESCE(type,''), COALESCE(serial_number,''), COALESCE(year,'')
        )
      `);

      // 4. Deduplicate technician_events
      db.exec(`
        DELETE FROM technician_events 
        WHERE id NOT IN (
          SELECT MIN(id) FROM technician_events 
          GROUP BY technician_id, COALESCE(report_id, 0), date, type, COALESCE(description,'')
        )
      `);

      // 5. Deduplicate clients with same UUID or same normalized name
      const allClients = db.prepare("SELECT * FROM clients ORDER BY id ASC").all() as any[];
      const seenClientNames = new Map<string, number>();
      const seenClientUuids = new Map<string, number>();
      for (const cl of allClients) {
        const normName = (cl.name || '').trim().toLowerCase();
        const primaryId = (cl.uuid && seenClientUuids.get(cl.uuid)) || (normName && seenClientNames.get(normName));
        if (primaryId && primaryId !== cl.id) {
          db.prepare("UPDATE reports SET client_id = ? WHERE client_id = ?").run(primaryId, cl.id);
          db.prepare("UPDATE client_machines SET client_id = ? WHERE client_id = ?").run(primaryId, cl.id);
          db.prepare("DELETE FROM clients WHERE id = ?").run(cl.id);
        } else {
          if (cl.uuid) seenClientUuids.set(cl.uuid, cl.id);
          if (normName) seenClientNames.set(normName, cl.id);
        }
      }

      // 6. Deduplicate technicians with same UUID, code, or name
      const allTechs = db.prepare("SELECT * FROM technicians ORDER BY id ASC").all() as any[];
      const seenTechNames = new Map<string, number>();
      const seenTechCodes = new Map<string, number>();
      const seenTechUuids = new Map<string, number>();
      for (const t of allTechs) {
        const normName = (t.name || '').trim().toLowerCase();
        const normCode = (t.code || '').trim().toLowerCase();
        const primaryId = (t.uuid && seenTechUuids.get(t.uuid)) || 
                          (normCode && seenTechCodes.get(normCode)) || 
                          (normName && seenTechNames.get(normName));
        if (primaryId && primaryId !== t.id) {
          db.prepare("UPDATE reports SET technician_id = ? WHERE technician_id = ?").run(primaryId, t.id);
          db.prepare("UPDATE report_technicians SET technician_id = ? WHERE technician_id = ?").run(primaryId, t.id);
          db.prepare("UPDATE technician_events SET technician_id = ? WHERE technician_id = ?").run(primaryId, t.id);
          db.prepare("DELETE FROM technicians WHERE id = ?").run(t.id);
        } else {
          if (t.uuid) seenTechUuids.set(t.uuid, t.id);
          if (normCode) seenTechCodes.set(normCode, t.id);
          if (normName) seenTechNames.set(normName, t.id);
        }
      }

      // 7. Deduplicate articles with same code or UUID
      const allArticles = db.prepare("SELECT * FROM articles ORDER BY id ASC").all() as any[];
      const seenArticleCodes = new Map<string, number>();
      const seenArticleUuids = new Map<string, number>();
      for (const a of allArticles) {
        const normCode = (a.code || '').trim().toUpperCase();
        const primaryId = (a.uuid && seenArticleUuids.get(a.uuid)) || (normCode && seenArticleCodes.get(normCode));
        if (primaryId && primaryId !== a.id) {
          db.prepare("UPDATE report_items SET article_id = ? WHERE article_id = ?").run(primaryId, a.id);
          db.prepare("DELETE FROM articles WHERE id = ?").run(a.id);
        } else {
          if (a.uuid) seenArticleUuids.set(a.uuid, a.id);
          if (normCode) seenArticleCodes.set(normCode, a.id);
        }
      }

      // 8. Deduplicate reports with same UUID or same (client_id, technician_id, description, date)
      const allReports = db.prepare(`
        SELECT r.*, (SELECT MIN(date) FROM report_days WHERE report_id = r.id) as min_date
        FROM reports r ORDER BY r.id ASC
      `).all() as any[];
      const seenReportUuids = new Map<string, number>();
      for (const rep of allReports) {
        // Deduplicate ONLY by UUID. Two distinct reports can legitimately
        // share client, technician, description and date (e.g. two
        // interventions the same day): deleting by content key at every
        // startup made real reports disappear.
        const primaryId = rep.uuid && seenReportUuids.get(rep.uuid);
        if (primaryId && primaryId !== rep.id) {
          db.prepare("DELETE FROM report_days WHERE report_id = ?").run(rep.id);
          db.prepare("DELETE FROM report_items WHERE report_id = ?").run(rep.id);
          db.prepare("DELETE FROM report_technicians WHERE report_id = ?").run(rep.id);
          db.prepare("DELETE FROM technician_events WHERE report_id = ?").run(rep.id);
          db.prepare("DELETE FROM reports WHERE id = ?").run(rep.id);
        } else {
          if (rep.uuid) seenReportUuids.set(rep.uuid, rep.id);
        }
      }
    })();
    console.log("[DB] Deduplication cleanup executed successfully.");
  } catch (err) {
    console.warn("[DB] Deduplication warning:", err);
  }

  // Reconcile local DB + persisted sync base with the cloud snapshot.
  // The DB file may already exist in the deployed image (restore above
  // skipped) while the cloud snapshot is newer, or the process may
  // have restarted losing the in-memory base: without this, the
  // anti-overwrite guard would refuse every upload forever.
  try {
    await reconcileCloudBase(dbPath);
  } catch (reconcileErr) {
    console.warn("[DB] Cloud reconciliation warning:", reconcileErr);
  }

  // Watch for database file changes and sync to Firestore
  fs.watch(dbPath, (eventType) => {
    if (eventType === 'change') {
      scheduleDbSync(dbPath);
    }
  });
}

async function startServer() {
  console.log("[SERVER] Starting server initialization...");
  await initDatabase();
  console.log("[SERVER] Database ready. Initializing cloud backup monitor...");
  // NOTE: no blind snapshot upload at startup. A freshly started (or
  // stale) instance must not overwrite the cloud snapshot before it has
  // served any write; uploads happen after writes and are guarded by
  // the version check in firestore-sync.ts.

  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  // CORS: the mobile app (Capacitor/WebView, different origin) may call
  // this server when its URL is configured in Settings.
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Technician-Id');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
  app.use(express.json({ limit: '50mb' }));

  app.get(["/api/ping", "/api/health"], (req, res) => {
    res.json({ 
      status: "ok", 
      timestamp: new Date().toISOString(),
      env: process.env.NODE_ENV,
      port: PORT
    });
  });

  app.get("/api/cloud-status", (req, res) => {
    res.json(getCloudSyncStatus());
  });

  app.get("/api/deleted-records", (req, res) => {
    try {
      const records = db.prepare("SELECT * FROM deleted_records ORDER BY id DESC LIMIT 5000").all();
      res.json(records);
    } catch (e: any) {
      res.json([]);
    }
  });

  // API Routes
  console.log("[SERVER] Registering API routes...");

  // Helper to validate IDs and prevent temp/invalid IDs from breaking foreign key constraints
  const safeId = (id: any, table: string, optional = false, fallbackName?: string): number | null => {
    if (!id && optional) return null;
    if (fallbackName && (table === 'clients' || table === 'technicians')) {
      try {
        const byName = db.prepare(`SELECT id FROM ${table} WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))`).get(fallbackName) as { id: number } | undefined;
        if (byName) return byName.id;
        // Name known but not in this DB: numeric ids are NOT stable
        // across restarts/restores, so trusting the id (or falling
        // back to the first row) attributes the report to the wrong
        // person. Create the record with the given name instead.
        const created = db.prepare(`INSERT INTO ${table} (name) VALUES (?)`).run(fallbackName);
        return created.lastInsertRowid as number;
      } catch (_) {}
    }
    const num = Number(id);
    if (isNaN(num) || num <= 0 || num >= 1000000000000) {
      if (optional) return null;
      try {
        const fallback = db.prepare(`SELECT id FROM ${table} ORDER BY id ASC LIMIT 1`).get() as { id: number } | undefined;
        if (fallback) {
          return fallback.id;
        }
      } catch (_) {}
      if (table === 'clients' || table === 'technicians') {
        try {
          const newRec = db.prepare(`INSERT INTO ${table} (name) VALUES (?)`).run(fallbackName || (table === 'clients' ? 'Cliente' : 'Tecnico'));
          return newRec.lastInsertRowid as number;
        } catch (_) {}
      }
      return 1;
    }
    try {
      const exists = db.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(num);
      if (!exists) {
        if (optional) return null;
        const fallback = db.prepare(`SELECT id FROM ${table} ORDER BY id ASC LIMIT 1`).get() as { id: number } | undefined;
        if (fallback) {
          return fallback.id;
        }
        if (table === 'clients' || table === 'technicians') {
          const newRec = db.prepare(`INSERT INTO ${table} (name) VALUES (?)`).run(fallbackName || (table === 'clients' ? 'Cliente' : 'Tecnico'));
          return newRec.lastInsertRowid as number;
        }
        return num;
      }
      return num;
    } catch (_) {
      if (optional) return null;
      try {
        const fallback = db.prepare(`SELECT id FROM ${table} ORDER BY id ASC LIMIT 1`).get() as { id: number } | undefined;
        if (fallback) return fallback.id;
        const newRec = db.prepare(`INSERT INTO ${table} (name) VALUES (?)`).run(fallbackName || (table === 'clients' ? 'Cliente' : 'Tecnico'));
        return newRec.lastInsertRowid as number;
      } catch (__) {
        return 1;
      }
    }
  };


  // Helper to fetch complete single report object
  const getSingleReport = (reportId: number | string) => {
    const report = db.prepare(`
      SELECT r.*, c.name as client_name, c.address as client_address, c.email as client_email, t.name as technician_name,
             m.brand as machine_brand, m.type as machine_type, m.serial_number as machine_serial, m.year as machine_year,
             (SELECT MIN(date) FROM report_days WHERE report_id = r.id) as date,
             co.name as company_name, co.address as company_address, co.phone as company_phone, co.vat as company_vat, co.email as company_email, co.logo as company_logo
      FROM reports r
      LEFT JOIN clients c ON r.client_id = c.id
      LEFT JOIN technicians t ON r.technician_id = t.id
      LEFT JOIN client_machines m ON r.machine_id = m.id
      LEFT JOIN companies co ON r.company_id = co.id
      WHERE r.id = ?
    `).get(reportId) as any;
    
    if (report) {
      report.days = db.prepare("SELECT * FROM report_days WHERE report_id = ? ORDER BY date ASC").all(reportId);
      report.technicians = db.prepare(`
        SELECT t.* 
        FROM technicians t
        JOIN report_technicians rt ON t.id = rt.technician_id
        WHERE rt.report_id = ?
      `).all(reportId);
      report.technician_ids = report.technicians.map((t: any) => t.id);
      report.items = db.prepare(`
        SELECT ri.*, a.code, a.description
        FROM report_items ri
        JOIN articles a ON ri.article_id = a.id
        WHERE ri.report_id = ?
      `).all(reportId);
    }
    return report;
  };

  // Synchronize server database with Firestore (cloud backup)
  app.post("/api/sync", async (req, res) => {
    try {
      console.log("[API] /api/sync triggered");
      checkpointDatabase();
      const cloudOk = await forceSyncDbToFirestore(dbPath, checkpointDatabase);
      const cloud = getCloudSyncStatus();

      const counts = {
        reports: (db.prepare("SELECT COUNT(*) as c FROM reports").get() as any)?.c || 0,
        clients: (db.prepare("SELECT COUNT(*) as c FROM clients").get() as any)?.c || 0,
        technicians: (db.prepare("SELECT COUNT(*) as c FROM technicians").get() as any)?.c || 0,
        articles: (db.prepare("SELECT COUNT(*) as c FROM articles").get() as any)?.c || 0,
        companies: (db.prepare("SELECT COUNT(*) as c FROM companies").get() as any)?.c || 0,
      };

      console.log("[API] /api/sync completed. Current counts:", counts);
      res.json({ success: true, cloudOk, cloud, counts,
        message: cloudOk
          ? "Dati sincronizzati con successo con il server e il cloud."
          : `Dati salvati sul server, ma backup cloud NON riuscito: ${cloud.lastError || 'errore sconosciuto'}. Non spegnere/riavviare il server finche il backup cloud non torna OK.` });
    } catch (err: any) {
      console.error("[API] Error in /api/sync:", err);
      res.status(500).json({ error: err.message || "Errore durante la sincronizzazione" });
    }
  });

  // Bulk sync deletions from client (offline deletions)
  app.post("/api/sync-deletions", async (req, res) => {
    try {
      const {
        reports,
        clients,
        technicians,
        articles,
        companies,
        deleteAllReports,
        deleteAllClients,
        deleteAllTechnicians,
        deleteAllArticles
      } = req.body || {};

      console.log("[API] /api/sync-deletions called with:", {
        reportsCount: reports?.length || 0,
        clientsCount: clients?.length || 0,
        techniciansCount: technicians?.length || 0,
        articlesCount: articles?.length || 0,
        companiesCount: companies?.length || 0,
        deleteAllReports: !!deleteAllReports,
        deleteAllClients: !!deleteAllClients,
        deleteAllTechnicians: !!deleteAllTechnicians,
        deleteAllArticles: !!deleteAllArticles
      });

      const deletionsTx = db.transaction(() => {
        // 1. Reports
        if (deleteAllReports) {
          recordDeletion('reports', -1, 'ALL');
          db.prepare("DELETE FROM report_items").run();
          db.prepare("DELETE FROM report_days").run();
          db.prepare("DELETE FROM technician_events WHERE report_id IS NOT NULL").run();
          db.prepare("DELETE FROM reports").run();
        } else if (Array.isArray(reports) && reports.length > 0) {
          const delReportItems = db.prepare("DELETE FROM report_items WHERE report_id = ?");
          const delReportDays = db.prepare("DELETE FROM report_days WHERE report_id = ?");
          const delTechEvents = db.prepare("DELETE FROM technician_events WHERE report_id = ?");
          const delReport = db.prepare("DELETE FROM reports WHERE id = ?");
          for (const rawId of reports) {
            const id = Number(rawId);
            if (!isNaN(id) && id > 0) {
              const repRow = db.prepare("SELECT uuid FROM reports WHERE id = ?").get(id) as any;
              recordDeletion('reports', id, repRow?.uuid);
              delReportItems.run(id);
              delReportDays.run(id);
              delTechEvents.run(id);
              delReport.run(id);
            }
          }
        }

        // 2. Clients
        if (deleteAllClients) {
          recordDeletion('clients', -1, 'ALL');
          db.prepare("DELETE FROM report_items WHERE report_id IN (SELECT id FROM reports WHERE client_id IS NOT NULL)").run();
          db.prepare("DELETE FROM report_days WHERE report_id IN (SELECT id FROM reports WHERE client_id IS NOT NULL)").run();
          db.prepare("DELETE FROM technician_events WHERE report_id IN (SELECT id FROM reports WHERE client_id IS NOT NULL)").run();
          db.prepare("DELETE FROM reports WHERE client_id IS NOT NULL").run();
          db.prepare("DELETE FROM client_machines").run();
          db.prepare("DELETE FROM clients").run();
        } else if (Array.isArray(clients) && clients.length > 0) {
          const delClientMachines = db.prepare("DELETE FROM client_machines WHERE client_id = ?");
          const delClient = db.prepare("DELETE FROM clients WHERE id = ?");
          for (const rawId of clients) {
            const id = Number(rawId);
            if (!isNaN(id) && id > 0) {
              const clRow = db.prepare("SELECT uuid FROM clients WHERE id = ?").get(id) as any;
              recordDeletion('clients', id, clRow?.uuid);
              const linkedReports = db.prepare("SELECT id FROM reports WHERE client_id = ?").all(id) as { id: number }[];
              for (const lr of linkedReports) {
                db.prepare("DELETE FROM report_items WHERE report_id = ?").run(lr.id);
                db.prepare("DELETE FROM report_days WHERE report_id = ?").run(lr.id);
                db.prepare("DELETE FROM technician_events WHERE report_id = ?").run(lr.id);
                db.prepare("DELETE FROM reports WHERE id = ?").run(lr.id);
              }
              delClientMachines.run(id);
              delClient.run(id);
            }
          }
        }

        // 3. Technicians
        if (deleteAllTechnicians) {
          recordDeletion('technicians', -1, 'ALL');
          db.prepare("DELETE FROM report_items").run();
          db.prepare("DELETE FROM report_days").run();
          db.prepare("DELETE FROM reports").run();
          db.prepare("DELETE FROM technician_events").run();
          db.prepare("DELETE FROM technicians").run();
        } else if (Array.isArray(technicians) && technicians.length > 0) {
          const delTechEvents = db.prepare("DELETE FROM technician_events WHERE technician_id = ?");
          const delTech = db.prepare("DELETE FROM technicians WHERE id = ?");
          for (const rawId of technicians) {
            const id = Number(rawId);
            if (!isNaN(id) && id > 0) {
              const tRow = db.prepare("SELECT uuid FROM technicians WHERE id = ?").get(id) as any;
              recordDeletion('technicians', id, tRow?.uuid);
              const linkedReports = db.prepare("SELECT id FROM reports WHERE technician_id = ?").all(id) as { id: number }[];
              for (const lr of linkedReports) {
                db.prepare("DELETE FROM report_items WHERE report_id = ?").run(lr.id);
                db.prepare("DELETE FROM report_days WHERE report_id = ?").run(lr.id);
                db.prepare("DELETE FROM technician_events WHERE report_id = ?").run(lr.id);
                db.prepare("DELETE FROM reports WHERE id = ?").run(lr.id);
              }
              delTechEvents.run(id);
              delTech.run(id);
            }
          }
        }

        // 4. Articles
        if (deleteAllArticles) {
          recordDeletion('articles', -1, 'ALL');
          db.prepare("DELETE FROM report_items").run();
          db.prepare("DELETE FROM articles").run();
        } else if (Array.isArray(articles) && articles.length > 0) {
          const delReportItems = db.prepare("DELETE FROM report_items WHERE article_id = ?");
          const delArticle = db.prepare("DELETE FROM articles WHERE id = ?");
          for (const rawId of articles) {
            const id = Number(rawId);
            if (!isNaN(id) && id > 0) {
              const artRow = db.prepare("SELECT uuid FROM articles WHERE id = ?").get(id) as any;
              recordDeletion('articles', id, artRow?.uuid);
              delReportItems.run(id);
              delArticle.run(id);
            }
          }
        }

        // 5. Companies
        if (Array.isArray(companies) && companies.length > 0) {
          const delComp = db.prepare("DELETE FROM companies WHERE id = ?");
          for (const rawId of companies) {
            const id = Number(rawId);
            if (!isNaN(id) && id > 0) {
              const compRow = db.prepare("SELECT uuid FROM companies WHERE id = ?").get(id) as any;
              recordDeletion('companies', id, compRow?.uuid);
              db.prepare("UPDATE reports SET company_id = NULL WHERE company_id = ?").run(id);
              delComp.run(id);
            }
          }
        }
      });

      deletionsTx();
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after deletions:", e));
      res.json({ success: true, message: "Deletions synchronized successfully" });
    } catch (err: any) {
      console.error("[API] Error in /api/sync-deletions:", err);
      res.status(500).json({ error: err.message || "Failed to sync deletions" });
    }
  });

  // Bulk restore and sync client data into SQLite database
  app.post("/api/sync-from-client", async (req, res) => {
    try {
      const { clients, technicians, articles, companies, reports, settings, technician_events } = req.body || {};
      console.log(`[API] /api/sync-from-client called with: ${reports?.length || 0} reports, ${clients?.length || 0} clients, ${technicians?.length || 0} technicians, ${articles?.length || 0} articles`);

      const companyIdMap = new Map<any, number>();
      const techIdMap = new Map<any, number>();
      const techNameMap = new Map<string, number>();
      const articleIdMap = new Map<any, number>();
      const articleCodeMap = new Map<string, number>();
      const clientIdMap = new Map<any, number>();
      const clientNameMap = new Map<string, number>();
      const machineIdMap = new Map<any, number>();
      const syncedReportsList: Array<{ tempId: any; id: number; uuid: string }> = [];
      const syncedClientsList: Array<{ tempId: any; id: number; uuid: string }> = [];
      const syncedTechsList: Array<{ tempId: any; id: number; uuid: string }> = [];
      const syncedArticlesList: Array<{ tempId: any; id: number; uuid: string }> = [];
      const syncedCompaniesList: Array<{ tempId: any; id: number; uuid: string }> = [];

      const syncTransaction = db.transaction(() => {
        // 1. Settings
        if (settings && typeof settings === 'object') {
          const stmt = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
          for (const [k, v] of Object.entries(settings)) {
            if (v !== undefined && v !== null) {
              stmt.run(k, String(v));
            }
          }
        }

        // 2. Companies (deduplicate by UUID, ID, or name)
        if (Array.isArray(companies)) {
          const updateStmt = db.prepare(`
            UPDATE companies 
            SET name = ?, address = ?, phone = ?, vat = ?, email = ?, logo = COALESCE(NULLIF(?, ''), logo), uuid = COALESCE(?, uuid)
            WHERE id = ?
          `);
          const insertStmt = db.prepare(`
            INSERT INTO companies (name, address, phone, vat, email, logo, uuid)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `);
          const findByUuid = db.prepare("SELECT id FROM companies WHERE uuid = ? AND uuid IS NOT NULL");
          const findById = db.prepare("SELECT id FROM companies WHERE id = ?");
          const findByName = db.prepare("SELECT id FROM companies WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))");

          for (const c of companies) {
            if (!c || !c.name) continue;
            if (isRecordDeleted('companies', c.uuid ? null : c.id, c.uuid)) continue;
            let existingId: number | null = null;
            if (c.uuid) {
              const row = findByUuid.get(c.uuid) as any;
              if (row) existingId = row.id;
            }
            if (!existingId && !c.uuid && c.id && Number(c.id) < 1000000000000) {
              const row = findById.get(Number(c.id)) as any;
              if (row) existingId = row.id;
            }
            if (!existingId) {
              const row = findByName.get(c.name) as any;
              if (row) existingId = row.id;
            }

            if (existingId) {
              updateStmt.run(c.name, c.address || '', c.phone || '', c.vat || '', c.email || '', c.logo || '', c.uuid || null, existingId);
            } else {
              const info = insertStmt.run(c.name, c.address || '', c.phone || '', c.vat || '', c.email || '', c.logo || '', c.uuid || null);
              existingId = info.lastInsertRowid as number;
            }
            if (existingId) {
              if (c.id) companyIdMap.set(c.id, existingId);
              if (c.uuid) companyIdMap.set(c.uuid, existingId);
              syncedCompaniesList.push({ tempId: c.id, id: existingId, uuid: c.uuid || '' });
            }
          }
        }

        // 3. Technicians (deduplicate by UUID, ID, code, or name)
        if (Array.isArray(technicians)) {
          const updateStmt = db.prepare(`
            UPDATE technicians
            SET name = ?, specialization = ?, phone = ?, email = ?, notes = ?, code = ?, uuid = COALESCE(?, uuid)
            WHERE id = ?
          `);
          const insertStmt = db.prepare(`
            INSERT INTO technicians (name, specialization, phone, email, notes, code, uuid)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `);
          const findByUuid = db.prepare("SELECT id FROM technicians WHERE uuid = ? AND uuid IS NOT NULL");
          const findById = db.prepare("SELECT id FROM technicians WHERE id = ?");
          const findByCode = db.prepare("SELECT id FROM technicians WHERE LOWER(TRIM(code)) = LOWER(TRIM(?)) AND code IS NOT NULL AND code != ''");
          const findByName = db.prepare("SELECT id FROM technicians WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))");

          for (const t of technicians) {
            if (!t || !t.name) continue;
            if (isRecordDeleted('technicians', t.uuid ? null : t.id, t.uuid)) continue;
            let existingId: number | null = null;
            if (t.uuid) {
              const row = findByUuid.get(t.uuid) as any;
              if (row) existingId = row.id;
            }
            if (!existingId && !t.uuid && t.id && Number(t.id) < 1000000000000) {
              const row = findById.get(Number(t.id)) as any;
              if (row) existingId = row.id;
            }
            if (!existingId && t.code) {
              const row = findByCode.get(t.code) as any;
              if (row) existingId = row.id;
            }
            if (!existingId) {
              const row = findByName.get(t.name) as any;
              if (row) existingId = row.id;
            }

            if (existingId) {
              updateStmt.run(t.name, t.specialization || '', t.phone || '', t.email || '', t.notes || '', t.code || null, t.uuid || null, existingId);
            } else {
              const info = insertStmt.run(t.name, t.specialization || '', t.phone || '', t.email || '', t.notes || '', t.code || null, t.uuid || null);
              existingId = info.lastInsertRowid as number;
            }
            if (existingId) {
              if (t.id) techIdMap.set(t.id, existingId);
              if (t.uuid) techIdMap.set(t.uuid, existingId);
              if (t.name) techNameMap.set(t.name.trim().toLowerCase(), existingId);
              syncedTechsList.push({ tempId: t.id, id: existingId, uuid: t.uuid || '' });
            }
          }
        }

        // 4. Articles (deduplicate by UUID, ID, or code)
        if (Array.isArray(articles)) {
          const updateStmt = db.prepare(`
            UPDATE articles
            SET code = ?, description = ?, price = ?, stock = ?, uuid = COALESCE(?, uuid)
            WHERE id = ?
          `);
          const insertStmt = db.prepare(`
            INSERT INTO articles (code, description, price, stock, uuid)
            VALUES (?, ?, ?, ?, ?)
          `);
          const findByUuid = db.prepare("SELECT id FROM articles WHERE uuid = ? AND uuid IS NOT NULL");
          const findById = db.prepare("SELECT id FROM articles WHERE id = ?");
          const findByCode = db.prepare("SELECT id FROM articles WHERE UPPER(TRIM(code)) = UPPER(TRIM(?))");

          for (const a of articles) {
            if (!a || !a.code) continue;
            if (isRecordDeleted('articles', a.uuid ? null : a.id, a.uuid)) continue;
            let existingId: number | null = null;
            if (a.uuid) {
              const row = findByUuid.get(a.uuid) as any;
              if (row) existingId = row.id;
            }
            if (!existingId && !a.uuid && a.id && Number(a.id) < 1000000000000) {
              const row = findById.get(Number(a.id)) as any;
              if (row) existingId = row.id;
            }
            if (!existingId) {
              const row = findByCode.get(a.code) as any;
              if (row) existingId = row.id;
            }

            if (existingId) {
              updateStmt.run(a.code, a.description || '', a.price || 0, a.stock || 0, a.uuid || null, existingId);
            } else {
              const info = insertStmt.run(a.code, a.description || '', a.price || 0, a.stock || 0, a.uuid || null);
              existingId = info.lastInsertRowid as number;
            }
            if (existingId) {
              if (a.id) articleIdMap.set(a.id, existingId);
              if (a.uuid) articleIdMap.set(a.uuid, existingId);
              if (a.code) articleCodeMap.set(a.code.trim().toUpperCase(), existingId);
              syncedArticlesList.push({ tempId: a.id, id: existingId, uuid: a.uuid || '' });
            }
          }
        }

        // 5. Clients & Machines (deduplicate clients and prevent duplicate machines)
        if (Array.isArray(clients)) {
          const updateClientStmt = db.prepare(`
            UPDATE clients 
            SET name = ?, address = ?, phone = ?, email = ?, km = ?, uuid = COALESCE(?, uuid)
            WHERE id = ?
          `);
          const insertClientStmt = db.prepare(`
            INSERT INTO clients (name, address, phone, email, km, uuid)
            VALUES (?, ?, ?, ?, ?, ?)
          `);
          const findClientByUuid = db.prepare("SELECT id FROM clients WHERE uuid = ? AND uuid IS NOT NULL");
          const findClientById = db.prepare("SELECT id FROM clients WHERE id = ?");
          const findClientByName = db.prepare("SELECT id FROM clients WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))");
          
          const insertMachine = db.prepare(`
            INSERT INTO client_machines (client_id, brand, type, serial_number, year)
            VALUES (?, ?, ?, ?, ?)
          `);

          for (const cl of clients) {
            if (!cl || !cl.name) continue;
            if (isRecordDeleted('clients', cl.uuid ? null : cl.id, cl.uuid)) continue;
            let clientId: number | null = null;
            if (cl.uuid) {
              const row = findClientByUuid.get(cl.uuid) as any;
              if (row) clientId = row.id;
            }
            if (!clientId && !cl.uuid && cl.id && Number(cl.id) < 1000000000000) {
              const row = findClientById.get(Number(cl.id)) as any;
              if (row) clientId = row.id;
            }
            if (!clientId) {
              const row = findClientByName.get(cl.name) as any;
              if (row) clientId = row.id;
            }

            if (clientId) {
              updateClientStmt.run(cl.name, cl.address || '', cl.phone || '', cl.email || '', cl.km || 0, cl.uuid || null, clientId);
            } else {
              const info = insertClientStmt.run(cl.name, cl.address || '', cl.phone || '', cl.email || '', cl.km || 0, cl.uuid || null);
              clientId = info.lastInsertRowid as number;
            }

            if (clientId) {
              if (cl.id) clientIdMap.set(cl.id, clientId);
              if (cl.uuid) clientIdMap.set(cl.uuid, clientId);
              if (cl.name) clientNameMap.set(cl.name.trim().toLowerCase(), clientId);
              syncedClientsList.push({ tempId: cl.id, id: clientId, uuid: cl.uuid || '' });
            }

            // Replace machines cleanly without duplicating
            db.prepare("DELETE FROM client_machines WHERE client_id = ?").run(clientId);
            if (Array.isArray(cl.machines)) {
              const seenMachines = new Set<string>();
              for (const m of cl.machines) {
                if (m && (m.brand || m.type || m.serial_number)) {
                  const mKey = `${(m.brand || '').trim().toLowerCase()}|${(m.type || '').trim().toLowerCase()}|${(m.serial_number || '').trim().toLowerCase()}`;
                  if (!seenMachines.has(mKey)) {
                    seenMachines.add(mKey);
                    const mInfo = insertMachine.run(clientId, m.brand || '', m.type || '', m.serial_number || '', m.year || '');
                    const newMachineId = mInfo.lastInsertRowid as number;
                    if (m.id) machineIdMap.set(m.id, newMachineId);
                    if (m.uuid) machineIdMap.set(m.uuid, newMachineId);
                  }
                }
              }
            }
          }
        }

        // 6. Reports & Days & Items & Technicians (deduplicate reports, replace children cleanly)
        if (Array.isArray(reports)) {
          const updateReportStmt = db.prepare(`
            UPDATE reports
            SET client_id = ?, technician_id = ?, machine_id = ?, company_id = ?, description = ?,
                description_en = COALESCE(?, description_en), description_es = COALESCE(?, description_es),
                signature_client = COALESCE(NULLIF(?, ''), signature_client),
                signature_tech = COALESCE(NULLIF(?, ''), signature_tech),
                client_km = ?, extra_km = ?, uuid = COALESCE(?, uuid)
            WHERE id = ?
          `);
          const insertReportStmt = db.prepare(`
            INSERT INTO reports (client_id, technician_id, machine_id, company_id, description, description_en, description_es, signature_client, signature_tech, client_km, extra_km, uuid)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          const findReportByUuid = db.prepare("SELECT id FROM reports WHERE uuid = ? AND uuid IS NOT NULL");
          const findReportById = db.prepare("SELECT id FROM reports WHERE id = ?");

          const stmtDay = db.prepare(`
            INSERT INTO report_days (report_id, date, travel_hours, work_hours, meals, overnight)
            VALUES (?, ?, ?, ?, ?, ?)
          `);
          const stmtItem = db.prepare(`
            INSERT INTO report_items (report_id, article_id, quantity)
            VALUES (?, ?, ?)
          `);
          const stmtTech = db.prepare(`
            INSERT OR IGNORE INTO report_technicians (report_id, technician_id) VALUES (?, ?)
          `);
          const stmtEvent = db.prepare(`
            INSERT INTO technician_events (technician_id, report_id, date, type, description)
            VALUES (?, ?, ?, ?, ?)
          `);

          for (const rep of reports) {
            if (!rep || (!rep.id && !rep.client_id && !rep.description)) continue;
            // Never resurrect a deleted report from a stale client cache.
            if (isRecordDeleted('reports', rep.uuid ? null : rep.id, rep.uuid)) continue;

            let reportId: number | null = null;
            if (rep.uuid) {
              const row = findReportByUuid.get(rep.uuid) as any;
              if (row) reportId = row.id;
            }
            // NEVER match by numeric id when the incoming report has
            // a UUID unknown to this DB: numeric ids are reassigned
            // after restarts/restores, so the id may now belong to a
            // different report (e.g. a colleague's new report
            // overwriting Luca's, name included). Unknown UUID = new
            // report, insert it.
            if (!reportId && !rep.uuid && rep.id && Number(rep.id) > 0 && Number(rep.id) < 1000000000000) {
              const row = findReportById.get(Number(rep.id)) as any;
              if (row) reportId = row.id;
            }

            // Resolve client_id safely
            let finalClientId: number | null = null;
            if (rep.client_id) {
              finalClientId = clientIdMap.get(rep.client_id) || clientIdMap.get(Number(rep.client_id)) || null;
            }
            if (!finalClientId && rep.client_name) {
              finalClientId = clientNameMap.get(rep.client_name.trim().toLowerCase()) || null;
              if (!finalClientId) {
                const clRow = db.prepare("SELECT id FROM clients WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))").get(rep.client_name) as any;
                if (clRow) finalClientId = clRow.id;
              }
            }
            if (!finalClientId && rep.client_id) {
              finalClientId = safeId(rep.client_id, 'clients', true, rep.client_name);
            }
            if (!finalClientId) {
              const fallback = db.prepare("SELECT id FROM clients ORDER BY id ASC LIMIT 1").get() as any;
              if (fallback) {
                finalClientId = fallback.id;
              } else {
                const newCl = db.prepare("INSERT INTO clients (name) VALUES (?)").run(rep.client_name || 'Cliente');
                finalClientId = newCl.lastInsertRowid as number;
              }
            }

            // Resolve technician_id safely
            let finalTechId: number | null = null;
            if (rep.technician_id) {
              finalTechId = techIdMap.get(rep.technician_id) || techIdMap.get(Number(rep.technician_id)) || null;
            }
            if (!finalTechId && rep.technician_name) {
              finalTechId = techNameMap.get(rep.technician_name.trim().toLowerCase()) || null;
              if (!finalTechId) {
                const tRow = db.prepare("SELECT id FROM technicians WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))").get(rep.technician_name) as any;
                if (tRow) finalTechId = tRow.id;
              }
            }
            if (!finalTechId && rep.technician_id) {
              finalTechId = safeId(rep.technician_id, 'technicians', true, rep.technician_name);
            }
            if (!finalTechId) {
              const fallback = db.prepare("SELECT id FROM technicians ORDER BY id ASC LIMIT 1").get() as any;
              if (fallback) {
                finalTechId = fallback.id;
              } else {
                const newTech = db.prepare("INSERT INTO technicians (name) VALUES (?)").run(rep.technician_name || 'Tecnico');
                finalTechId = newTech.lastInsertRowid as number;
              }
            }

            // Resolve machine_id safely
            let finalMachineId: number | null = null;
            if (rep.machine_id) {
              finalMachineId = machineIdMap.get(rep.machine_id) || machineIdMap.get(Number(rep.machine_id)) || null;
              if (!finalMachineId) {
                finalMachineId = safeId(rep.machine_id, 'client_machines', true);
              }
            }

            // Resolve company_id safely
            let finalCompanyId: number | null = null;
            if (rep.company_id) {
              finalCompanyId = companyIdMap.get(rep.company_id) || companyIdMap.get(Number(rep.company_id)) || null;
              if (!finalCompanyId) {
                finalCompanyId = safeId(rep.company_id, 'companies', true);
              }
            }

            const finalUuid = rep.uuid || (crypto.randomUUID ? crypto.randomUUID() : `rep_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`);

            if (reportId) {
              updateReportStmt.run(
                finalClientId, finalTechId, finalMachineId, finalCompanyId,
                rep.description || '', rep.description_en || null, rep.description_es || null,
                rep.signature_client || '', rep.signature_tech || '',
                rep.client_km || 0, rep.extra_km || 0, finalUuid,
                reportId
              );
            } else {
              const info = insertReportStmt.run(
                finalClientId, finalTechId, finalMachineId, finalCompanyId,
                rep.description || '', rep.description_en || null, rep.description_es || null,
                rep.signature_client || '', rep.signature_tech || '',
                rep.client_km || 0, rep.extra_km || 0, finalUuid
              );
              reportId = info.lastInsertRowid as number;
            }

            syncedReportsList.push({ tempId: rep.id, id: reportId, uuid: finalUuid });

            // CRITICAL: Delete child records before re-inserting to prevent multiplication on each sync!
            db.prepare("DELETE FROM report_days WHERE report_id = ?").run(reportId);
            db.prepare("DELETE FROM report_items WHERE report_id = ?").run(reportId);
            db.prepare("DELETE FROM report_technicians WHERE report_id = ?").run(reportId);
            db.prepare("DELETE FROM technician_events WHERE report_id = ?").run(reportId);

            // Re-insert deduplicated days
            if (Array.isArray(rep.days)) {
              const seenDays = new Set<string>();
              for (const d of rep.days) {
                if (!d) continue;
                const dDate = d.date || '';
                const dKey = `${dDate}_${d.travel_hours || 0}_${d.work_hours || 0}_${d.meals || 0}_${d.overnight ? 1 : 0}`;
                if (!seenDays.has(dKey)) {
                  seenDays.add(dKey);
                  stmtDay.run(reportId, dDate, Number(d.travel_hours) || 0, Number(d.work_hours) || 0, Number(d.meals) || 0, d.overnight ? 1 : 0);
                }
              }
            }

            // Re-insert deduplicated items (summing quantities by article_id)
            if (Array.isArray(rep.items)) {
              const itemQtyMap = new Map<number, number>();
              for (const it of rep.items) {
                if (!it) continue;
                let artId = it.article_id ? (articleIdMap.get(it.article_id) || articleIdMap.get(Number(it.article_id)) || null) : null;
                if (!artId && it.article_id) {
                  artId = safeId(it.article_id, 'articles', true);
                }
                if (!artId && (it.code || it.description)) {
                  const artRow = db.prepare("SELECT id FROM articles WHERE (code = ? AND code IS NOT NULL AND code != '') OR description = ?").get(it.code || '', it.description || '') as any;
                  if (artRow) artId = artRow.id;
                }
                if (artId) {
                  itemQtyMap.set(artId, (itemQtyMap.get(artId) || 0) + (Number(it.quantity) || 1));
                }
              }
              for (const [artId, qty] of itemQtyMap.entries()) {
                stmtItem.run(reportId, artId, qty);
              }
            }

            // Re-insert technician junctions
            const rawTechIds = [finalTechId, ...(Array.isArray(rep.technician_ids) ? rep.technician_ids : [])].filter(Boolean);
            const allTechIds = Array.from(new Set(
              rawTechIds
                .map(tid => techIdMap.get(tid) || techIdMap.get(Number(tid)) || safeId(tid, 'technicians', true))
                .filter(Boolean) as number[]
            ));
            for (const tid of allTechIds) {
              stmtTech.run(reportId, tid);
            }

            // Re-insert events for the report
            let clientName = rep.client_name || 'Cliente';
            if (finalClientId) {
              const clRow = db.prepare("SELECT name FROM clients WHERE id = ?").get(finalClientId) as any;
              if (clRow?.name) clientName = clRow.name;
            }
            if (Array.isArray(rep.days)) {
              for (const d of rep.days) {
                if (!d || !d.date) continue;
                for (const tid of allTechIds) {
                  stmtEvent.run(tid, reportId, d.date, 'trasferta', `Rapportino: ${clientName}`);
                }
              }
            }
          }
        }

        // 7. Standalone technician_events (deduplicate)
        if (Array.isArray(technician_events)) {
          const stmtEvent = db.prepare(`
            INSERT INTO technician_events (id, technician_id, report_id, date, type, description)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              technician_id=excluded.technician_id, report_id=excluded.report_id,
              date=excluded.date, type=excluded.type, description=excluded.description
          `);
          for (const ev of technician_events) {
            if (ev && ev.technician_id) {
              const validTech = safeId(ev.technician_id, 'technicians', true);
              if (validTech) {
                stmtEvent.run(ev.id || null, validTech, ev.report_id || null, ev.date || '', ev.type || 'ferie', ev.description || '');
              }
            }
          }
        }
      });

      syncTransaction();
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error:", e));

      const counts = {
        reports: (db.prepare("SELECT COUNT(*) as c FROM reports").get() as any)?.c || 0,
        clients: (db.prepare("SELECT COUNT(*) as c FROM clients").get() as any)?.c || 0,
        technicians: (db.prepare("SELECT COUNT(*) as c FROM technicians").get() as any)?.c || 0,
        articles: (db.prepare("SELECT COUNT(*) as c FROM articles").get() as any)?.c || 0,
      };

      res.json({ 
        success: true, 
        counts, 
        syncedReports: syncedReportsList,
        syncedClients: syncedClientsList,
        syncedTechnicians: syncedTechsList,
        syncedArticles: syncedArticlesList,
        syncedCompanies: syncedCompaniesList,
        message: "Client data synced successfully to server database" 
      });
    } catch (err: any) {
      console.error("[API] Error in /api/sync-from-client:", err);
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/login", (req, res) => {
    try {
      const { code } = req.body;
      if (!code) return res.status(400).json({ error: "Code required" });
      
      const adminPwd = db.prepare("SELECT value FROM settings WHERE key = 'password'").get() as any;
      const currentAdminPwd = adminPwd?.value || 'pab2000srl';
      
      if (String(code).trim() === String(currentAdminPwd).trim()) {
        return res.json({ type: 'admin', name: 'Amministratore' });
      }

      const cleanCode = String(code).trim();
      const tech = db.prepare("SELECT * FROM technicians WHERE code = ? OR code = ? OR code LIKE ?").get(cleanCode, `${cleanCode}.0`, `${cleanCode}%`) as any;
      if (tech) {
        return res.json({ 
          type: 'technician', 
          id: tech.id, 
          name: tech.name,
          specialization: tech.specialization
        });
      }

      res.status(401).json({ error: "Invalid code" });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/dashboard", (req, res) => {
    const techIdParam = req.query.technicianId || req.headers['x-technician-id'];
    const techIdNum = techIdParam ? Number(techIdParam) : null;
    let reportsCount;
    if (techIdNum) {
      reportsCount = db.prepare("SELECT COUNT(*) as count FROM reports WHERE technician_id = ? OR id IN (SELECT report_id FROM report_technicians WHERE technician_id = ?) OR technician_id IS NULL").get(techIdNum, techIdNum).count;
    } else {
      reportsCount = db.prepare("SELECT COUNT(*) as count FROM reports").get().count;
    }
    const clientsCount = db.prepare("SELECT COUNT(*) as count FROM clients").get().count;
    const techniciansCount = db.prepare("SELECT COUNT(*) as count FROM technicians").get().count;
    const articlesCount = db.prepare("SELECT COUNT(*) as count FROM articles").get().count;
    res.json({ reportsCount, clientsCount, techniciansCount, articlesCount });
  });

  // Online Translation endpoint using Google Translate
  app.post("/api/translate", async (req, res) => {
    try {
      const { text, targetLanguage } = req.body;
      if (!text) {
        return res.json({ translation: "" });
      }

      const langMap: Record<string, string> = {
        'en': 'en',
        'es': 'es',
        'it': 'it',
        'English': 'en',
        'Spanish': 'es',
        'Italian': 'it'
      };
      
      const target = langMap[targetLanguage] || targetLanguage;
      if (target === 'it') return res.json({ translation: text });

      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=it&tl=${target}&dt=t&q=${encodeURIComponent(text)}`;
      
      const response = await fetch(url);
      if (!response.ok) throw new Error("Translation service returned error");
      
      const data = await response.json();
      let translation = "";
      if (data && data[0]) {
        translation = data[0].map((part: any) => part[0]).join("");
      }

      res.json({ translation: translation || text });
    } catch (error: any) {
      console.error("[API] Translation error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Clients
  app.get("/api/clients", (req, res) => {
    const clients = db.prepare("SELECT * FROM clients").all();
    for (const client of clients) {
      client.machines = db.prepare("SELECT * FROM client_machines WHERE client_id = ?").all(client.id);
    }
    res.json(clients);
  });

  app.get("/api/clients/:id", (req, res) => {
    try {
      const client = db.prepare("SELECT * FROM clients WHERE id = ?").get(req.params.id);
      if (client) {
        client.machines = db.prepare("SELECT * FROM client_machines WHERE client_id = ?").all(client.id);
        res.json(client);
      } else {
        res.status(404).json({ error: "Client not found" });
      }
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post("/api/clients", (req, res) => {
    try {
      const { uuid, name, address, phone, email, km, machines } = req.body;
      
      let existing = null;
      if (uuid) {
        existing = db.prepare("SELECT * FROM clients WHERE uuid = ? AND uuid IS NOT NULL").get(uuid) as any;
      }
      if (!existing && name) {
        existing = db.prepare("SELECT * FROM clients WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))").get(name) as any;
      }

      const saveClientTx = db.transaction((clientData, machineData) => {
        let clientId;
        if (existing) {
          clientId = existing.id;
          db.prepare("UPDATE clients SET name = ?, address = ?, phone = ?, email = ?, km = ?, uuid = COALESCE(?, uuid) WHERE id = ?")
            .run(name, address || '', phone || '', email || '', km || 0, clientData.uuid || null, clientId);
        } else {
          const info = db.prepare("INSERT INTO clients (uuid, name, address, phone, email, km) VALUES (?, ?, ?, ?, ?, ?)")
            .run(clientData.uuid || null, name, address || '', phone || '', email || '', km || 0);
          clientId = info.lastInsertRowid;
        }

        db.prepare("DELETE FROM client_machines WHERE client_id = ?").run(clientId);
        const machineStmt = db.prepare("INSERT INTO client_machines (client_id, brand, type, serial_number, year) VALUES (?, ?, ?, ?, ?)");
        for (const m of machineData || []) {
          machineStmt.run(clientId, m.brand || '', m.type || '', m.serial_number || '', m.year || '');
        }
        return clientId;
      });

      const id = saveClientTx({ uuid, name, address, phone, email, km }, machines);
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after saving client:", e));
      const savedClient = db.prepare("SELECT * FROM clients WHERE id = ?").get(id) as any;
      if (savedClient) {
        savedClient.machines = db.prepare("SELECT * FROM client_machines WHERE client_id = ?").all(id);
      }
      res.json(savedClient);
    } catch (err) {
      console.error("[API] Error creating/updating client:", err);
      res.status(500).json({ error: "Failed to create/update client: " + (err as Error).message });
    }
  });

  app.put("/api/clients/:id", (req, res) => {
    try {
      const { name, address, phone, email, km, machines } = req.body;
      let notFound = false;
      const updateClient = db.transaction((clientData, machineData) => {
        const clientId = parseInt(req.params.id, 10);
        const info = db.prepare("UPDATE clients SET name = ?, address = ?, phone = ?, email = ?, km = ? WHERE id = ?").run(name, address, phone, email, km || 0, clientId);
        if (info.changes === 0) {
          notFound = true;
          return;
        }
        const existingMachines = db.prepare("SELECT id FROM client_machines WHERE client_id = ?").all(clientId) as { id: number }[];
        const existingIds = new Set(existingMachines.map(m => m.id));
        
        const insertMachine = db.prepare("INSERT INTO client_machines (client_id, brand, type, serial_number, year) VALUES (?, ?, ?, ?, ?)");
        const updateMachine = db.prepare("UPDATE client_machines SET brand = ?, type = ?, serial_number = ?, year = ? WHERE id = ?");
        const deleteMachine = db.prepare("DELETE FROM client_machines WHERE id = ?");
        
        const incomingIds = new Set<number>();
        for (const m of machineData || []) {
          const mId = Number(m.id);
          if (mId && existingIds.has(mId)) {
            updateMachine.run(m.brand, m.type, m.serial_number, m.year, mId);
            incomingIds.add(mId);
          } else {
            insertMachine.run(clientId, m.brand, m.type, m.serial_number, m.year);
          }
        }
        
        for (const id of existingIds) {
          if (!incomingIds.has(id)) {
            db.prepare("UPDATE reports SET machine_id = NULL WHERE machine_id = ?").run(id);
            deleteMachine.run(id);
          }
        }
      });
      updateClient({ name, address, phone, email, km }, machines);
      
      if (notFound) {
        return res.status(404).json({ error: "Client not found" });
      }
      
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after updating client:", e));
      const updatedClient = db.prepare("SELECT * FROM clients WHERE id = ?").get(req.params.id) as any;
      if (updatedClient) {
        updatedClient.machines = db.prepare("SELECT * FROM client_machines WHERE client_id = ?").all(req.params.id);
      }
      res.json(updatedClient);
    } catch (err) {
      console.error("[API] Error updating client:", err);
      res.status(500).json({ error: "Failed to update client: " + (err as Error).message });
    }
  });

  app.delete("/api/clients", (req, res) => {
    try {
      console.log("[DELETE] Deleting ALL clients...");
      const deleteAllTx = db.transaction(() => {
        recordDeletion('clients', -1, 'ALL');
        // 1. Get all reports linked to clients
        const reports = db.prepare("SELECT id FROM reports WHERE client_id IS NOT NULL").all() as { id: number }[];
        console.log(`[DELETE] Found ${reports.length} reports linked to clients`);

        for (const report of reports) {
           db.prepare("DELETE FROM report_items WHERE report_id = ?").run(report.id);
           db.prepare("DELETE FROM report_days WHERE report_id = ?").run(report.id);
           db.prepare("DELETE FROM technician_events WHERE report_id = ?").run(report.id);
           db.prepare("DELETE FROM reports WHERE id = ?").run(report.id);
        }

        // 2. Delete machines
        db.prepare("DELETE FROM client_machines").run();

        // 3. Delete clients
        const result = db.prepare("DELETE FROM clients").run();
        console.log(`[DELETE] Deleted ${result.changes} clients`);
      });

      deleteAllTx();
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after deleting clients:", e));
      res.json({ success: true });
    } catch (err) {
      console.error("Delete all clients error:", err);
      res.status(500).json({ error: "Failed to delete clients" });
    }
  });

  app.delete("/api/clients/:id", (req, res) => {
    try {
      const id = Number(req.params.id);
      console.log(`[DELETE] Client request for ID: ${id}`);
      
      const cl = db.prepare("SELECT uuid FROM clients WHERE id = ?").get(id) as any;
      recordDeletion('clients', id, cl?.uuid);

      const deleteClientTx = db.transaction((clientId: number) => {
        const reports = db.prepare("SELECT id FROM reports WHERE client_id = ?").all(clientId) as { id: number }[];
        console.log(`Found ${reports.length} reports for client ${clientId}`);
        
        for (const report of reports) {
          db.prepare("DELETE FROM report_items WHERE report_id = ?").run(report.id);
          db.prepare("DELETE FROM report_days WHERE report_id = ?").run(report.id);
          db.prepare("DELETE FROM technician_events WHERE report_id = ?").run(report.id);
          db.prepare("DELETE FROM reports WHERE id = ?").run(report.id);
        }
        
        db.prepare("DELETE FROM client_machines WHERE client_id = ?").run(clientId);
        return db.prepare("DELETE FROM clients WHERE id = ?").run(clientId);
      });

      const result = deleteClientTx(id);
      console.log(`Client ${id} deleted. Changes: ${result.changes}`);
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after deleting client:", e));
      res.json({ success: true });
    } catch (err) {
      console.error("Delete client error:", err);
      res.status(500).json({ error: "Errore nell'eliminazione del cliente: " + (err as Error).message });
    }
  });

  // Companies API
  app.get("/api/companies", (req, res) => {
    try {
      const companies = db.prepare("SELECT * FROM companies ORDER BY name").all();
      res.json(companies);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get("/api/companies/:id", (req, res) => {
    try {
      const company = db.prepare("SELECT * FROM companies WHERE id = ?").get(req.params.id);
      if (company) {
        res.json(company);
      } else {
        res.status(404).json({ error: "Company not found" });
      }
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post("/api/companies", (req, res) => {
    try {
      const { name, address, phone, vat, email, logo, uuid } = req.body;
      
      // Check if UUID exists
      const existing = db.prepare("SELECT * FROM companies WHERE uuid = ? AND uuid IS NOT NULL").get(uuid || null) as any;
      if (existing) {
        console.log(`[API] Company with UUID ${uuid} already exists (ID: ${existing.id}). Returning existing ID.`);
        return res.json(existing);
      }

      const result = db.prepare(
        "INSERT INTO companies (name, address, phone, vat, email, logo, uuid) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).run(name, address, phone, vat, email, logo, uuid || null);
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after saving company:", e));
      res.json({ id: result.lastInsertRowid });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.put("/api/companies/:id", (req, res) => {
    try {
      const { name, address, phone, vat, email, logo, uuid } = req.body;
      const info = db.prepare(
        "UPDATE companies SET name = ?, address = ?, phone = ?, vat = ?, email = ?, logo = ?, uuid = COALESCE(?, uuid) WHERE id = ?"
      ).run(name, address, phone, vat, email, logo, uuid || null, req.params.id);
      
      if (info.changes === 0) {
        return res.status(404).json({ error: "Company not found" });
      }
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after updating company:", e));
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.delete("/api/companies/:id", (req, res) => {
    try {
      const comp = db.prepare("SELECT uuid FROM companies WHERE id = ?").get(req.params.id) as any;
      recordDeletion('companies', Number(req.params.id), comp?.uuid);
      db.transaction(() => {
        db.prepare("UPDATE reports SET company_id = NULL WHERE company_id = ?").run(req.params.id);
        db.prepare("DELETE FROM companies WHERE id = ?").run(req.params.id);
      })();
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after deleting company:", e));
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

const serverTranslations = {
  it: {
    company: 'Azienda',
    name: 'Nome / Ragione Sociale',
    address: 'Indirizzo',
    phone: 'Telefono',
    email: 'Email',
    vat: 'Partita IVA',
    logo: 'Logo',
    km: 'KM Sede',
    brand: 'Brand',
    type: 'Tipo',
    serial_number: 'Matricola',
    year: 'Anno',
    code: 'Codice',
    description: 'Descrizione',
    client: 'Cliente',
    technician: 'Tecnico',
    date: 'Data',
    work_hours: 'Ore Lavoro',
    travel_hours: 'Ore Viaggio',
    meals: 'Pasti',
    overnight: 'Pernottamenti',
    client_km: 'Km Cliente',
    extra_km: 'Km Extra',
    materials: 'Materiali'
  },
  en: {
    company: 'Company',
    name: 'Name / Company',
    address: 'Address',
    phone: 'Phone',
    email: 'Email',
    vat: 'VAT Number',
    logo: 'Logo',
    km: 'Base KM',
    brand: 'Brand',
    type: 'Type',
    serial_number: 'Serial Number',
    year: 'Year',
    code: 'Code',
    description: 'Description',
    client: 'Client',
    technician: 'Technician',
    date: 'Date',
    work_hours: 'Work Hours',
    travel_hours: 'Travel Hours',
    meals: 'Meals',
    overnight: 'Overnight',
    client_km: 'Client KM',
    extra_km: 'Extra KM',
    materials: 'Materials'
  },
  es: {
    company: 'Empresa',
    name: 'Nombre / Empresa',
    address: 'Dirección',
    phone: 'Teléfono',
    email: 'Email',
    vat: 'NIF/CIF',
    logo: 'Logo',
    km: 'KM Base',
    brand: 'Marca',
    type: 'Tipo',
    serial_number: 'Matrícula',
    year: 'Año',
    code: 'Código',
    description: 'Descripción',
    client: 'Cliente',
    technician: 'Técnico',
    date: 'Fecha',
    work_hours: 'Horas Trabajo',
    travel_hours: 'Horas Viaje',
    meals: 'Comidas',
    overnight: 'Pernoctación',
    client_km: 'KM Cliente',
    extra_km: 'KM Extra',
    materials: 'Materiales'
  }
};

// Helper to find value by multiple possible keys (case-insensitive)
const getValue = (row: any, keys: (string | undefined)[]) => {
  const rowKeys = Object.keys(row);
  for (const key of keys) {
    if (!key) continue;
    // Direct match
    if (row[key] !== undefined) return row[key];
    
    // Case-insensitive match
    const foundKey = rowKeys.find(k => k.toLowerCase().trim() === key.toLowerCase().trim());
    if (foundKey && row[foundKey] !== undefined) return row[foundKey];
  }
  return undefined;
};

// ... existing code ...

  app.get("/api/export/clients", (req, res) => {
    try {
      const lang = (req.query.lang as string) || 'it';
      const t = serverTranslations[lang as keyof typeof serverTranslations] || serverTranslations.it;

      const clients = db.prepare(`
        SELECT c.name, c.address, c.phone, c.email, c.km,
               m.brand, m.type, m.serial_number, m.year
        FROM clients c
        LEFT JOIN client_machines m ON c.id = m.client_id
      `).all();
      
      let data = clients.map((c: any) => ({
        [t.name]: c.name,
        [t.address]: c.address,
        [t.phone]: c.phone,
        [t.email]: c.email,
        [t.km]: c.km,
        [t.brand]: c.brand,
        [t.type]: c.type,
        [t.serial_number]: c.serial_number,
        [t.year]: c.year
      }));

      if (data.length === 0) {
        data = [{
          [t.name]: '',
          [t.address]: '',
          [t.phone]: '',
          [t.email]: '',
          [t.km]: '',
          [t.brand]: '',
          [t.type]: '',
          [t.serial_number]: '',
          [t.year]: ''
        }];
      }

      const ws = XLSX.utils.json_to_sheet(data);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Clienti");
      
      const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
      
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename=clients.xlsx');
      res.send(buffer);
    } catch (err) {
      console.error('Export clients error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post("/api/import/clients", (req, res) => {
    try {
      const { data } = req.body;
      const workbook = XLSX.read(data, { type: 'base64' });
      const sheetName = workbook.SheetNames[0];
      const sheet = workbook.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json(sheet);

      const insertClientStmt = db.prepare("INSERT INTO clients (name, address, phone, email, km) VALUES (?, ?, ?, ?, ?)");
      const updateClientStmt = db.prepare("UPDATE clients SET address = ?, phone = ?, email = ?, km = ? WHERE id = ?");
      const machineStmt = db.prepare("INSERT INTO client_machines (client_id, brand, type, serial_number, year) VALUES (?, ?, ?, ?, ?)");
      const checkMachineStmt = db.prepare("SELECT id FROM client_machines WHERE client_id = ? AND brand = ? AND type = ? AND serial_number = ?");
      const getClientStmt = db.prepare("SELECT id FROM clients WHERE name = ?");

      const transaction = db.transaction((rows: any[]) => {
        for (const row of rows) {
          // Map headers from any language
          const name = getValue(row, [serverTranslations.it.name, serverTranslations.en.name, serverTranslations.es.name, 'name', 'nome', 'ragione sociale', 'azienda', 'cliente', 'client']);
          const address = getValue(row, [serverTranslations.it.address, serverTranslations.en.address, serverTranslations.es.address, 'address', 'indirizzo', 'via', 'dirección']);
          const phone = getValue(row, [serverTranslations.it.phone, serverTranslations.en.phone, serverTranslations.es.phone, 'phone', 'telefono', 'tel', 'teléfono']);
          const email = getValue(row, [serverTranslations.it.email, serverTranslations.en.email, serverTranslations.es.email, 'email', 'e-mail', 'correo']);
          const km = getValue(row, [serverTranslations.it.km, serverTranslations.en.km, serverTranslations.es.km, 'km', 'chilometri', 'kilometers']);
          
          const brand = getValue(row, [serverTranslations.it.brand, serverTranslations.en.brand, serverTranslations.es.brand, 'brand', 'marca']);
          const type = getValue(row, [serverTranslations.it.type, serverTranslations.en.type, serverTranslations.es.type, 'type', 'tipo', 'modello', 'model']);
          const serial = getValue(row, [serverTranslations.it.serial_number, serverTranslations.en.serial_number, serverTranslations.es.serial_number, 'serial_number', 'matricola', 'serial', 'numero di serie']);
          const year = getValue(row, [serverTranslations.it.year, serverTranslations.en.year, serverTranslations.es.year, 'year', 'anno', 'año']);

          if (name) {
            let client = getClientStmt.get(name) as { id: number };
            if (client) {
              updateClientStmt.run(address || '', phone || '', email || '', Number(km || 0), client.id);
            } else {
              const info = insertClientStmt.run(name, address || '', phone || '', email || '', Number(km || 0));
              client = { id: info.lastInsertRowid as number };
            }
            
            if (client && brand) {
              const existingMachine = checkMachineStmt.get(client.id, brand, type || '', serial || '');
              if (!existingMachine) {
                machineStmt.run(client.id, brand, type || '', serial || '', year || '');
              }
            }
          }
        }
      });
      transaction(rows);
      res.json({ success: true });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'Import failed: ' + (e as Error).message });
    }
  });

  app.post("/api/clients/:id/machines", (req, res) => {
    try {
      const { brand, type, serial_number, year } = req.body;
      const clientId = parseInt(req.params.id, 10);
      const info = db.prepare("INSERT INTO client_machines (client_id, brand, type, serial_number, year) VALUES (?, ?, ?, ?, ?)").run(clientId, brand, type, serial_number, year);
      res.json({ id: info.lastInsertRowid });
    } catch (err) {
      console.error("[API] Error creating machine:", err);
      res.status(500).json({ error: "Failed to create machine: " + (err as Error).message });
    }
  });

  app.get("/api/export/reports", (req, res) => {
    try {
      const lang = (req.query.lang as string) || 'it';
      const t = serverTranslations[lang as keyof typeof serverTranslations] || serverTranslations.it;

      const reports = db.prepare(`
        SELECT r.*, c.name as client_name, t.name as technician_name, co.name as company_name, co.address as company_address, co.phone as company_phone, co.vat as company_vat, co.email as company_email
        FROM reports r 
        LEFT JOIN clients c ON r.client_id = c.id 
        LEFT JOIN technicians t ON r.technician_id = t.id
        LEFT JOIN companies co ON r.company_id = co.id
      `).all();
      
      let data = reports.map((r: any) => {
        // Get hours from report_days
        const days = db.prepare("SELECT * FROM report_days WHERE report_id = ?").all(r.id) as any[];
        const totalWorkHours = days.reduce((acc, d) => acc + (d.work_hours || 0), 0);
        const totalTravelHours = days.reduce((acc, d) => acc + (d.travel_hours || 0), 0);
        const totalMeals = days.reduce((acc, d) => acc + (d.meals || 0), 0);
        const totalOvernight = days.reduce((acc, d) => acc + (d.overnight ? 1 : 0), 0);
        const dates = days.map(d => d.date).join(', ');

        // Get items
        const items = db.prepare(`
          SELECT ri.quantity, a.description 
          FROM report_items ri 
          JOIN articles a ON ri.article_id = a.id 
          WHERE ri.report_id = ?
        `).all(r.id) as any[];
        
        const itemsStr = items.map(i => `${i.description} (${i.quantity})`).join('; ');

        return {
          [t.company]: r.company_name,
          [t.address]: r.company_address,
          [t.phone]: r.company_phone,
          [t.vat]: r.company_vat,
          [t.email]: r.company_email,
          [t.client]: r.client_name,
          [t.technician]: r.technician_name,
          [t.date]: dates || r.date,
          [t.work_hours]: totalWorkHours,
          [t.travel_hours]: totalTravelHours,
          [t.meals]: totalMeals,
          [t.overnight]: totalOvernight,
          [t.client_km]: r.client_km,
          [t.extra_km]: r.extra_km,
          [t.materials]: itemsStr
        };
      });

      if (data.length === 0) {
        data = [{
          [t.company]: '',
          [t.address]: '',
          [t.phone]: '',
          [t.vat]: '',
          [t.email]: '',
          [t.client]: '',
          [t.technician]: '',
          [t.date]: '',
          [t.work_hours]: '',
          [t.travel_hours]: '',
          [t.meals]: '',
          [t.overnight]: '',
          [t.client_km]: '',
          [t.extra_km]: '',
          [t.materials]: ''
        }];
      }

      const ws = XLSX.utils.json_to_sheet(data);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Rapportini");
      
      const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
      
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename=reports.xlsx');
      res.send(buffer);
    } catch (err) {
      console.error('Export reports error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post("/api/import/reports", (req, res) => {
    try {
      const { data } = req.body;
      // data is base64 string
      const workbook = XLSX.read(data, { type: 'base64' });
      const sheetName = workbook.SheetNames[0];
      const sheet = workbook.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json(sheet);

      const insertReport = db.transaction((rows: any[]) => {
        const reportStmt = db.prepare(`
          INSERT INTO reports (client_id, technician_id, description, client_km, extra_km) 
          VALUES (?, ?, ?, ?, ?)
        `);
        const dayStmt = db.prepare(`
          INSERT INTO report_days (report_id, date, work_hours, travel_hours) 
          VALUES (?, ?, ?, ?)
        `);

        for (const row of rows) {
          const clientName = getValue(row, [serverTranslations.it.client, serverTranslations.en.client, serverTranslations.es.client, 'Cliente', 'Client']);
          const techName = getValue(row, [serverTranslations.it.technician, serverTranslations.en.technician, serverTranslations.es.technician, 'Tecnico', 'Technician']);
          const dateVal = getValue(row, [serverTranslations.it.date, serverTranslations.en.date, serverTranslations.es.date, 'Data', 'Date', 'Fecha']);
          const clientKm = getValue(row, [serverTranslations.it.client_km, serverTranslations.en.client_km, serverTranslations.es.client_km, 'Km Cliente', 'Client Km']);
          const extraKm = getValue(row, [serverTranslations.it.extra_km, serverTranslations.en.extra_km, serverTranslations.es.extra_km, 'Km Extra', 'Extra Km']);
          const workHours = getValue(row, [serverTranslations.it.work_hours, serverTranslations.en.work_hours, serverTranslations.es.work_hours, 'Ore Lavoro', 'Work Hours']);
          const travelHours = getValue(row, [serverTranslations.it.travel_hours, serverTranslations.en.travel_hours, serverTranslations.es.travel_hours, 'Ore Viaggio', 'Travel Hours']);

          // Find Client ID
          let clientId = null;
          if (clientName) {
            const client = db.prepare("SELECT id FROM clients WHERE name = ?").get(clientName) as { id: number };
            if (client) clientId = client.id;
            else {
               const info = db.prepare("INSERT INTO clients (name) VALUES (?)").run(clientName);
               clientId = info.lastInsertRowid;
            }
          }

          // Find Technician ID
          let techId = null;
          if (techName) {
            const tech = db.prepare("SELECT id FROM technicians WHERE name = ?").get(techName) as { id: number };
            if (tech) techId = tech.id;
            else {
               const info = db.prepare("INSERT INTO technicians (name) VALUES (?)").run(techName);
               techId = info.lastInsertRowid;
            }
          }

          const info = reportStmt.run(
            clientId, 
            techId, 
            `Importato: ${clientName || ''}`, 
            clientKm || 0, 
            extraKm || 0
          );
          const reportId = info.lastInsertRowid;

          // Handle Date(s)
          // Dates might be comma separated if multiple days
          const dateStr = dateVal ? String(dateVal) : new Date().toISOString().split('T')[0];
          const dates = dateStr.split(',').map(d => d.trim());
          
          // Distribute hours across days (simple logic: all hours on first day or split? Let's put all on first day for now or split evenly)
          // Better: just put on the first date found

          if (dates.length > 0) {
             // If multiple dates, we just add one entry for the first date with total hours, 
             // as we don't have detailed breakdown in the export.
             // Or we could create multiple entries with 0 hours for others.
             // Let's just add one entry for simplicity as per the export format limitation.
             dayStmt.run(reportId, dates[0], workHours || 0, travelHours || 0);
          }
        }
      });

      insertReport(rows);
      res.json({ success: true });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'Import failed: ' + (e as Error).message });
    }
  });

  // Technicians
  app.get("/api/technicians", (req, res) => res.json(db.prepare("SELECT * FROM technicians").all()));
  app.get("/api/technicians_info", (req, res) => res.json(db.pragma('table_info(technicians)')));
  app.get("/api/technicians/:id", (req, res) => {
    const tech = db.prepare("SELECT * FROM technicians WHERE id = ?").get(req.params.id);
    if (tech) res.json(tech);
    else res.status(404).json({ error: "Technician not found" });
  });
  app.post("/api/technicians", (req, res) => {
    try {
      const { name, specialization, phone, email, notes, code, uuid } = req.body;
      
      let existing = null;
      if (uuid) {
        existing = db.prepare("SELECT * FROM technicians WHERE uuid = ? AND uuid IS NOT NULL").get(uuid) as any;
      }
      if (!existing && code) {
        existing = db.prepare("SELECT * FROM technicians WHERE code = ? AND code IS NOT NULL AND code != ''").get(code) as any;
      }
      if (!existing && name) {
        existing = db.prepare("SELECT * FROM technicians WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))").get(name) as any;
      }

      let techId;
      if (existing) {
        techId = existing.id;
        db.prepare("UPDATE technicians SET name = ?, specialization = ?, phone = ?, email = ?, notes = ?, code = ?, uuid = COALESCE(?, uuid) WHERE id = ?")
          .run(name, specialization || '', phone || '', email || '', notes || '', code || null, uuid || null, techId);
      } else {
        const info = db.prepare("INSERT INTO technicians (name, specialization, phone, email, notes, code, uuid) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(name, specialization || '', phone || '', email || '', notes || '', code || null, uuid || null);
        techId = info.lastInsertRowid;
      }

      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after saving technician:", e));
      const savedTech = db.prepare("SELECT * FROM technicians WHERE id = ?").get(techId);
      res.json(savedTech);
    } catch (err) {
      console.error("[API] Error creating/updating technician:", err);
      res.status(500).json({ error: "Failed to create/update technician: " + (err as Error).message });
    }
  });
  app.put("/api/technicians/:id", (req, res) => {
    try {
      const { name, specialization, phone, email, notes, code, uuid } = req.body;
      const info = db.prepare("UPDATE technicians SET name = ?, specialization = ?, phone = ?, email = ?, notes = ?, code = ?, uuid = COALESCE(?, uuid) WHERE id = ?").run(name, specialization, phone, email, notes, code || null, uuid || null, req.params.id);
      if (info.changes === 0) {
        return res.status(404).json({ error: "Technician not found" });
      }
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after updating technician:", e));
      res.json({ success: true });
    } catch (err) {
      console.error("[API] Error updating technician:", err);
      res.status(500).json({ error: "Failed to update technician: " + (err as Error).message });
    }
  });

  // Technicians Export
  app.get("/api/export/technicians", (req, res) => {
    try {
      const lang = (req.query.lang as string) || 'it';
      // const t = serverTranslations[lang as keyof typeof serverTranslations] || serverTranslations.it;

      const technicians = db.prepare("SELECT * FROM technicians").all();
      
      let data = technicians.map((tech: any) => ({
        'Nome': tech.name,
        'Specializzazione': tech.specialization,
        'Telefono': tech.phone,
        'Email': tech.email,
        'Note': tech.notes,
        'Codice Accesso': tech.code
      }));

      if (data.length === 0) {
        data = [{
          'Nome': '',
          'Specializzazione': '',
          'Telefono': '',
          'Email': '',
          'Note': '',
          'Codice Accesso': ''
        }];
      }

      const ws = XLSX.utils.json_to_sheet(data);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Tecnici");
      
      const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
      
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename=technicians.xlsx');
      res.send(buffer);
    } catch (err) {
      console.error('Export technicians error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Technicians Import
  app.post("/api/import/technicians", (req, res) => {
    try {
      const { data } = req.body;
      const workbook = XLSX.read(data, { type: 'base64' });
      const sheetName = workbook.SheetNames[0];
      const sheet = workbook.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json(sheet);

      const insertStmt = db.prepare("INSERT INTO technicians (name, specialization, phone, email, notes, code) VALUES (?, ?, ?, ?, ?, ?)");
      const updateStmt = db.prepare("UPDATE technicians SET specialization = ?, phone = ?, email = ?, notes = ?, code = ? WHERE id = ?");
      const getStmt = db.prepare("SELECT id FROM technicians WHERE name = ?");

      const transaction = db.transaction((rows: any[]) => {
        for (const row of rows) {
          const name = getValue(row, ['Nome', 'Name', 'Nombre', 'name', 'nome', 'tecnico', 'technician']);
          const specialization = getValue(row, ['Specializzazione', 'Specialization', 'Especialización', 'specialization', 'specializzazione']);
          const phone = getValue(row, ['Telefono', 'Phone', 'Teléfono', 'phone', 'telefono', 'tel']);
          const email = getValue(row, ['Email', 'email', 'e-mail', 'correo']);
          const notes = getValue(row, ['Note', 'Notes', 'Notas', 'notes', 'note']);
          const code = getValue(row, ['Codice Accesso', 'Access Code', 'Código de Acceso', 'code', 'codice', 'password', 'pin']);

          if (name) {
            const tech = getStmt.get(name) as { id: number };
            if (tech) {
              updateStmt.run(specialization || '', phone || '', email || '', notes || '', code || null, tech.id);
            } else {
              insertStmt.run(name, specialization || '', phone || '', email || '', notes || '', code || null);
            }
          }
        }
      });
      transaction(rows);
      res.json({ success: true });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'Import failed: ' + (e as Error).message });
    }
  });

  // Technician Events
  app.get("/api/technicians/:id/events", (req, res) => {
    try {
      if (!db) {
        return res.json([]);
      }
      const techId = parseInt(req.params.id, 10);
      if (isNaN(techId)) {
        return res.json([]);
      }
      const events = db.prepare("SELECT * FROM technician_events WHERE technician_id = ?").all(techId);
      res.json(Array.isArray(events) ? events : []);
    } catch (err: any) {
      console.error("[API] Error fetching technician events:", err);
      res.json([]);
    }
  });

  app.post("/api/technicians/:id/events", (req, res) => {
    try {
      const { date, type, description } = req.body;
      const techId = parseInt(req.params.id, 10);
      console.log("[API] Creating event for tech:", techId, "body:", req.body);
      const info = db.prepare("INSERT INTO technician_events (technician_id, date, type, description) VALUES (?, ?, ?, ?)").run(techId, date, type, description);
      res.json({ id: info.lastInsertRowid });
    } catch (err) {
      console.error("[API] Error creating event:", err);
      res.status(500).json({ error: "Failed to create event: " + (err as Error).message });
    }
  });

  app.get("/api/export/calendar", (req, res) => {
    try {
      const { technician_id, month, year } = req.query;
      const lang = (req.query.lang as string) || 'it';
      const t = serverTranslations[lang as keyof typeof serverTranslations] || serverTranslations.it;
      
      const techId = Number(technician_id);
      const m = Number(month);
      const y = Number(year);

      if (!techId || !m || !y) {
        return res.status(400).json({ error: "Missing parameters" });
      }

      const startDate = `${y}-${String(m).padStart(2, '0')}-01`;
      const endDate = `${y}-${String(m).padStart(2, '0')}-31`;

      const events = db.prepare(`
        SELECT 
          e.*, 
          t.name as technician_name,
          rd.work_hours,
          rd.travel_hours
        FROM technician_events e
        JOIN technicians t ON e.technician_id = t.id
        LEFT JOIN report_days rd ON e.report_id = rd.report_id AND e.date = rd.date
        WHERE e.technician_id = ? AND e.date BETWEEN ? AND ?
        ORDER BY e.date ASC
      `).all(techId, startDate, endDate) as any[];

      const data = events.map(e => ({
        [t.date]: e.date,
        [t.technician]: e.technician_name,
        'Tipo Evento': e.type,
        [t.work_hours]: e.work_hours || 0,
        [t.travel_hours]: e.travel_hours || 0,
        [t.description]: e.description
      }));

      const ws = XLSX.utils.json_to_sheet(data);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Calendario");
      
      const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
      
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename=calendar_${y}_${m}.xlsx`);
      res.send(buffer);
    } catch (err) {
      console.error('Export calendar error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.delete("/api/events/:id", (req, res) => {
    try {
      db.prepare("DELETE FROM technician_events WHERE id = ?").run(req.params.id);
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after deleting event:", e));
      res.json({ success: true });
    } catch (err) {
      console.error("[API] Error deleting event:", err);
      res.status(500).json({ error: "Failed to delete event: " + (err as Error).message });
    }
  });

  app.delete("/api/technicians", (req, res) => {
    try {
      console.log(`[DELETE] All technicians request`);
      const deleteAllTx = db.transaction(() => {
        recordDeletion('technicians', -1, 'ALL');
        // Delete all reports first (and their items/days) because they reference technicians
        const reports = db.prepare("SELECT id FROM reports").all() as { id: number }[];
        for (const report of reports) {
          db.prepare("DELETE FROM report_items WHERE report_id = ?").run(report.id);
          db.prepare("DELETE FROM report_days WHERE report_id = ?").run(report.id);
        }
        db.prepare("DELETE FROM technician_events").run();
        db.prepare("DELETE FROM reports").run();
        db.prepare("DELETE FROM technicians").run();
      });
      deleteAllTx();
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after deleting technicians:", e));
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete all technicians error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/technicians/:id", (req, res) => {
    try {
      const id = Number(req.params.id);
      console.log(`[DELETE] Technician request for ID: ${id}`);
      const t = db.prepare("SELECT uuid FROM technicians WHERE id = ?").get(id) as any;
      recordDeletion('technicians', id, t?.uuid);
      
      const deleteTechTx = db.transaction((techId: number) => {
        const reports = db.prepare("SELECT id FROM reports WHERE technician_id = ?").all(techId) as { id: number }[];
        console.log(`Found ${reports.length} reports for technician ${techId}`);
        
        for (const report of reports) {
          db.prepare("DELETE FROM report_items WHERE report_id = ?").run(report.id);
          db.prepare("DELETE FROM report_days WHERE report_id = ?").run(report.id);
          db.prepare("DELETE FROM technician_events WHERE report_id = ?").run(report.id);
          db.prepare("DELETE FROM reports WHERE id = ?").run(report.id);
        }
        
        db.prepare("DELETE FROM technician_events WHERE technician_id = ?").run(techId);
        return db.prepare("DELETE FROM technicians WHERE id = ?").run(techId);
      });

      const result = deleteTechTx(id);
      console.log(`Technician ${id} deleted. Changes: ${result.changes}`);
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after deleting technician:", e));
      res.json({ success: true });
    } catch (err) {
      console.error("Delete technician error:", err);
      res.status(500).json({ error: "Errore nell'eliminazione del tecnico: " + (err as Error).message });
    }
  });

  // Articles
  app.get("/api/articles", (req, res) => res.json(db.prepare("SELECT * FROM articles").all()));
  
  app.delete("/api/articles", (req, res) => {
    try {
      recordDeletion('articles', -1, 'ALL');
      db.transaction(() => {
        db.prepare("DELETE FROM report_items").run();
        db.prepare("DELETE FROM articles").run();
      })();
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after deleting articles:", e));
      res.json({ success: true });
    } catch (err) {
      console.error("Delete all articles error:", err);
      res.status(500).json({ error: "Failed to delete articles" });
    }
  });

  app.post("/api/articles", (req, res) => {
    try {
      const { code, description, uuid, price, stock } = req.body;
      
      let existing = null;
      if (uuid) {
        existing = db.prepare("SELECT * FROM articles WHERE uuid = ? AND uuid IS NOT NULL").get(uuid) as any;
      }
      if (!existing && code) {
        existing = db.prepare("SELECT * FROM articles WHERE UPPER(TRIM(code)) = UPPER(TRIM(?))").get(code) as any;
      }

      if (existing) {
        db.prepare(`
          UPDATE articles
          SET code = ?, description = ?, price = ?, stock = ?, uuid = COALESCE(?, uuid)
          WHERE id = ?
        `).run(code, description || '', price || 0, stock || 0, uuid || null, existing.id);
        
        checkpointDatabase();
        forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after updating article:", e));
        const updated = db.prepare("SELECT * FROM articles WHERE id = ?").get(existing.id);
        return res.json(updated);
      }

      const info = db.prepare("INSERT INTO articles (code, description, uuid, price, stock) VALUES (?, ?, ?, ?, ?)").run(code, description || '', uuid || null, price || 0, stock || 0);
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after saving article:", e));
      const newArticle = db.prepare("SELECT * FROM articles WHERE id = ?").get(info.lastInsertRowid);
      res.json(newArticle);
    } catch (err) {
      console.error("[API] Error creating/updating article:", err);
      res.status(500).json({ error: "Failed to create/update article: " + (err as Error).message });
    }
  });

  app.put("/api/articles/:id", (req, res) => {
    try {
      const { code, description, price, stock, uuid } = req.body;
      const info = db.prepare(
        "UPDATE articles SET code = ?, description = ?, price = ?, stock = ?, uuid = COALESCE(?, uuid) WHERE id = ?"
      ).run(code, description || '', price || 0, stock || 0, uuid || null, req.params.id);
      
      if (info.changes === 0) {
        const existingByCode = code ? db.prepare("SELECT id FROM articles WHERE UPPER(TRIM(code)) = UPPER(TRIM(?))").get(code) as any : null;
        if (existingByCode) {
          db.prepare("UPDATE articles SET description = ?, price = ?, stock = ?, uuid = COALESCE(?, uuid) WHERE id = ?").run(description || '', price || 0, stock || 0, uuid || null, existingByCode.id);
          checkpointDatabase();
          forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after updating article by code:", e));
          const updated = db.prepare("SELECT * FROM articles WHERE id = ?").get(existingByCode.id);
          return res.json(updated);
        }
        
        const infoIns = db.prepare("INSERT INTO articles (code, description, uuid, price, stock) VALUES (?, ?, ?, ?, ?)").run(code, description || '', uuid || null, price || 0, stock || 0);
        checkpointDatabase();
        forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after inserting article via PUT:", e));
        const newArt = db.prepare("SELECT * FROM articles WHERE id = ?").get(infoIns.lastInsertRowid);
        return res.json(newArt);
      }
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after updating article:", e));
      const updated = db.prepare("SELECT * FROM articles WHERE id = ?").get(req.params.id);
      res.json(updated);
    } catch (err) {
      console.error("[API] Error updating article:", err);
      res.status(500).json({ error: "Failed to update article: " + (err as Error).message });
    }
  });
  app.delete("/api/articles/:id", (req, res) => {
    try {
      const id = Number(req.params.id);
      console.log(`[DELETE] Article request for ID: ${id}`);
      const art = db.prepare("SELECT uuid FROM articles WHERE id = ?").get(id) as any;
      recordDeletion('articles', id, art?.uuid);

      const deleteArticleTx = db.transaction((articleId: number) => {
        db.prepare("DELETE FROM report_items WHERE article_id = ?").run(articleId);
        return db.prepare("DELETE FROM articles WHERE id = ?").run(articleId);
      });

      const result = deleteArticleTx(id);
      console.log(`Article ${id} deleted. Changes: ${result.changes}`);
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error after deleting article:", e));
      res.json({ success: true });
    } catch (err) {
      console.error("Delete article error:", err);
      res.status(500).json({ error: "Errore nell'eliminazione dell'articolo: " + (err as Error).message });
    }
  });

  app.get("/api/export/articles", (req, res) => {
    try {
      const lang = (req.query.lang as string) || 'it';
      const t = serverTranslations[lang as keyof typeof serverTranslations] || serverTranslations.it;

      const articles = db.prepare("SELECT code, description FROM articles").all();
      
      let data = articles.map((a: any) => ({
        [t.code]: a.code,
        [t.description]: a.description
      }));

      if (data.length === 0) {
        data = [{
          [t.code]: '',
          [t.description]: ''
        }];
      }

      const ws = XLSX.utils.json_to_sheet(data);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Articoli");
      
      const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
      
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename=articles.xlsx');
      res.send(buffer);
    } catch (err) {
      console.error('Export articles error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post("/api/import/articles", (req, res) => {
    try {
      const { data } = req.body;
      const workbook = XLSX.read(data, { type: 'base64' });
      const sheetName = workbook.SheetNames[0];
      const sheet = workbook.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json(sheet);

      const insertStmt = db.prepare("INSERT INTO articles (code, description) VALUES (?, ?)");
      const updateStmt = db.prepare("UPDATE articles SET description = ? WHERE id = ?");
      const getStmt = db.prepare("SELECT id FROM articles WHERE code = ?");

      const transaction = db.transaction((rows: any[]) => {
        for (const row of rows) {
          const code = getValue(row, [serverTranslations.it.code, serverTranslations.en.code, serverTranslations.es.code, 'code', 'codice', 'id', 'articolo']);
          const description = getValue(row, [serverTranslations.it.description, serverTranslations.en.description, serverTranslations.es.description, 'description', 'descrizione', 'desc']);

          if (code) {
            const article = getStmt.get(code) as { id: number };
            if (article) {
              updateStmt.run(description || '', article.id);
            } else {
              insertStmt.run(code, description || '');
            }
          }
        }
      });
      transaction(rows);
      res.json({ success: true });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'Import failed: ' + (e as Error).message });
    }
  });

  app.get("/api/export/companies", (req, res) => {
    try {
      const lang = (req.query.lang as string) || 'it';
      const t = serverTranslations[lang as keyof typeof serverTranslations] || serverTranslations.it;

      const companies = db.prepare("SELECT name, address, phone, vat, email FROM companies").all();
      
      let data = companies.map((c: any) => ({
        [t.name]: c.name,
        [t.address]: c.address,
        [t.phone]: c.phone,
        [t.vat]: c.vat,
        [t.email]: c.email
      }));

      if (data.length === 0) {
        data = [{
          [t.name]: '',
          [t.address]: '',
          [t.phone]: '',
          [t.vat]: '',
          [t.email]: ''
        }];
      }

      const ws = XLSX.utils.json_to_sheet(data);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Aziende");
      
      const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
      
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename=companies.xlsx');
      res.send(buffer);
    } catch (err) {
      console.error('Export companies error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post("/api/import/companies", (req, res) => {
    try {
      const { data } = req.body;
      const workbook = XLSX.read(data, { type: 'base64' });
      const sheetName = workbook.SheetNames[0];
      const sheet = workbook.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json(sheet);

      const insertStmt = db.prepare("INSERT INTO companies (name, address, phone, vat, email, logo) VALUES (?, ?, ?, ?, ?, ?)");
      const updateStmt = db.prepare("UPDATE companies SET address = ?, phone = ?, vat = ?, email = ?, logo = ? WHERE name = ?");
      const checkStmt = db.prepare("SELECT id FROM companies WHERE name = ?");

      const transaction = db.transaction((rows: any[]) => {
        for (const row of rows) {
          const name = getValue(row, [serverTranslations.it.name, serverTranslations.en.name, serverTranslations.es.name, 'name', 'nome', 'azienda', 'company', 'ragione sociale']);
          const address = getValue(row, [serverTranslations.it.address, serverTranslations.en.address, serverTranslations.es.address, 'address', 'indirizzo', 'via']);
          const phone = getValue(row, [serverTranslations.it.phone, serverTranslations.en.phone, serverTranslations.es.phone, 'phone', 'telefono', 'tel']);
          const vat = getValue(row, [serverTranslations.it.vat, serverTranslations.en.vat, serverTranslations.es.vat, 'vat', 'piva', 'partita iva', 'cif']);
          const email = getValue(row, [serverTranslations.it.email, serverTranslations.en.email, serverTranslations.es.email, 'email', 'e-mail']);
          const logo = getValue(row, [serverTranslations.it.logo, serverTranslations.en.logo, serverTranslations.es.logo, 'logo', 'immagine']);

          if (name) {
            const existing = checkStmt.get(name);
            if (existing) {
              updateStmt.run(address || '', phone || '', vat || '', email || '', logo || '', name);
            } else {
              insertStmt.run(name, address || '', phone || '', vat || '', email || '', logo || '');
            }
          }
        }
      });
      transaction(rows);
      res.json({ success: true });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'Import failed: ' + (e as Error).message });
    }
  });


  // Reports - High performance batch fetch
  app.get("/api/reports", (req, res) => {
    try {
      const techIdParam = req.query.technicianId || req.headers['x-technician-id'];
      const techIdNum = techIdParam ? Number(techIdParam) : null;
      let query = `
        SELECT r.*, c.name as client_name, c.address as client_address, c.email as client_email, t.name as technician_name,
               m.brand as machine_brand, m.type as machine_type, m.serial_number as machine_serial, m.year as machine_year,
               (SELECT MIN(date) FROM report_days WHERE report_id = r.id) as date,
               co.name as company_name, co.address as company_address, co.phone as company_phone, co.vat as company_vat, co.email as company_email, co.logo as company_logo
        FROM reports r
        LEFT JOIN clients c ON r.client_id = c.id
        LEFT JOIN technicians t ON r.technician_id = t.id
        LEFT JOIN client_machines m ON r.machine_id = m.id
        LEFT JOIN companies co ON r.company_id = co.id
      `;
      const params: any[] = [];
      if (techIdNum) {
        query += ` WHERE r.technician_id = ? OR r.id IN (SELECT report_id FROM report_technicians WHERE technician_id = ?) OR r.technician_id IS NULL`;
        params.push(techIdNum, techIdNum);
      }
      query += ` ORDER BY date DESC`;

      const reports = db.prepare(query).all(...params) as any[];

      if (reports.length === 0) {
        return res.json([]);
      }

      // Batch load days
      const allDays = db.prepare("SELECT * FROM report_days ORDER BY report_id, date ASC").all() as any[];
      const daysByReport = new Map<number, any[]>();
      for (const d of allDays) {
        let arr = daysByReport.get(d.report_id);
        if (!arr) { arr = []; daysByReport.set(d.report_id, arr); }
        arr.push(d);
      }

      // Batch load technicians
      const allTechs = db.prepare(`
        SELECT rt.report_id, t.* 
        FROM technicians t
        JOIN report_technicians rt ON t.id = rt.technician_id
      `).all() as any[];
      const techsByReport = new Map<number, any[]>();
      for (const t of allTechs) {
        let arr = techsByReport.get(t.report_id);
        if (!arr) { arr = []; techsByReport.set(t.report_id, arr); }
        arr.push(t);
      }

      // Batch load items
      const allItems = db.prepare(`
        SELECT ri.*, a.code, a.description
        FROM report_items ri
        JOIN articles a ON ri.article_id = a.id
      `).all() as any[];
      const itemsByReport = new Map<number, any[]>();
      for (const item of allItems) {
        let arr = itemsByReport.get(item.report_id);
        if (!arr) { arr = []; itemsByReport.set(item.report_id, arr); }
        arr.push(item);
      }

      for (const report of reports) {
        report.days = daysByReport.get(report.id) || [];
        report.technicians = techsByReport.get(report.id) || [];
        report.technician_ids = report.technicians.map((t: any) => t.id);
        report.items = itemsByReport.get(report.id) || [];
      }

      res.json(reports);
    } catch (err: any) {
      console.error("[API] Error fetching reports:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // Reports - Single
  app.get("/api/reports/:id", (req, res) => {
    try {
      const report = getSingleReport(req.params.id);
      if (report) {
        res.json(report);
      } else {
        res.status(404).json({ error: "Report not found" });
      }
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/reports/:id/archive", (req, res) => {
    try {
      const { pdfBase64 } = req.body;
      const reportId = req.params.id;
      
      if (!pdfBase64) {
        return res.status(400).json({ error: "No PDF data provided" });
      }

      const reportsDir = path.join(__dirname, 'storage', 'reports');
      if (!fs.existsSync(reportsDir)) {
        fs.mkdirSync(reportsDir, { recursive: true });
      }

      const fileName = `rapportino_${reportId}.pdf`;
      const filePath = path.join(reportsDir, fileName);
      
      const buffer = Buffer.from(pdfBase64.split("base64,")[1], 'base64');
      fs.writeFileSync(filePath, buffer);
      
      console.log(`[ARCHIVE] Report ${reportId} archived at ${filePath}`);
      res.json({ success: true, path: filePath });
    } catch (error) {
      console.error("Archive error:", error);
      res.status(500).json({ error: "Failed to archive report" });
    }
  });

  app.post("/api/reports", async (req, res) => {
    try {
      const { uuid, client_id, technician_id, technician_ids, machine_id, company_id, description, description_en, description_es, signature_client, signature_tech, client_km, extra_km, days, items, client_name, technician_name } = req.body;
      // A report deleted on any device stays deleted: a stale client
      // re-saving it must not resurrect it (wrong name included).
      if (uuid && isRecordDeleted('reports', null, uuid) &&
          !db.prepare("SELECT id FROM reports WHERE uuid = ?").get(uuid)) {
        return res.json({ success: true, deleted: true, message: 'Rapportino già cancellato: salvataggio ignorato.' });
      }
      
      const insertReport = db.transaction((reportData, reportDays, reportItems) => {
        const validatedClientId = safeId(reportData.client_id, 'clients', false, client_name);
        const validatedTechId = safeId(reportData.technician_id, 'technicians', false, technician_name);
        const validatedMachineId = safeId(reportData.machine_id, 'client_machines', true);
        const validatedCompanyId = safeId(reportData.company_id, 'companies', true);

        // All technicians (ensure lead technician is included and skip empty entries)
        const rawTechIds = [
          validatedTechId, 
          ...(Array.isArray(reportData.technician_ids) ? reportData.technician_ids : [])
        ];
        
        const allTechIds = Array.from(new Set(
          rawTechIds
            .filter(tid => tid !== '' && tid !== null && tid !== undefined)
            .map(tid => safeId(tid, 'technicians', true))
            .filter(Boolean)
        ));

        const reportUuid = reportData.uuid || (crypto.randomUUID ? crypto.randomUUID() : `rep_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`);

        // If a report already exists with this UUID, update it instead of duplicating
        let reportId: number | null = null;
        if (reportData.uuid) {
          const existingRow = db.prepare("SELECT id FROM reports WHERE uuid = ?").get(reportData.uuid) as any;
          if (existingRow) {
            reportId = existingRow.id;
            db.prepare(`
              UPDATE reports 
              SET client_id = ?, technician_id = ?, machine_id = ?, company_id = ?, description = ?, 
                  description_en = ?, description_es = ?, signature_client = ?, signature_tech = ?, 
                  client_km = ?, extra_km = ?
              WHERE id = ?
            `).run(
              validatedClientId, 
              validatedTechId, 
              validatedMachineId,
              validatedCompanyId,
              reportData.description, 
              reportData.description_en || null,
              reportData.description_es || null,
              reportData.signature_client, 
              reportData.signature_tech,
              reportData.client_km || 0,
              reportData.extra_km || 0,
              reportId
            );
          }
        }

        if (!reportId) {
          const info = db.prepare(`
            INSERT INTO reports (uuid, client_id, technician_id, machine_id, company_id, description, description_en, description_es, signature_client, signature_tech, client_km, extra_km) 
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            reportUuid,
            validatedClientId, 
            validatedTechId, 
            validatedMachineId,
            validatedCompanyId,
            reportData.description, 
            reportData.description_en || null,
            reportData.description_es || null,
            reportData.signature_client, 
            reportData.signature_tech,
            reportData.client_km || 0,
            reportData.extra_km || 0
          );
          reportId = info.lastInsertRowid as number;
        }

        // Clean any existing child records before inserting
        db.prepare("DELETE FROM report_technicians WHERE report_id = ?").run(reportId);
        db.prepare("DELETE FROM report_days WHERE report_id = ?").run(reportId);
        db.prepare("DELETE FROM technician_events WHERE report_id = ?").run(reportId);
        db.prepare("DELETE FROM report_items WHERE report_id = ?").run(reportId);

        // Insert into report_technicians
        const techJunctionStmt = db.prepare("INSERT INTO report_technicians (report_id, technician_id) VALUES (?, ?)");
        for (const tid of allTechIds) {
          techJunctionStmt.run(reportId, tid);
        }

        const dayStmt = db.prepare("INSERT INTO report_days (report_id, date, travel_hours, work_hours, meals, overnight) VALUES (?, ?, ?, ?, ?, ?)");
        const eventStmt = db.prepare("INSERT INTO technician_events (technician_id, report_id, date, type, description) VALUES (?, ?, ?, ?, ?)");
        
        let clientName = 'Cliente';
        const client = db.prepare("SELECT name FROM clients WHERE id = ?").get(validatedClientId) as { name: string };
        if (client) clientName = client.name;

        for (const day of reportDays || []) {
          dayStmt.run(reportId, day.date, day.travel_hours || 0, day.work_hours || 0, day.meals || 0, day.overnight ? 1 : 0);
          
          for (const tid of allTechIds) {
            eventStmt.run(
              tid, 
              reportId, 
              day.date, 
              'trasferta', 
              `Rapportino: ${clientName}`
            );
          }
        }

        const itemStmt = db.prepare("INSERT INTO report_items (report_id, article_id, quantity) VALUES (?, ?, ?)");
        for (const item of reportItems || []) {
          const validatedArticleId = safeId(item.article_id, 'articles', true);
          if (validatedArticleId) {
            itemStmt.run(reportId, validatedArticleId, item.quantity);
          }
        }
        return reportId;
      });

      const reportId = insertReport({ uuid, client_id, technician_id, technician_ids, machine_id, company_id, description, description_en, description_es, signature_client, signature_tech, client_km, extra_km }, days, items);
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error:", e));
      const savedReport = getSingleReport(reportId);
      res.json({ id: reportId, report: savedReport });
    } catch (err: any) {
      console.error("[API] Error creating report:", err);
      res.status(500).json({ error: "Failed to create report: " + err.message });
    }
  });

  app.put("/api/reports/:id", async (req, res) => {
    try {
      const { uuid, client_id, technician_id, technician_ids, machine_id, company_id, description, description_en, description_es, signature_client, signature_tech, client_km, extra_km, days, items, client_name, technician_name } = req.body;
      const reportId = parseInt(req.params.id, 10);
      // Same anti-resurrection guard for updates: if this report was
      // deleted and no longer exists, do NOT insert it again below.
      if (isRecordDeleted('reports', uuid ? null : reportId, uuid || null)) {
        const stillThere = uuid
          ? db.prepare("SELECT id FROM reports WHERE uuid = ?").get(uuid)
          : db.prepare("SELECT id FROM reports WHERE id = ?").get(reportId);
        if (!stillThere) {
          return res.json({ success: true, deleted: true, message: 'Rapportino già cancellato: salvataggio ignorato.' });
        }
      }

      const updateReport = db.transaction((reportData, reportDays, reportItems) => {
        const validatedClientId = safeId(reportData.client_id, 'clients', false, client_name);
        const validatedTechId = safeId(reportData.technician_id, 'technicians', false, technician_name);
        const validatedMachineId = safeId(reportData.machine_id, 'client_machines', true);
        const validatedCompanyId = safeId(reportData.company_id, 'companies', true);

        // All technicians (ensure lead technician is included and skip empty entries)
        const rawTechIds = [
          validatedTechId, 
          ...(Array.isArray(reportData.technician_ids) ? reportData.technician_ids : [])
        ];
        
        const allTechIds = Array.from(new Set(
          rawTechIds
            .filter(tid => tid !== '' && tid !== null && tid !== undefined)
            .map(tid => safeId(tid, 'technicians', true))
            .filter(Boolean)
        ));

        let actualReportId = reportId;
        let info = { changes: 0 };
        // ID collision guard: if the row at this numeric id has a
        // different UUID, it is a different report (ids are
        // reassigned after restarts/restores): never overwrite it.
        // Fall through to UUID lookup / insert as a new report.
        let idCollision = false;
        if (reportData.uuid && reportId > 0 && reportId < 1000000000000) {
          const existingRow = db.prepare("SELECT uuid FROM reports WHERE id = ?").get(reportId) as any;
          if (existingRow && existingRow.uuid && existingRow.uuid !== reportData.uuid) {
            idCollision = true;
            console.warn(`[PUT /api/reports/${reportId}] UUID mismatch (existing ${existingRow.uuid} vs incoming ${reportData.uuid}): inserting as new report instead of overwriting`);
          }
        }
        if (!idCollision && reportId > 0 && reportId < 1000000000000) {
          info = db.prepare(`
            UPDATE reports 
            SET client_id = ?, technician_id = ?, machine_id = ?, company_id = ?, description = ?, description_en = ?, description_es = ?, signature_client = ?, signature_tech = ?, client_km = ?, extra_km = ?, uuid = COALESCE(?, uuid)
            WHERE id = ?
          `).run(
            validatedClientId, 
            validatedTechId, 
            validatedMachineId,
            validatedCompanyId,
            reportData.description, 
            reportData.description_en || null,
            reportData.description_es || null,
            reportData.signature_client, 
            reportData.signature_tech,
            reportData.client_km || 0,
            reportData.extra_km || 0,
            reportData.uuid || null,
            reportId
          );
        }

        if (info.changes === 0 && reportData.uuid) {
          const rowByUuid = db.prepare("SELECT id FROM reports WHERE uuid = ?").get(reportData.uuid) as any;
          if (rowByUuid) {
            actualReportId = rowByUuid.id;
            info = db.prepare(`
              UPDATE reports 
              SET client_id = ?, technician_id = ?, machine_id = ?, company_id = ?, description = ?, description_en = ?, description_es = ?, signature_client = ?, signature_tech = ?, client_km = ?, extra_km = ?
              WHERE id = ?
            `).run(
              validatedClientId, 
              validatedTechId, 
              validatedMachineId,
              validatedCompanyId,
              reportData.description, 
              reportData.description_en || null,
              reportData.description_es || null,
              reportData.signature_client, 
              reportData.signature_tech,
              reportData.client_km || 0,
              reportData.extra_km || 0,
              actualReportId
            );
          }
        }

        if (info.changes === 0) {
          console.warn(`[PUT /api/reports/${reportId}] Report not found or temporary ID, inserting new report`);
          const reportUuid = reportData.uuid || (crypto.randomUUID ? crypto.randomUUID() : `rep_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`);
          const insertInfo = db.prepare(`
            INSERT INTO reports (uuid, client_id, technician_id, machine_id, company_id, description, description_en, description_es, signature_client, signature_tech, client_km, extra_km) 
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            reportUuid,
            validatedClientId, 
            validatedTechId, 
            validatedMachineId,
            validatedCompanyId,
            reportData.description, 
            reportData.description_en || null,
            reportData.description_es || null,
            reportData.signature_client, 
            reportData.signature_tech,
            reportData.client_km || 0,
            reportData.extra_km || 0
          );
          actualReportId = insertInfo.lastInsertRowid as number;
        }

        // Update techniques junction
        db.prepare("DELETE FROM report_technicians WHERE report_id = ?").run(actualReportId);
        const techJunctionStmt = db.prepare("INSERT INTO report_technicians (report_id, technician_id) VALUES (?, ?)");
        for (const tid of allTechIds) {
          techJunctionStmt.run(actualReportId, tid);
        }

        db.prepare("DELETE FROM report_days WHERE report_id = ?").run(actualReportId);
        db.prepare("DELETE FROM technician_events WHERE report_id = ?").run(actualReportId);
        
        const dayStmt = db.prepare("INSERT INTO report_days (report_id, date, travel_hours, work_hours, meals, overnight) VALUES (?, ?, ?, ?, ?, ?)");
        const eventStmt = db.prepare("INSERT INTO technician_events (technician_id, report_id, date, type, description) VALUES (?, ?, ?, ?, ?)");
        
        let clientName = 'Cliente';
        const client = db.prepare("SELECT name FROM clients WHERE id = ?").get(validatedClientId) as { name: string };
        if (client) clientName = client.name;

        for (const day of reportDays || []) {
          dayStmt.run(actualReportId, day.date, day.travel_hours || 0, day.work_hours || 0, day.meals || 0, day.overnight ? 1 : 0);
          
          for (const tid of allTechIds) {
            eventStmt.run(
              tid, 
              actualReportId, 
              day.date, 
              'trasferta', 
              `Rapportino: ${clientName}`
            );
          }
        }

        db.prepare("DELETE FROM report_items WHERE report_id = ?").run(actualReportId);
        const itemStmt = db.prepare("INSERT INTO report_items (report_id, article_id, quantity) VALUES (?, ?, ?)");
        for (const item of reportItems || []) {
          const validatedArticleId = safeId(item.article_id, 'articles', true);
          if (validatedArticleId) {
            itemStmt.run(actualReportId, validatedArticleId, item.quantity);
          }
        }

        return actualReportId;
      });

      const actualReportId = updateReport({ uuid, client_id, technician_id, technician_ids, machine_id, company_id, description, description_en, description_es, signature_client, signature_tech, client_km, extra_km }, days, items);
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error:", e));
      const savedReport = getSingleReport(actualReportId);
      res.json({ success: true, id: actualReportId, report: savedReport });
    } catch (err: any) {
      console.error("Error updating report:", err);
      res.status(500).json({ error: err.message || "Failed to update report" });
    }
  });

  app.delete("/api/reports", async (req, res) => {
    try {
      recordDeletion('reports', -1, 'ALL');
      db.transaction(() => {
        db.prepare("DELETE FROM report_items").run();
        db.prepare("DELETE FROM report_days").run();
        db.prepare("DELETE FROM technician_events WHERE report_id IS NOT NULL").run();
        db.prepare("DELETE FROM reports").run();
      })();
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error:", e));
      res.json({ success: true });
    } catch (err) {
      console.error("Delete all reports error:", err);
      res.status(500).json({ error: "Failed to delete reports" });
    }
  });

  app.delete("/api/reports/:id", async (req, res) => {
    try {
      const id = Number(req.params.id);
      console.log(`[DELETE] Report request for ID: ${id}`);
      const rep = db.prepare("SELECT uuid FROM reports WHERE id = ?").get(id) as any;
      recordDeletion('reports', id, rep?.uuid);

      const deleteReportTx = db.transaction((reportId: number) => {
        db.prepare("DELETE FROM report_items WHERE report_id = ?").run(reportId);
        db.prepare("DELETE FROM report_days WHERE report_id = ?").run(reportId);
        db.prepare("DELETE FROM technician_events WHERE report_id = ?").run(reportId);
        return db.prepare("DELETE FROM reports WHERE id = ?").run(reportId);
      });

      const result = deleteReportTx(id);
      console.log(`Report ${id} deleted. Changes: ${result.changes}`);
      checkpointDatabase();
      forceSyncDbToFirestore(dbPath, checkpointDatabase).catch(e => console.warn("[Sync] Cloud sync error:", e));
      res.json({ success: true });
    } catch (err) {
      console.error("Delete report error:", err);
      res.status(500).json({ error: "Errore nell'eliminazione del rapportino: " + (err as Error).message });
    }
  });

  // Appointments
  app.get("/api/appointments", (req, res) => res.json(db.prepare("SELECT * FROM appointments").all()));
  app.post("/api/appointments", (req, res) => {
    try {
      const { date, time, description, alert } = req.body;
      const info = db.prepare("INSERT INTO appointments (date, time, description, alert) VALUES (?, ?, ?, ?)").run(date, time, description, alert ? 1 : 0);
      res.json({ id: info.lastInsertRowid });
    } catch (err) {
      console.error("[API] Error creating appointment:", err);
      res.status(500).json({ error: "Failed to create appointment: " + (err as Error).message });
    }
  });

  // Settings
  app.get("/api/settings", (req, res) => {
    const settings = db.prepare("SELECT * FROM settings").all();
    const result = {};
    settings.forEach(s => result[s.key] = s.value);
    res.json(result);
  });
  app.post("/api/settings", (req, res) => {
    try {
      const { key, value } = req.body;
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value);
      res.json({ success: true });
    } catch (err) {
      console.error("[API] Error updating setting:", err);
      res.status(500).json({ error: "Failed to update setting: " + (err as Error).message });
    }
  });

  // Public report view
  app.get("/public/report/:id", (req, res) => {
    const { id } = req.params;
    const report = db.prepare(`
      SELECT r.*, c.name as client_name, c.address as client_address, t.name as technician_name,
             m.brand as machine_brand, m.type as machine_type, m.serial_number as machine_serial, m.year as machine_year,
             co.name as company_name, co.address as company_address, co.phone as company_phone, co.vat as company_vat, co.email as company_email, co.logo as company_logo
      FROM reports r 
      LEFT JOIN clients c ON r.client_id = c.id 
      LEFT JOIN technicians t ON r.technician_id = t.id
      LEFT JOIN client_machines m ON r.machine_id = m.id
      LEFT JOIN companies co ON r.company_id = co.id
      WHERE r.id = ?
    `).get(id) as any;

    if (!report) {
      return res.status(404).send("Report not found");
    }

    const reportTechnicians = db.prepare(`
      SELECT t.name 
      FROM technicians t
      JOIN report_technicians rt ON t.id = rt.technician_id
      WHERE rt.report_id = ?
    `).all(id) as { name: string }[];

    const days = db.prepare("SELECT * FROM report_days WHERE report_id = ?").all(id) as any[];
    const items = db.prepare(`
      SELECT ri.quantity, a.code, a.description 
      FROM report_items ri 
      JOIN articles a ON ri.article_id = a.id 
      WHERE ri.report_id = ?
    `).all(id) as any[];

    const settingsArr = db.prepare("SELECT * FROM settings").all() as any[];
    const settings: any = {};
    settingsArr.forEach(s => settings[s.key] = s.value);

    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Rapportino #${id.toString().padStart(4, '0')}</title>
        <script src="https://cdn.tailwindcss.com"></script>
        <style>
          @media print {
            .no-print { display: none; }
            body { background: white; }
            .report-container { border: none; shadow: none; margin: 0; padding: 0; width: 100%; }
          }
          body { background-color: #f8fafc; font-family: system-ui, -apple-system, sans-serif; }
        </style>
      </head>
      <body class="p-4 sm:p-8">
        <div class="max-w-4xl mx-auto no-print mb-6 flex justify-between items-center">
          <h1 class="text-slate-500 font-medium">Visualizzazione Rapportino</h1>
          <button onclick="window.print()" class="bg-indigo-600 text-white px-4 py-2 rounded-lg font-bold shadow-lg hover:bg-indigo-700 transition-colors">
            Stampa / Salva PDF
          </button>
        </div>

        <div class="report-container bg-white p-6 sm:p-10 rounded-3xl shadow-xl border border-slate-100 max-w-4xl mx-auto flex flex-col gap-8">
          <div class="flex justify-between items-start border-b border-slate-100 pb-6">
            <div class="flex flex-col gap-2">
              ${settings.logo ? `<img src="${settings.logo}" class="h-12 object-contain self-start" />` : `<h2 class="text-2xl font-black text-indigo-600 tracking-tighter">RAPPORTINI<span class="text-slate-400">PRO</span></h2>`}
              <p class="text-xs text-slate-500 uppercase font-bold tracking-widest">Documento di intervento tecnico</p>
            </div>
            <div class="text-right">
              <p class="text-xs font-bold uppercase text-slate-400">Rapportino N°</p>
              <p class="text-3xl font-black text-slate-900">#${id.toString().padStart(4, '0')}</p>
            </div>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-8">
            <div class="flex flex-col gap-1">
              <span class="text-[10px] font-bold uppercase text-slate-400 tracking-wider">Cliente</span>
              <p class="text-lg font-bold text-slate-900">${report.client_name}</p>
              <p class="text-sm text-slate-500">${report.client_address || ''}</p>
              ${report.machine_brand ? `
                <div class="mt-4 p-4 bg-slate-50 rounded-2xl border border-slate-100">
                  <span class="text-[10px] font-bold uppercase text-slate-400 block mb-1">Macchina</span>
                  <p class="text-sm font-bold text-slate-900">${report.machine_brand} ${report.machine_type || ''}</p>
                  <p class="text-xs text-slate-500">Matricola: ${report.machine_serial || '-'} - Anno: ${report.machine_year || '-'}</p>
                </div>
              ` : ''}
            </div>
            <div class="flex flex-col gap-1">
              <span class="text-[10px] font-bold uppercase text-slate-400 tracking-wider">Tecnico</span>
              <p class="text-lg font-bold text-slate-900">${report.technician_name}</p>
              ${reportTechnicians.length > 1 ? `
                <div class="flex flex-col gap-0.5 mt-1">
                  ${reportTechnicians.filter(t => t.name !== report.technician_name).map(t => `
                    <span class="text-xs text-slate-500">+ ${t.name}</span>
                  `).join('')}
                </div>
              ` : ''}
            </div>
          </div>

          <div class="flex flex-col gap-3">
            <span class="text-[10px] font-bold uppercase text-slate-400 tracking-wider">Giornate Intervento</span>
            <div class="border border-slate-100 rounded-2xl overflow-hidden">
              <table class="w-full text-left text-sm">
                <thead class="bg-slate-50 text-[10px] font-bold uppercase text-slate-400">
                  <tr>
                    <th class="px-4 py-3">Data</th>
                    <th class="px-4 py-3 text-center">Ore Viaggio</th>
                    <th class="px-4 py-3 text-center">Ore Lavoro</th>
                    <th class="px-4 py-3 text-center">Pasti</th>
                    <th class="px-4 py-3 text-center">Pernottamento</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100">
                  ${days.map(day => `
                    <tr>
                      <td class="px-4 py-3 font-medium">${day.date ? new Date(day.date).toLocaleDateString('it-IT') : '-'}</td>
                      <td class="px-4 py-3 text-center">${day.travel_hours}h</td>
                      <td class="px-4 py-3 text-center">${day.work_hours}h</td>
                      <td class="px-4 py-3 text-center">${day.meals}</td>
                      <td class="px-4 py-3 text-center">${day.overnight ? 'Sì' : 'No'}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          </div>

          <div class="flex flex-col gap-2">
            <span class="text-[10px] font-bold uppercase text-slate-400 tracking-wider">Descrizione Intervento</span>
            <p class="text-sm leading-relaxed text-slate-700 whitespace-pre-wrap bg-slate-50 p-4 rounded-2xl border border-slate-100">${report.description}</p>
          </div>

          ${items.length > 0 ? `
            <div class="flex flex-col gap-3">
              <span class="text-[10px] font-bold uppercase text-slate-400 tracking-wider">Ricambi / Articoli</span>
              <div class="border border-slate-100 rounded-2xl overflow-hidden">
                <table class="w-full text-left text-sm">
                  <thead class="bg-slate-50 text-[10px] font-bold uppercase text-slate-400">
                    <tr>
                      <th class="px-4 py-3">Codice</th>
                      <th class="px-4 py-3">Descrizione</th>
                      <th class="px-4 py-3 text-right">Quantità</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-100">
                    ${items.map(item => `
                      <tr>
                        <td class="px-4 py-3 font-mono text-xs text-indigo-600">${item.code}</td>
                        <td class="px-4 py-3">${item.description}</td>
                        <td class="px-4 py-3 text-right font-bold">${item.quantity}</td>
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </div>
            </div>
          ` : ''}

          <div class="grid grid-cols-2 gap-8 mt-4">
            <div class="flex flex-col gap-3">
              <span class="text-[10px] font-bold uppercase text-slate-400 tracking-wider">Firma Tecnico</span>
              ${report.signature_tech ? `<img src="${report.signature_tech}" class="h-24 object-contain border border-slate-100 rounded-2xl p-2 bg-slate-50" />` : '<div class="h-24 border border-dashed border-slate-200 rounded-2xl"></div>'}
            </div>
            <div class="flex flex-col gap-3">
              <span class="text-[10px] font-bold uppercase text-slate-400 tracking-wider">Firma Cliente</span>
              ${report.signature_client ? `<img src="${report.signature_client}" class="h-24 object-contain border border-slate-100 rounded-2xl p-2 bg-slate-50" />` : '<div class="h-24 border border-dashed border-slate-200 rounded-2xl"></div>'}
            </div>
          </div>

          <div class="mt-8 pt-6 border-t border-slate-100 text-center">
            <p class="text-[10px] text-slate-400 uppercase font-bold tracking-widest">Generato con Rapportini Pro</p>
          </div>
        </div>
      </body>
      </html>
    `;
    res.send(html);
  });

  // Account management
  app.post("/api/reset-data", (req, res) => {
    console.log(`[RESET] Data reset requested at ${new Date().toISOString()}`);
    try {
      db.transaction(() => {
        db.prepare("DELETE FROM report_items").run();
        db.prepare("DELETE FROM report_days").run();
        db.prepare("DELETE FROM technician_events").run();
        db.prepare("DELETE FROM reports").run();
        db.prepare("DELETE FROM appointments").run();
        db.prepare("DELETE FROM articles").run();
        db.prepare("DELETE FROM technicians").run();
        db.prepare("DELETE FROM client_machines").run();
        db.prepare("DELETE FROM clients").run();
        db.prepare("DELETE FROM settings WHERE key NOT IN ('password', 'admin_code')").run();
      })();
      res.json({ success: true });
    } catch (err) {
      console.error("Reset error:", err);
      res.status(500).json({ error: "Failed to reset data" });
    }
  });

  app.post("/api/restore", (req, res) => {
    console.log(`[RESTORE] Data restore requested at ${new Date().toISOString()}`);
    try {
      const backupData = req.body;
      
      db.transaction(() => {
        // Clear existing data
        db.prepare("DELETE FROM report_items").run();
        db.prepare("DELETE FROM report_days").run();
        db.prepare("DELETE FROM technician_events").run();
        db.prepare("DELETE FROM reports").run();
        db.prepare("DELETE FROM appointments").run();
        db.prepare("DELETE FROM articles").run();
        db.prepare("DELETE FROM technicians").run();
        db.prepare("DELETE FROM client_machines").run();
        db.prepare("DELETE FROM clients").run();
        db.prepare("DELETE FROM companies").run();
        db.prepare("DELETE FROM settings").run();

        // Restore Settings
        if (backupData.settings) {
          const insertSetting = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");
          for (const [key, value] of Object.entries(backupData.settings)) {
            insertSetting.run(key, String(value));
          }
        }

        // Restore Companies
        if (backupData.companies && Array.isArray(backupData.companies)) {
          const insertCompany = db.prepare("INSERT INTO companies (id, uuid, name, address, phone, vat, email, logo) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
          for (const c of backupData.companies) {
            insertCompany.run(c.id, c.uuid || null, c.name, c.address, c.phone, c.vat, c.email, c.logo || null);
          }
        }

        // Restore Articles
        if (backupData.articles && Array.isArray(backupData.articles)) {
          const insertArticle = db.prepare("INSERT INTO articles (id, uuid, code, description, price, stock) VALUES (?, ?, ?, ?, ?, ?)");
          for (const a of backupData.articles) {
            insertArticle.run(a.id, a.uuid || null, a.code, a.description, a.price || 0, a.stock || 0);
          }
        }

        // Restore Technicians
        if (backupData.technicians && Array.isArray(backupData.technicians)) {
          const insertTech = db.prepare("INSERT INTO technicians (id, uuid, name, specialization, phone, email, notes, code) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
          for (const t of backupData.technicians) {
            insertTech.run(t.id, t.uuid || null, t.name, t.specialization, t.phone, t.email, t.notes, t.code || null);
          }
        }

        // Restore Clients
        if (backupData.clients && Array.isArray(backupData.clients)) {
          const insertClient = db.prepare("INSERT INTO clients (id, name, address, phone, email, km) VALUES (?, ?, ?, ?, ?, ?)");
          const insertMachine = db.prepare("INSERT INTO client_machines (id, client_id, brand, type, serial_number, year) VALUES (?, ?, ?, ?, ?, ?)");
          
          for (const c of backupData.clients) {
            insertClient.run(c.id, c.name, c.address, c.phone, c.email, c.km || 0);
            if (c.machines && Array.isArray(c.machines)) {
              for (const m of c.machines) {
                insertMachine.run(m.id, c.id, m.brand, m.type, m.serial_number, m.year);
              }
            }
          }
        }

        // Restore Reports
        if (backupData.reports && Array.isArray(backupData.reports)) {
          const insertReport = db.prepare("INSERT INTO reports (id, client_id, technician_id, machine_id, company_id, description, signature_client, signature_tech, client_km, extra_km) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
          const insertDay = db.prepare("INSERT INTO report_days (id, report_id, date, travel_hours, work_hours, meals, overnight) VALUES (?, ?, ?, ?, ?, ?, ?)");
          const insertItem = db.prepare("INSERT INTO report_items (id, report_id, article_id, quantity) VALUES (?, ?, ?, ?)");
          
          for (const r of backupData.reports) {
            insertReport.run(r.id, r.client_id, r.technician_id, r.machine_id || null, r.company_id || null, r.description, r.signature_client, r.signature_tech, r.client_km || 0, r.extra_km || 0);
            
            if (r.days && Array.isArray(r.days)) {
              for (const d of r.days) {
                insertDay.run(d.id, r.id, d.date, d.travel_hours || 0, d.work_hours || 0, d.meals || 0, d.overnight ? 1 : 0);
              }
            }
            
            if (r.items && Array.isArray(r.items)) {
              for (const i of r.items) {
                insertItem.run(i.id, r.id, i.article_id, i.quantity || 1);
              }
            }
          }
        }
      })();
      res.json({ success: true });
    } catch (err: any) {
      console.error("Error restoring data:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // Storage Stats Endpoint
  app.get("/api/storage-stats", (req, res) => {
    try {
      let dbSizeBytes = 0;
      try {
        if (fs.existsSync(dbPath)) {
          dbSizeBytes = fs.statSync(dbPath).size;
        }
      } catch (e) {}

      const pageSize = (db.pragma('page_size', { simple: true }) as number) || 4096;
      const pageCount = (db.pragma('page_count', { simple: true }) as number) || 0;
      const freelistCount = (db.pragma('freelist_count', { simple: true }) as number) || 0;

      const reportsCount = (db.prepare("SELECT COUNT(*) as count FROM reports").get() as any)?.count || 0;
      const clientsCount = (db.prepare("SELECT COUNT(*) as count FROM clients").get() as any)?.count || 0;
      const techniciansCount = (db.prepare("SELECT COUNT(*) as count FROM technicians").get() as any)?.count || 0;
      const articlesCount = (db.prepare("SELECT COUNT(*) as count FROM articles").get() as any)?.count || 0;
      const companiesCount = (db.prepare("SELECT COUNT(*) as count FROM companies").get() as any)?.count || 0;
      const daysCount = (db.prepare("SELECT COUNT(*) as count FROM report_days").get() as any)?.count || 0;
      const itemsCount = (db.prepare("SELECT COUNT(*) as count FROM report_items").get() as any)?.count || 0;

      // Server disk quota and free space
      let serverDiskTotalBytes = 10 * 1024 * 1024 * 1024; // 10GB default
      let serverDiskFreeBytes = 9.8 * 1024 * 1024 * 1024;
      try {
        if (typeof (fs as any).statfsSync === 'function') {
          const stat = (fs as any).statfsSync(process.cwd());
          if (stat && stat.bsize && stat.blocks) {
            serverDiskTotalBytes = stat.bsize * stat.blocks;
            serverDiskFreeBytes = stat.bsize * stat.bfree;
          }
        }
      } catch (e) {}

      res.json({
        dbSizeBytes: dbSizeBytes || (pageCount * pageSize),
        serverDiskTotalBytes,
        serverDiskFreeBytes,
        pageSize,
        pageCount,
        freelistCount,
        counts: {
          reports: reportsCount,
          clients: clientsCount,
          technicians: techniciansCount,
          articles: articlesCount,
          companies: companiesCount,
          days: daysCount,
          items: itemsCount
        }
      });
    } catch (err: any) {
      console.error("[API] Error fetching storage stats:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // Storage Vacuum / Optimize Endpoint
  app.post("/api/storage-vacuum", (req, res) => {
    try {
      db.pragma('incremental_vacuum');
      db.exec('VACUUM');
      let newDbSizeBytes = 0;
      try {
        if (fs.existsSync(dbPath)) {
          newDbSizeBytes = fs.statSync(dbPath).size;
        }
      } catch (e) {}
      res.json({ success: true, newDbSizeBytes });
    } catch (err: any) {
      console.error("[API] Error running vacuum:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // API 404 handler
  app.use("/api", (req, res) => {
    res.status(404).json({ error: `API route not found: ${req.method} ${req.url}` });
  });

  // Global error handler
  app.use((err: any, req: any, res: any, next: any) => {
    console.error("Unhandled error:", err);
    res.status(500).json({ error: "Internal Server Error", details: err.message });
  });

  // Vite middleware for development
  console.log("[SERVER] Configuring middleware (NODE_ENV: " + process.env.NODE_ENV + ")...");
  if (process.env.NODE_ENV !== "production" && !isVercel) {
    console.log("[SERVER] Initializing Vite dev server...");
    try {
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
      console.log("[SERVER] Vite middleware attached.");
    } catch (e) {
      console.error("[SERVER] Failed to initialize Vite dev server:", e);
    }
  } else {
    console.log("[SERVER] Serving static files from dist...");
    const distPath = isVercel ? path.resolve(process.cwd(), "dist") : path.resolve(__dirname, "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.resolve(distPath, "index.html"));
    });
  }

  if (!isVercel) {
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`[SERVER] Server running on http://localhost:${PORT}`);
    });
  }

  return app;
}

const appPromise = startServer().catch(err => {
  console.error("CRITICAL: Failed to start server:", err);
  if (!isVercel) process.exit(1);
  throw err;
});

// Export for Vercel
export default async (req: any, res: any) => {
  const app = await appPromise;
  return app(req, res);
};
