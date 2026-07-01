require('dotenv').config();

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const cron = require('node-cron');
const nodemailer = require('nodemailer');

const app = express();

const PORT = process.env.PORT || 5000;
const APP_TIMEZONE = process.env.APP_TIMEZONE || 'Asia/Kolkata';
const DATA_DIR = path.join(__dirname, 'data');
const TASKS_FILE = path.join(DATA_DIR, 'tasks.json');
const MAX_EMAIL_ATTEMPTS = Number(process.env.MAX_EMAIL_ATTEMPTS || 3);

const allowedOrigins = (process.env.FRONTEND_URLS || 'https://chrono-plannerf.vercel.app,http://localhost:3000,http://localhost:5173')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    return callback(new Error(`Origin ${origin} is not allowed by CORS`));
  },
}));
app.use(express.json());

const transporter = nodemailer.createTransport({
  service: process.env.EMAIL_SERVICE || 'gmail',
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

function ensureDataFile() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  if (!fs.existsSync(TASKS_FILE)) {
    fs.writeFileSync(TASKS_FILE, '[]\n');
  }
}

function readTasks() {
  ensureDataFile();

  try {
    return JSON.parse(fs.readFileSync(TASKS_FILE, 'utf8'));
  } catch (error) {
    console.error('Failed to read tasks file:', error);
    return [];
  }
}

function writeTasks(tasks) {
  ensureDataFile();
  fs.writeFileSync(TASKS_FILE, `${JSON.stringify(tasks, null, 2)}\n`);
}

function getNowParts() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: APP_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());

  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));

  return {
    date: `${values.year}-${values.month}-${values.day}`,
    time: `${values.hour}:${values.minute}`,
  };
}

function addOneDay(date) {
  const next = new Date(`${date}T00:00:00.000Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

function normalizeTime(time) {
  if (typeof time !== 'string') {
    return null;
  }

  const match = time.trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return match ? `${match[1]}:${match[2]}` : null;
}

function normalizeDate(date, time) {
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
    return date.trim();
  }

  const now = getNowParts();
  if (time && `${now.date}T${time}` <= `${now.date}T${now.time}`) {
    return addOneDay(now.date);
  }

  return now.date;
}

function isEmail(value) {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function serializeTask(task) {
  return {
    ...task,
    status: getTaskStatus(task),
  };
}

function getTaskStatus(task) {
  if (task.completed) {
    return 'completed';
  }

  const now = getNowParts();
  if (`${task.date}T${task.time}` <= `${now.date}T${now.time}`) {
    return 'overdue';
  }

  return 'upcoming';
}

function validateTaskPayload(body) {
  const title = (body.title || body.message || body.task || '').trim();
  const description = (body.description || body.desc || '').trim();
  const email = (body.email || '').trim().toLowerCase();
  const time = normalizeTime(body.time);
  const date = normalizeDate(body.date || body.deadlineDate, time);

  if (!title) {
    return { error: 'Task title or message is required.' };
  }

  if (!isEmail(email)) {
    return { error: 'A valid email address is required.' };
  }

  if (!time) {
    return { error: 'Time must be in HH:mm 24-hour format.' };
  }

  return {
    task: {
      id: crypto.randomUUID(),
      title,
      message: title,
      description,
      email,
      date,
      time,
      completed: false,
      notification: {
        status: 'pending',
        attempts: 0,
        lastError: null,
        sentAt: null,
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  };
}

async function sendReminder(task) {
  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
    throw new Error('Email credentials are not configured.');
  }

  await transporter.sendMail({
    from: `"Chrono Planner" <${process.env.EMAIL_USER}>`,
    to: task.email,
    subject: `Reminder: ${task.title}`,
    text: [
      'Hello,',
      '',
      `This is your Chrono Planner reminder for: ${task.title}`,
      task.description ? `Details: ${task.description}` : null,
      `Scheduled time: ${task.date} ${task.time} (${APP_TIMEZONE})`,
      '',
      'Stay on track.',
    ].filter(Boolean).join('\n'),
  });
}

async function processDueTasks() {
  const tasks = readTasks();
  let changed = false;

  for (const task of tasks) {
    const due = getTaskStatus(task) === 'overdue';
    const notification = task.notification || {};
    const canSend = notification.status !== 'sent'
      && (notification.attempts || 0) < MAX_EMAIL_ATTEMPTS
      && !task.completed;

    if (!due || !canSend) {
      continue;
    }

    task.notification = {
      status: 'sending',
      attempts: (notification.attempts || 0) + 1,
      lastError: null,
      sentAt: notification.sentAt || null,
    };
    task.updatedAt = new Date().toISOString();
    changed = true;
    writeTasks(tasks);

    try {
      await sendReminder(task);
      task.notification.status = 'sent';
      task.notification.sentAt = new Date().toISOString();
      console.log(`Reminder sent to ${task.email} for "${task.title}"`);
    } catch (error) {
      task.notification.status = 'failed';
      task.notification.lastError = error.message;
      console.error(`Reminder failed for task ${task.id}:`, error.message);
    }

    task.updatedAt = new Date().toISOString();
    changed = true;
  }

  if (changed) {
    writeTasks(tasks);
  }
}

function createTask(req, res) {
  const result = validateTaskPayload(req.body || {});

  if (result.error) {
    return res.status(400).json({ success: false, error: result.error });
  }

  const tasks = readTasks();
  tasks.unshift(result.task);
  writeTasks(tasks);

  return res.status(201).json({
    success: true,
    message: 'Task scheduled successfully.',
    task: serializeTask(result.task),
    schedule: serializeTask(result.task),
  });
}

app.get('/', (req, res) => {
  res.json({
    success: true,
    message: 'Chrono Planner backend is running.',
    timezone: APP_TIMEZONE,
    endpoints: {
      status: '/api/status',
      tasks: '/api/tasks',
      legacySchedule: 'POST /',
    },
  });
});

// Compatibility route for the currently deployed frontend.
app.post('/', createTask);

app.get('/api/status', (req, res) => {
  const tasks = readTasks();

  res.json({
    success: true,
    message: 'Chrono Planner backend is running.',
    timezone: APP_TIMEZONE,
    tasks: tasks.length,
    emailConfigured: Boolean(process.env.EMAIL_USER && process.env.EMAIL_PASS),
  });
});

app.get('/api/tasks', (req, res) => {
  const email = typeof req.query.email === 'string' ? req.query.email.trim().toLowerCase() : null;
  const status = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : null;

  const tasks = readTasks()
    .filter((task) => !email || task.email === email)
    .map(serializeTask)
    .filter((task) => !status || task.status === status);

  res.json({ success: true, tasks });
});

app.post('/api/tasks', createTask);
app.post('/api/schedule', createTask);

app.patch('/api/tasks/:id', (req, res) => {
  const tasks = readTasks();
  const task = tasks.find((item) => item.id === req.params.id);

  if (!task) {
    return res.status(404).json({ success: false, error: 'Task not found.' });
  }

  if (typeof req.body.title === 'string') {
    task.title = req.body.title.trim() || task.title;
    task.message = task.title;
  }

  if (typeof req.body.description === 'string' || typeof req.body.desc === 'string') {
    task.description = (req.body.description || req.body.desc || '').trim();
  }

  if (typeof req.body.email === 'string') {
    if (!isEmail(req.body.email)) {
      return res.status(400).json({ success: false, error: 'A valid email address is required.' });
    }
    task.email = req.body.email.trim().toLowerCase();
  }

  if (typeof req.body.time === 'string') {
    const time = normalizeTime(req.body.time);
    if (!time) {
      return res.status(400).json({ success: false, error: 'Time must be in HH:mm 24-hour format.' });
    }
    task.time = time;
    task.notification = { status: 'pending', attempts: 0, lastError: null, sentAt: null };
  }

  if (typeof req.body.date === 'string') {
    task.date = normalizeDate(req.body.date, task.time);
    task.notification = { status: 'pending', attempts: 0, lastError: null, sentAt: null };
  }

  if (typeof req.body.completed === 'boolean') {
    task.completed = req.body.completed;
  }

  if (typeof req.body.status === 'string') {
    task.completed = req.body.status === 'completed';
  }

  task.updatedAt = new Date().toISOString();
  writeTasks(tasks);

  return res.json({ success: true, task: serializeTask(task) });
});

app.delete('/api/tasks/:id', (req, res) => {
  const tasks = readTasks();
  const nextTasks = tasks.filter((task) => task.id !== req.params.id);

  if (nextTasks.length === tasks.length) {
    return res.status(404).json({ success: false, error: 'Task not found.' });
  }

  writeTasks(nextTasks);
  return res.json({ success: true, message: 'Task deleted.' });
});

app.use((error, req, res, next) => {
  console.error(error);
  res.status(500).json({ success: false, error: 'Internal server error.' });
});

cron.schedule('* * * * *', () => {
  processDueTasks().catch((error) => {
    console.error('Task notifier crashed:', error);
  });
}, {
  timezone: APP_TIMEZONE,
});

app.listen(PORT, () => {
  ensureDataFile();
  console.log(`Chrono Planner backend running on port ${PORT}`);
  console.log(`Scheduler timezone: ${APP_TIMEZONE}`);
});
