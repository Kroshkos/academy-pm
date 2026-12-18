const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const path = require('path');

const db = new Database(path.join(__dirname, 'data.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('leader','admin'))
);

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT DEFAULT '',
  leader_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  application_status  TEXT NOT NULL DEFAULT 'draft',
  passport_status     TEXT NOT NULL DEFAULT 'not_started',
  intermediate_status TEXT NOT NULL DEFAULT 'not_started',
  final_status        TEXT NOT NULL DEFAULT 'not_started'
);

CREATE TABLE IF NOT EXISTS applications (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  goal TEXT DEFAULT '',
  tasks TEXT DEFAULT '',
  expected_result TEXT DEFAULT '',
  duration TEXT DEFAULT '',
  budget_total REAL DEFAULT 0,
  initiator_position TEXT DEFAULT '',
  initiator_rank_fio TEXT DEFAULT '',
  strategic_project TEXT DEFAULT '',
  main_idea TEXT DEFAULT '',
  start_date TEXT DEFAULT '',
  end_date TEXT DEFAULT '',
  curator TEXT DEFAULT '',
  leader_info TEXT DEFAULT '',
  participants TEXT DEFAULT '[]',
  risks TEXT DEFAULT '',
  prospects TEXT DEFAULT '',
  additional_info TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS passports (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  objective TEXT DEFAULT '',
  tasks TEXT DEFAULT '',
  start_date TEXT DEFAULT '',
  end_date TEXT DEFAULT '',
  team TEXT DEFAULT '',
  milestones TEXT DEFAULT '',
  short_name TEXT DEFAULT '',
  description TEXT DEFAULT '',
  expected_results TEXT DEFAULT '',
  budget_total REAL DEFAULT 0,
  curator TEXT DEFAULT '',
  leader_info TEXT DEFAULT '',
  leader_position TEXT DEFAULT '',
  leader_rank TEXT DEFAULT '',
  leader_fio TEXT DEFAULT '',
  scientific_consultant TEXT DEFAULT '',
  admin_info TEXT DEFAULT '',
  target_indicators TEXT DEFAULT '[]',
  working_group TEXT DEFAULT '[]',
  estimate TEXT DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS budget_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item TEXT DEFAULT '',
  category TEXT DEFAULT '',
  amount REAL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS intermediate_reports (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  period TEXT DEFAULT '',
  completed_work TEXT DEFAULT '',
  deviations TEXT DEFAULT '',
  next_steps TEXT DEFAULT '',
  tasks_report TEXT DEFAULT '[]',
  indicators_report TEXT DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS final_reports (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  summary TEXT DEFAULT '',
  results TEXT DEFAULT '',
  budget_spent REAL DEFAULT 0,
  conclusions TEXT DEFAULT '',
  tasks_report TEXT DEFAULT '[]',
  indicators_report TEXT DEFAULT '[]',
  budget_report TEXT DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  storage_name TEXT NOT NULL,
  size INTEGER NOT NULL,
  category TEXT DEFAULT 'Прочее',
  uploaded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  author_id INTEGER NOT NULL REFERENCES users(id),
  author_name TEXT NOT NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  stage TEXT NOT NULL,
  date TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  actor_name TEXT NOT NULL,
  action TEXT NOT NULL,
  date TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  type TEXT DEFAULT 'info',
  is_read INTEGER NOT NULL DEFAULT 0,
  date TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read);

CREATE TABLE IF NOT EXISTS milestones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  notified_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_milestones_project ON milestones(project_id, date);
`);

// ---------- MIGRATION (для существующих БД) ----------
function migrate() {
  const cols = [
    // applications — поля по образцу заявки
    "ALTER TABLE applications ADD COLUMN initiator_position TEXT DEFAULT ''",
    "ALTER TABLE applications ADD COLUMN initiator_rank_fio TEXT DEFAULT ''",
    "ALTER TABLE applications ADD COLUMN strategic_project TEXT DEFAULT ''",
    "ALTER TABLE applications ADD COLUMN main_idea TEXT DEFAULT ''",
    "ALTER TABLE applications ADD COLUMN start_date TEXT DEFAULT ''",
    "ALTER TABLE applications ADD COLUMN end_date TEXT DEFAULT ''",
    "ALTER TABLE applications ADD COLUMN curator TEXT DEFAULT ''",
    "ALTER TABLE applications ADD COLUMN leader_info TEXT DEFAULT ''",
    "ALTER TABLE applications ADD COLUMN participants TEXT DEFAULT '[]'",
    "ALTER TABLE applications ADD COLUMN risks TEXT DEFAULT ''",
    "ALTER TABLE applications ADD COLUMN prospects TEXT DEFAULT ''",
    "ALTER TABLE applications ADD COLUMN additional_info TEXT DEFAULT ''",
    // passports — поля по образцу паспорта
    "ALTER TABLE passports ADD COLUMN short_name TEXT DEFAULT ''",
    "ALTER TABLE passports ADD COLUMN description TEXT DEFAULT ''",
    "ALTER TABLE passports ADD COLUMN expected_results TEXT DEFAULT ''",
    "ALTER TABLE passports ADD COLUMN budget_total REAL DEFAULT 0",
    "ALTER TABLE passports ADD COLUMN curator TEXT DEFAULT ''",
    "ALTER TABLE passports ADD COLUMN leader_info TEXT DEFAULT ''",
    "ALTER TABLE passports ADD COLUMN leader_position TEXT DEFAULT ''",
    "ALTER TABLE passports ADD COLUMN leader_rank TEXT DEFAULT ''",
    "ALTER TABLE passports ADD COLUMN leader_fio TEXT DEFAULT ''",
    "ALTER TABLE passports ADD COLUMN scientific_consultant TEXT DEFAULT ''",
    "ALTER TABLE passports ADD COLUMN admin_info TEXT DEFAULT ''",
    "ALTER TABLE passports ADD COLUMN target_indicators TEXT DEFAULT '[]'",
    "ALTER TABLE passports ADD COLUMN working_group TEXT DEFAULT '[]'",
    "ALTER TABLE passports ADD COLUMN estimate TEXT DEFAULT '[]'",
    // reports
    "ALTER TABLE final_reports ADD COLUMN tasks_report TEXT DEFAULT '[]'",
    "ALTER TABLE final_reports ADD COLUMN indicators_report TEXT DEFAULT '[]'",
    "ALTER TABLE final_reports ADD COLUMN budget_report TEXT DEFAULT '[]'",
    "ALTER TABLE intermediate_reports ADD COLUMN tasks_report TEXT DEFAULT '[]'",
    "ALTER TABLE intermediate_reports ADD COLUMN indicators_report TEXT DEFAULT '[]'",
  ];
  cols.forEach(sql => { try { db.exec(sql); } catch (e) { /* уже существует */ } });
}
migrate();

// ---------- SEED ----------
function syncSeedMilestones(projectId, text) {
  const parsed = [];
  (text || '').split('\n').forEach(line => {
    const parts = line.trim().split('|').map(s => s.trim());
    if (parts.length < 2 || !/^\d{4}-\d{2}-\d{2}$/.test(parts[1])) return;
    parsed.push({ title: parts[0], date: parts[1] });
  });
  const ins = db.prepare('INSERT INTO milestones (project_id,title,date,status,created_at) VALUES (?,?,?,?,?)');
  const now = new Date().toISOString();
  parsed.forEach(m => ins.run(projectId, m.title, m.date, 'pending', now));
}

const userCount = db.prepare('SELECT COUNT(*) c FROM users').get().c;
if (userCount === 0) {
  const ins = db.prepare('INSERT INTO users (username,password_hash,name,role) VALUES (?,?,?,?)');
  ins.run('leader', bcrypt.hashSync('leader123', 10), 'Иванов И.И.', 'leader');
  ins.run('admin',  bcrypt.hashSync('admin123',  10), 'Петрова А.А.', 'admin');

  const now = new Date().toISOString();
  const leaderId = 1, adminId = 2;

  // Проект 1 — заявка утверждена, паспорт заполняется
  let pId = db.prepare(`INSERT INTO projects (title,description,leader_id,created_at,application_status,passport_status) VALUES (?,?,?,?,?,?)`)
    .run('Цифровая платформа управления научными исследованиями',
         'Единая платформа для подачи заявок, ведения проектов и отчётности.',
         leaderId, now, 'approved', 'editing').lastInsertRowid;
  db.prepare(`INSERT INTO applications (project_id,goal,expected_result,budget_total,initiator_position,initiator_rank_fio,strategic_project,main_idea,start_date,end_date,curator,leader_info,risks,prospects,additional_info)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(pId,
         'Автоматизировать процессы управления проектной деятельностью.',
         'Снижение трудозатрат на 40%.', 4500000,
         'Начальник НИО (медико-биологических исследований) НИЦ',
         'полковник медицинской службы ГЛУШАКОВ Руслан Иванович',
         'Трансляционные исследования',
         'Единая платформа для подачи заявок, ведения проектов и отчётности.',
         '2025-02-01', '2026-02-01',
         'полковник медицинской службы ГОЛОВКО Константин Петрович, начальник НИЦ',
         'полковник медицинской службы ГЛУШАКОВ Руслан Иванович, начальник НИО (медико-биологических исследований) НИЦ',
         'Низкая.',
         'Расширение на другие подразделения академии.',
         '—');
  db.prepare(`INSERT INTO passports (project_id) VALUES (?)`).run(pId);
  db.prepare(`INSERT INTO comments (project_id,author_id,author_name,role,text,stage,date) VALUES (?,?,?,?,?,?,?)`)
    .run(pId, adminId, 'Петрова А.А.', 'admin', 'Заявка одобрена. Заполните паспорт и смету.', 'application', now);
  db.prepare(`INSERT INTO history (project_id,actor_name,action,date) VALUES (?,?,?,?)`).run(pId, 'Иванов И.И.', 'Создана заявка', now);
  db.prepare(`INSERT INTO history (project_id,actor_name,action,date) VALUES (?,?,?,?)`).run(pId, 'Петрова А.А.', 'Заявка утверждена', now);

  // Проект 2 — заявка на проверке
  pId = db.prepare(`INSERT INTO projects (title,description,leader_id,created_at,application_status) VALUES (?,?,?,?,?)`)
    .run('Центр компетенций по искусственному интеллекту',
         'Формирование центра компетенций по ИИ.',
         leaderId, now, 'submitted').lastInsertRowid;
  db.prepare(`INSERT INTO applications (project_id,goal,expected_result,budget_total,initiator_position,initiator_rank_fio,strategic_project,main_idea,start_date,end_date,curator,leader_info,risks,prospects,additional_info)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(pId,
         'Создать центр компетенций по ИИ.',
         'Центр, выпускающий 200 специалистов в год.', 12000000,
         'Начальник НИО (медико-биологических исследований) НИЦ',
         'полковник медицинской службы ГЛУШАКОВ Руслан Иванович',
         'Трансляционные исследования',
         'Формирование центра компетенций по искусственному интеллекту.',
         '2025-03-01', '2027-03-01',
         'полковник медицинской службы ГОЛОВКО Константин Петрович, начальник НИЦ',
         'полковник медицинской службы ГЛУШАКОВ Руслан Иванович, начальник НИО (медико-биологических исследований) НИЦ',
         'Средняя — нехватка преподавателей.',
         'Расширение на смежные направления.',
         'Партнёры: ИТ-компании региона.');
  db.prepare(`INSERT INTO passports (project_id) VALUES (?)`).run(pId);
  db.prepare(`INSERT INTO history (project_id,actor_name,action,date) VALUES (?,?,?,?)`).run(pId, 'Иванов И.И.', 'Заявка подана на рассмотрение', now);

  // Проект 3 — паспорт утверждён, есть вехи, промежуточный отчёт в работе
  pId = db.prepare(`INSERT INTO projects (title,description,leader_id,created_at,application_status,passport_status,intermediate_status) VALUES (?,?,?,?,?,?,?)`)
    .run('Модернизация лаборатории аддитивных технологий',
         'Обновление оборудования и ПО лаборатории.',
         leaderId, now, 'approved', 'approved', 'editing').lastInsertRowid;
  db.prepare(`INSERT INTO applications (project_id,goal,expected_result,budget_total,initiator_position,initiator_rank_fio,strategic_project,main_idea,start_date,end_date,curator,leader_info,risks,prospects,additional_info)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(pId,
         'Модернизировать лабораторию.',
         'Современная лаборатория.', 8000000,
         'Начальник НИО (медико-биологических исследований) НИЦ',
         'полковник медицинской службы ГЛУШАКОВ Руслан Иванович',
         'Трансляционные исследования',
         'Обновление оборудования и ПО лаборатории аддитивных технологий.',
         '2025-10-01', '2026-08-01',
         'полковник медицинской службы ГОЛОВКО Константин Петрович, начальник НИЦ',
         'полковник медицинской службы ГЛУШАКОВ Руслан Иванович, начальник НИО (медико-биологических исследований) НИЦ',
         'Низкая.',
         'Тиражирование опыта.', '—');
  const milestonesText = 'Закупка оборудования | 2025-12-01\nМонтаж и запуск | 2026-03-01\nОбучение персонала | 2026-04-15';
  db.prepare(`INSERT INTO passports (project_id,objective,tasks,start_date,end_date,team,milestones) VALUES (?,?,?,?,?,?,?)`)
    .run(pId, 'Модернизация', 'Закупка и монтаж.', '2025-10-01', '2026-08-01',
         'Иванов И.И. (руководитель)\nКузнецов Д.В. (инженер)', milestonesText);
  db.prepare(`INSERT INTO history (project_id,actor_name,action,date) VALUES (?,?,?,?)`).run(pId, 'Иванов И.И.', 'Создана заявка', now);
  db.prepare(`INSERT INTO history (project_id,actor_name,action,date) VALUES (?,?,?,?)`).run(pId, 'Петрова А.А.', 'Паспорт и смета утверждены', now);
  syncSeedMilestones(pId, milestonesText);

  console.log('✅ Созданы демо-пользователи и проекты');
  console.log('   leader / leader123   (руководитель)');
  console.log('   admin  / admin123    (администратор)');
}

module.exports = db;