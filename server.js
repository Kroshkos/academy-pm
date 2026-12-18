require('dotenv').config();
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('./db');
const { sign, authMiddleware, requireRole } = require('./auth');

const app = express();
const PORT = process.env.PORT || 3000;
const UPLOADS = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS)) fs.mkdirSync(UPLOADS, { recursive: true });

app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOADS),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname);
      cb(null, crypto.randomBytes(16).toString('hex') + ext);
    },
  }),
  limits: { fileSize: 20 * 1024 * 1024 },
});

const STAGES = ['application', 'passport', 'intermediate', 'final'];
const STAGE_LABELS = {
  application: 'Заявка', passport: 'Паспорт и смета',
  intermediate: 'Промежуточный отчёт', final: 'Итоговый отчёт',
};
const NEXT_STAGE = { application: 'passport', passport: 'intermediate', intermediate: 'final' };

// ---------- HELPERS ----------
const safeJsonParse = (s, fb) => {
  if (!s) return fb;
  try { return JSON.parse(s); } catch { return fb; }
};

const addHistory = (pid, actor, action) =>
  db.prepare('INSERT INTO history (project_id,actor_name,action,date) VALUES (?,?,?,?)')
    .run(pid, actor, action, new Date().toISOString());

const addComment = (pid, user, text, stage) =>
  db.prepare('INSERT INTO comments (project_id,author_id,author_name,role,text,stage,date) VALUES (?,?,?,?,?,?,?)')
    .run(pid, user.id, user.name, user.role, text, stage, new Date().toISOString());

const addNotification = (userId, projectId, text, type = 'info') =>
  db.prepare('INSERT INTO notifications (user_id,project_id,text,type,date) VALUES (?,?,?,?,?)')
    .run(userId, projectId, text, type, new Date().toISOString());

const notifyAdmins = (projectId, text, type = 'action') => {
  const admins = db.prepare("SELECT id FROM users WHERE role='admin'").all();
  admins.forEach(a => addNotification(a.id, projectId, text, type));
};

const getProject = (id) => db.prepare('SELECT * FROM projects WHERE id=?').get(id);

const setStageStatus = (pid, stage, status) =>
  db.prepare(`UPDATE projects SET ${stage}_status=? WHERE id=?`).run(status, pid);

const isStageAvailable = (p, stage) => {
  if (stage === 'application') return true;
  if (stage === 'passport') return p.application_status === 'approved';
  if (stage === 'intermediate') return p.passport_status === 'approved';
  if (stage === 'final') return p.intermediate_status === 'approved';
  return false;
};

function parseMilestonesText(text) {
  const out = [];
  (text || '').split('\n').forEach(line => {
    const parts = line.trim().split('|').map(s => s.trim());
    if (parts.length < 2) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(parts[1])) return;
    if (isNaN(new Date(parts[1] + 'T00:00:00Z').getTime())) return;
    out.push({ title: parts[0], date: parts[1] });
  });
  return out;
}

function syncMilestones(projectId, text) {
  const parsed = parseMilestonesText(text);
  const existing = db.prepare('SELECT title,date,status,notified_at FROM milestones WHERE project_id=?').all(projectId);
  const prevMap = new Map();
  existing.forEach(m => prevMap.set(`${m.title}|${m.date}`, { status: m.status, notified_at: m.notified_at }));

  const tx = db.transaction(() => {
    db.prepare('DELETE FROM milestones WHERE project_id=?').run(projectId);
    const ins = db.prepare('INSERT INTO milestones (project_id,title,date,status,notified_at,created_at) VALUES (?,?,?,?,?,?)');
    const now = new Date().toISOString();
    parsed.forEach(m => {
      const prev = prevMap.get(`${m.title}|${m.date}`);
      ins.run(projectId, m.title, m.date, prev?.status || 'pending', prev?.notified_at || null, now);
    });
  });
  tx();
}

function checkMilestoneNotifications() {
  const today = new Date().toISOString().slice(0, 10);
  const threeDays = new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const approaching = db.prepare(`
    SELECT m.id, m.title, m.date, m.project_id, p.title as project_title, p.leader_id
    FROM milestones m JOIN projects p ON p.id = m.project_id
    WHERE m.status = 'pending' AND m.date BETWEEN ? AND ? AND m.notified_at IS NULL
  `).all(today, threeDays);
  const upd = db.prepare('UPDATE milestones SET notified_at=? WHERE id=?');
  const now = new Date().toISOString();
  approaching.forEach(m => {
    addNotification(m.leader_id, m.project_id,
      `Приближается веха «${m.title}» (${m.date}) по проекту «${m.project_title}»`, 'warning');
    upd.run(now, m.id);
  });
}

function buildProjectFull(id) {
  const p = getProject(id);
  if (!p) return null;
  const leader = db.prepare('SELECT name FROM users WHERE id=?').get(p.leader_id);
  const a = db.prepare('SELECT * FROM applications WHERE project_id=?').get(id) || {};
  const pp = db.prepare('SELECT * FROM passports WHERE project_id=?').get(id) || {};
  const budget = db.prepare('SELECT id,item,category,amount FROM budget_items WHERE project_id=?').all(id);
  const ir = db.prepare('SELECT * FROM intermediate_reports WHERE project_id=?').get(id);
  const fr = db.prepare('SELECT * FROM final_reports WHERE project_id=?').get(id);
  const files = db.prepare('SELECT id,name,size,category,uploaded_at FROM files WHERE project_id=? ORDER BY uploaded_at DESC').all(id);
  const comments = db.prepare('SELECT id,author_name,role,text,stage,date FROM comments WHERE project_id=? ORDER BY date ASC').all(id);
  const history = db.prepare('SELECT id,actor_name,action,date FROM history WHERE project_id=? ORDER BY date ASC').all(id);
  const milestones = db.prepare('SELECT id,title,date,status FROM milestones WHERE project_id=? ORDER BY date ASC').all(id);

  return {
    id: p.id, title: p.title, description: p.description,
    leader: leader?.name || '—', leaderId: p.leader_id, createdAt: p.created_at,
    applicationStatus: p.application_status,
    passportStatus: p.passport_status,
    intermediateStatus: p.intermediate_status,
    finalStatus: p.final_status,
    application: {
      goal: a.goal || '',
      tasks: a.tasks || '',
      expectedResult: a.expected_result || '',
      duration: a.duration || '',
      budgetTotal: a.budget_total || 0,
      initiatorPosition: a.initiator_position || '',
      initiatorRankFio: a.initiator_rank_fio || '',
      strategicProject: a.strategic_project || '',
      mainIdea: a.main_idea || '',
      startDate: a.start_date || '',
      endDate: a.end_date || '',
      curator: a.curator || '',
      leaderInfo: a.leader_info || '',
      participants: safeJsonParse(a.participants, []),
      risks: a.risks || '',
      prospects: a.prospects || '',
      additionalInfo: a.additional_info || '',
    },
    passport: {
      objective: pp.objective || '', tasks: pp.tasks || '',
      startDate: pp.start_date || '', endDate: pp.end_date || '',
      team: pp.team || '', milestones: pp.milestones || '',
      shortName: pp.short_name || '',
      description: pp.description || '',
      expectedResults: pp.expected_results || '',
      budgetTotal: pp.budget_total || 0,
      curator: pp.curator || '',
      leaderInfo: pp.leader_info || '',
      leaderPosition: pp.leader_position || '',
      leaderRank: pp.leader_rank || '',
      leaderFio: pp.leader_fio || '',
      scientificConsultant: pp.scientific_consultant || '',
      adminInfo: pp.admin_info || '',
      targetIndicators: safeJsonParse(pp.target_indicators, []),
      workingGroup: safeJsonParse(pp.working_group, []),
      estimate: safeJsonParse(pp.estimate, []),
    },
    budget: budget.map(b => ({ id: b.id, item: b.item, category: b.category, amount: b.amount })),
    intermediateReport: ir ? {
      period: ir.period, completedWork: ir.completed_work,
      deviations: ir.deviations, nextSteps: ir.next_steps,
      tasksReport: safeJsonParse(ir.tasks_report, []),
      indicatorsReport: safeJsonParse(ir.indicators_report, []),
    } : null,
    finalReport: fr ? {
      summary: fr.summary, results: fr.results,
      budgetSpent: fr.budget_spent, conclusions: fr.conclusions,
      tasksReport: safeJsonParse(fr.tasks_report, []),
      indicatorsReport: safeJsonParse(fr.indicators_report, []),
      budgetReport: safeJsonParse(fr.budget_report, []),
    } : null,
    files: files.map(f => ({ id: f.id, name: f.name, size: f.size, category: f.category, uploadedAt: f.uploaded_at })),
    comments: comments.map(c => ({ id: c.id, author: c.author_name, role: c.role, text: c.text, stage: c.stage, date: c.date })),
    history: history.map(h => ({ id: h.id, actor: h.actor_name, action: h.action, date: h.date })),
    milestones: milestones.map(m => ({ id: m.id, title: m.title, date: m.date, status: m.status })),
  };
}

// ---------- AUTH ----------
app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE username=?').get(username);
  if (!user || !bcrypt.compareSync(password, user.password_hash))
    return res.status(401).json({ error: 'Неверный логин или пароль' });
  const token = sign(user);
  res.cookie('token', token, { httpOnly: true, sameSite: 'lax', maxAge: 7*24*3600*1000 });
  res.json({ id: user.id, username: user.username, name: user.name, role: user.role });
});

app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('token');
  res.json({ ok: true });
});

app.get('/api/auth/me', authMiddleware, (req, res) => res.json(req.user));

// ---------- NOTIFICATIONS ----------
app.get('/api/notifications', authMiddleware, (req, res) => {
  checkMilestoneNotifications();
  const rows = db.prepare(
    'SELECT id,project_id,text,type,is_read,date FROM notifications WHERE user_id=? ORDER BY date DESC LIMIT 50'
  ).all(req.user.id);
  const unread = db.prepare(
    'SELECT COUNT(*) c FROM notifications WHERE user_id=? AND is_read=0'
  ).get(req.user.id).c;
  res.json({
    items: rows.map(r => ({
      id: r.id, projectId: r.project_id, text: r.text,
      type: r.type, read: !!r.is_read, date: r.date,
    })),
    unread,
  });
});

app.post('/api/notifications/:id/read', authMiddleware, (req, res) => {
  db.prepare('UPDATE notifications SET is_read=1 WHERE id=? AND user_id=?')
    .run(Number(req.params.id), req.user.id);
  res.json({ ok: true });
});

app.post('/api/notifications/read-all', authMiddleware, (req, res) => {
  db.prepare('UPDATE notifications SET is_read=1 WHERE user_id=? AND is_read=0').run(req.user.id);
  res.json({ ok: true });
});

// ---------- PROJECTS ----------
app.get('/api/projects', authMiddleware, (req, res) => {
  const { q } = req.query;
  let sql = 'SELECT id FROM projects WHERE 1=1';
  const params = [];
  if (req.user.role !== 'admin') {
    sql += ' AND leader_id=?';
    params.push(req.user.id);
  }
  if (q && q.trim()) {
    sql += ' AND (title LIKE ? OR description LIKE ?)';
    params.push(`%${q.trim()}%`, `%${q.trim()}%`);
  }
  sql += ' ORDER BY created_at DESC';
  const rows = db.prepare(sql).all(...params);
  res.json(rows.map(r => buildProjectFull(r.id)));
});

function overallCategory(p) {
  if (p.application_status === 'rejected') return 'rejected';
  if (p.final_status === 'approved') return 'completed';
  const arr = [p.application_status, p.passport_status, p.intermediate_status, p.final_status];
  if (arr.includes('submitted')) return 'on_review';
  if (arr.includes('returned')) return 'returned';
  if (p.application_status === 'draft') return 'draft';
  return 'in_progress';
}

app.get('/api/stats', authMiddleware, (req, res) => {
  let sql = 'SELECT * FROM projects WHERE 1=1';
  const params = [];
  if (req.user.role !== 'admin') {
    sql += ' AND leader_id=?';
    params.push(req.user.id);
  }
  const projects = db.prepare(sql).all(...params);
  const cats = projects.map(overallCategory);
  res.json({
    total: projects.length,
    draft: cats.filter(c => c === 'draft').length,
    on_review: cats.filter(c => c === 'on_review').length,
    returned: cats.filter(c => c === 'returned').length,
    in_progress: cats.filter(c => c === 'in_progress').length,
    completed: cats.filter(c => c === 'completed').length,
    rejected: cats.filter(c => c === 'rejected').length,
  });
});

app.get('/api/milestones/upcoming', authMiddleware, (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const thirtyDays = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  let sql = `SELECT m.id, m.project_id, m.title, m.date, p.title as project_title
             FROM milestones m JOIN projects p ON p.id = m.project_id
             WHERE m.status = 'pending' AND m.date BETWEEN ? AND ?`;
  const params = [today, thirtyDays];
  if (req.user.role !== 'admin') {
    sql += ' AND p.leader_id=?';
    params.push(req.user.id);
  }
  sql += ' ORDER BY m.date ASC';
  const rows = db.prepare(sql).all(...params);
  res.json(rows.map(m => ({
    id: m.id, projectId: m.project_id, projectTitle: m.project_title,
    title: m.title, date: m.date,
  })));
});

app.post('/api/projects', authMiddleware, requireRole('leader'), (req, res) => {
  const { title, description } = req.body;
  if (!title?.trim()) return res.status(400).json({ error: 'Введите название' });
  const now = new Date().toISOString();
  const pid = db.prepare(
    'INSERT INTO projects (title,description,leader_id,created_at,application_status) VALUES (?,?,?,?,?)'
  ).run(title.trim(), description || '', req.user.id, now, 'draft').lastInsertRowid;
  db.prepare('INSERT INTO applications (project_id) VALUES (?)').run(pid);
  db.prepare('INSERT INTO passports (project_id) VALUES (?)').run(pid);
  addHistory(pid, req.user.name, 'Создана заявка');
  res.json(buildProjectFull(pid));
});

app.get('/api/projects/:id', authMiddleware, (req, res) => {
  const id = Number(req.params.id);
  const p = getProject(id);
  if (!p) return res.status(404).json({ error: 'Проект не найден' });
  if (req.user.role !== 'admin' && p.leader_id !== req.user.id)
    return res.status(403).json({ error: 'Нет доступа' });
  res.json(buildProjectFull(id));
});

// ---------- СОХРАНЕНИЕ ДАННЫХ ЭТАПОВ ----------
app.put('/api/projects/:id/data/:stage', authMiddleware, requireRole('leader'), (req, res) => {
  const id = Number(req.params.id);
  const stage = req.params.stage;
  const p = getProject(id);
  if (!p) return res.status(404).json({ error: 'Проект не найден' });
  if (p.leader_id !== req.user.id) return res.status(403).json({ error: 'Это не ваш проект' });
  if (!STAGES.includes(stage)) return res.status(400).json({ error: 'Неизвестный этап' });
  if (!isStageAvailable(p, stage)) return res.status(400).json({ error: 'Предыдущий этап не утверждён' });
  const cur = p[`${stage}_status`];
  if (!['draft','editing','returned','not_started'].includes(cur))
    return res.status(400).json({ error: 'Этап нельзя редактировать' });

  const d = req.body;
  if (stage === 'application') {
    // Наименование проекта можно уточнить прямо из формы заявки
    if (typeof d.title === 'string' && d.title.trim() && d.title.trim() !== p.title) {
      db.prepare('UPDATE projects SET title=? WHERE id=?').run(d.title.trim(), id);
    }
    db.prepare(`UPDATE applications SET
      goal=?, tasks=?, expected_result=?, duration=?, budget_total=?,
      initiator_position=?, initiator_rank_fio=?, strategic_project=?, main_idea=?,
      start_date=?, end_date=?, curator=?, leader_info=?, participants=?,
      risks=?, prospects=?, additional_info=?
      WHERE project_id=?`)
      .run(
        d.goal || '', d.tasks || '', d.expectedResult || '', d.duration || '', Number(d.budgetTotal) || 0,
        d.initiatorPosition || '', d.initiatorRankFio || '', d.strategicProject || '', d.mainIdea || '',
        d.startDate || '', d.endDate || '', d.curator || '', d.leaderInfo || '',
        JSON.stringify(d.participants || []),
        d.risks || '', d.prospects || '', d.additionalInfo || '',
        id
      );
    addHistory(id, req.user.name, 'Сохранена заявка');
  } else if (stage === 'passport') {
    const existingPassport = db.prepare('SELECT milestones FROM passports WHERE project_id=?').get(id);
    const milestonesValue = ('milestones' in d) ? (d.milestones || '') : (existingPassport?.milestones || '');
    db.prepare(`UPDATE passports SET
      objective=?, tasks=?, start_date=?, end_date=?, team=?, milestones=?,
      short_name=?, description=?, expected_results=?, budget_total=?,
      curator=?, leader_info=?, leader_position=?, leader_rank=?, leader_fio=?,
      scientific_consultant=?, admin_info=?,
      target_indicators=?, working_group=?, estimate=?
      WHERE project_id=?`)
      .run(
        d.objective || '', d.tasks || '', d.startDate || '', d.endDate || '', d.team || '', milestonesValue,
        d.shortName || '', d.description || '', d.expectedResults || '', Number(d.budgetTotal) || 0,
        d.curator || '', d.leaderInfo || '', d.leaderPosition || '', d.leaderRank || '', d.leaderFio || '',
        d.scientificConsultant || '', d.adminInfo || '',
        JSON.stringify(d.targetIndicators || []),
        JSON.stringify(d.workingGroup || []),
        JSON.stringify(d.estimate || []),
        id
      );
    if ('budget' in d && Array.isArray(d.budget)) {
      db.prepare('DELETE FROM budget_items WHERE project_id=?').run(id);
      const ins = db.prepare('INSERT INTO budget_items (project_id,item,category,amount) VALUES (?,?,?,?)');
      d.budget.forEach(b => {
        if ((b.item || '').trim() || Number(b.amount))
          ins.run(id, b.item || '', b.category || '', Number(b.amount) || 0);
      });
    }
    if ('milestones' in d) syncMilestones(id, milestonesValue);
    addHistory(id, req.user.name, 'Сохранены паспорт и смета');
  } else if (stage === 'intermediate') {
    db.prepare(`INSERT INTO intermediate_reports (project_id,period,completed_work,deviations,next_steps,tasks_report,indicators_report)
                VALUES (?,?,?,?,?,?,?)
                ON CONFLICT(project_id) DO UPDATE SET
                  period=excluded.period, completed_work=excluded.completed_work,
                  deviations=excluded.deviations, next_steps=excluded.next_steps,
                  tasks_report=excluded.tasks_report, indicators_report=excluded.indicators_report`)
      .run(
        id, d.period || '', d.completedWork || '', d.deviations || '', d.nextSteps || '',
        JSON.stringify(d.tasksReport || []), JSON.stringify(d.indicatorsReport || [])
      );
    addHistory(id, req.user.name, 'Сохранён промежуточный отчёт');
  } else if (stage === 'final') {
    db.prepare(`INSERT INTO final_reports (project_id,summary,results,budget_spent,conclusions,tasks_report,indicators_report,budget_report)
                VALUES (?,?,?,?,?,?,?,?)
                ON CONFLICT(project_id) DO UPDATE SET
                  summary=excluded.summary, results=excluded.results,
                  budget_spent=excluded.budget_spent, conclusions=excluded.conclusions,
                  tasks_report=excluded.tasks_report, indicators_report=excluded.indicators_report,
                  budget_report=excluded.budget_report`)
      .run(
        id, d.summary || '', d.results || '', Number(d.budgetSpent) || 0, d.conclusions || '',
        JSON.stringify(d.tasksReport || []), JSON.stringify(d.indicatorsReport || []),
        JSON.stringify(d.budgetReport || [])
      );
    addHistory(id, req.user.name, 'Сохранён итоговый отчёт');
  }
  res.json(buildProjectFull(id));
});

// ---------- ДЕЙСТВИЯ ЭТАПОВ ----------
app.post('/api/projects/:id/stage/:stage/:action', authMiddleware, (req, res) => {
  const id = Number(req.params.id);
  const stage = req.params.stage;
  const action = req.params.action;
  const p = getProject(id);
  if (!p) return res.status(404).json({ error: 'Проект не найден' });
  if (!STAGES.includes(stage)) return res.status(400).json({ error: 'Неизвестный этап' });

  if (['start','submit'].includes(action)) {
    if (req.user.role !== 'leader') return res.status(403).json({ error: 'Только руководитель' });
    if (p.leader_id !== req.user.id) return res.status(403).json({ error: 'Это не ваш проект' });
  } else {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Только администратор' });
  }

  const cur = p[`${stage}_status`];

  if (action === 'start') {
    if (!['not_started','returned'].includes(cur)) return res.status(400).json({ error: 'Нельзя начать' });
    if (!isStageAvailable(p, stage)) return res.status(400).json({ error: 'Предыдущий этап не утверждён' });
    setStageStatus(id, stage, 'editing');
    addHistory(id, req.user.name, `Начато заполнение: ${STAGE_LABELS[stage]}`);
  } else if (action === 'submit') {
    if (!['draft','editing','returned'].includes(cur)) return res.status(400).json({ error: 'Нельзя подать' });
    if (stage === 'application') {
      const a = db.prepare('SELECT goal FROM applications WHERE project_id=?').get(id);
      if (!a?.goal?.trim()) return res.status(400).json({ error: 'Заполните цель проекта' });
    }
    setStageStatus(id, stage, 'submitted');
    addHistory(id, req.user.name, `${STAGE_LABELS[stage]} подан(а) на утверждение`);
    notifyAdmins(id, `${req.user.name} подал(а) на проверку: ${STAGE_LABELS[stage]} — «${p.title}»`, 'action');
  } else if (action === 'approve') {
    if (cur !== 'submitted') return res.status(400).json({ error: 'Этап не на проверке' });
    setStageStatus(id, stage, 'approved');
    addHistory(id, req.user.name, `${STAGE_LABELS[stage]} утверждён(а)`);
    addNotification(p.leader_id, id, `Этап «${STAGE_LABELS[stage]}» утверждён — «${p.title}»`, 'success');
    const next = NEXT_STAGE[stage];
    if (next) {
      setStageStatus(id, next, 'editing');
      addHistory(id, req.user.name, `Открыт этап: ${STAGE_LABELS[next]}`);
    } else {
      addHistory(id, req.user.name, 'Проект закрыт');
    }
  } else if (action === 'return') {
    if (cur !== 'submitted') return res.status(400).json({ error: 'Этап не на проверке' });
    const comment = (req.body.comment || '').trim();
    if (!comment) return res.status(400).json({ error: 'Требуется комментарий' });
    setStageStatus(id, stage, 'returned');
    addComment(id, req.user, comment, stage);
    addHistory(id, req.user.name, `${STAGE_LABELS[stage]} отправлен(а) на доработку`);
    addNotification(p.leader_id, id,
      `Этап «${STAGE_LABELS[stage]}» возвращён на доработку — «${p.title}». Комментарий: ${comment}`, 'warning');
  } else if (action === 'reject') {
    if (stage !== 'application') return res.status(400).json({ error: 'Отклонить можно только заявку' });
    if (cur !== 'submitted') return res.status(400).json({ error: 'Заявка не на проверке' });
    const comment = (req.body.comment || '').trim();
    if (!comment) return res.status(400).json({ error: 'Требуется комментарий' });
    setStageStatus(id, stage, 'rejected');
    addComment(id, req.user, comment, stage);
    addHistory(id, req.user.name, 'Заявка отклонена');
    addNotification(p.leader_id, id, `Заявка отклонена — «${p.title}». Комментарий: ${comment}`, 'danger');
  } else {
    return res.status(400).json({ error: 'Неизвестное действие' });
  }
  res.json(buildProjectFull(id));
});

// ---------- ВЕХИ ----------
app.post('/api/projects/:id/milestones/:mid/status', authMiddleware, (req, res) => {
  const id = Number(req.params.id);
  const mid = Number(req.params.mid);
  const p = getProject(id);
  if (!p) return res.status(404).json({ error: 'Проект не найден' });
  if (req.user.role !== 'admin' && p.leader_id !== req.user.id)
    return res.status(403).json({ error: 'Нет доступа' });
  const ms = db.prepare('SELECT * FROM milestones WHERE id=? AND project_id=?').get(mid, id);
  if (!ms) return res.status(404).json({ error: 'Веха не найдена' });
  const status = req.body.status === 'done' ? 'done' : 'pending';
  db.prepare('UPDATE milestones SET status=? WHERE id=?').run(status, mid);
  addHistory(id, req.user.name, `Веха «${ms.title}»: ${status === 'done' ? 'выполнена' : 'возобновлена'}`);
  res.json(buildProjectFull(id));
});

// ---------- ФАЙЛЫ ----------
app.post('/api/projects/:id/files', authMiddleware, requireRole('leader'), upload.single('file'), (req, res) => {
  const id = Number(req.params.id);
  const p = getProject(id);
  if (!p) return res.status(404).json({ error: 'Проект не найден' });
  if (p.leader_id !== req.user.id) return res.status(403).json({ error: 'Это не ваш проект' });
  if (!req.file) return res.status(400).json({ error: 'Файл не загружен' });
  const category = req.body.category || 'Прочее';
  const now = new Date().toISOString();
  db.prepare('INSERT INTO files (project_id,name,storage_name,size,category,uploaded_at) VALUES (?,?,?,?,?,?)')
    .run(id, req.file.originalname, req.file.filename, req.file.size, category, now);
  addHistory(id, req.user.name, `Загружен файл: ${req.file.originalname}`);
  res.json(buildProjectFull(id));
});

app.get('/api/files/:fileId', authMiddleware, (req, res) => {
  const f = db.prepare('SELECT * FROM files WHERE id=?').get(Number(req.params.fileId));
  if (!f) return res.status(404).json({ error: 'Файл не найден' });
  const p = getProject(f.project_id);
  if (req.user.role !== 'admin' && p.leader_id !== req.user.id)
    return res.status(403).json({ error: 'Нет доступа' });
  const filePath = path.join(UPLOADS, f.storage_name);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Файл отсутствует' });
  res.download(filePath, f.name);
});

app.delete('/api/projects/:id/files/:fileId', authMiddleware, requireRole('leader'), (req, res) => {
  const id = Number(req.params.id);
  const p = getProject(id);
  if (!p) return res.status(404).json({ error: 'Проект не найден' });
  if (p.leader_id !== req.user.id) return res.status(403).json({ error: 'Это не ваш проект' });
  const f = db.prepare('SELECT * FROM files WHERE id=? AND project_id=?').get(Number(req.params.fileId), id);
  if (!f) return res.status(404).json({ error: 'Файл не найден' });
  const filePath = path.join(UPLOADS, f.storage_name);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  db.prepare('DELETE FROM files WHERE id=?').run(f.id);
  addHistory(id, req.user.name, `Удалён файл: ${f.name}`);
  res.json(buildProjectFull(id));
});

// SPA fallback
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => console.log(`🚀 Сервер запущен: http://localhost:${PORT}`));