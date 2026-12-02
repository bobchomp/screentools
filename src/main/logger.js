'use strict';

// Plain-text log in %APPDATA%\Screen Tools\logs, one file per day, kept for a week.
// Everything the main process prints (console.log / warn / error) also lands here,
// so "Copy diagnostics" can include what happened recently.

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const KEEP_DAYS = 7;

let dir = null;

function stamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function fileFor(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return path.join(dir, `screen-tools-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.log`);
}

function format(arg) {
  if (arg instanceof Error) return arg.stack || arg.message;
  if (typeof arg === 'string') return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function write(level, args) {
  if (!dir) return;
  const line = `${stamp()} [${level}] ${args.map(format).join(' ')}\n`;
  try {
    fs.appendFileSync(fileFor(), line);
  } catch {
    // Never let logging break the app.
  }
}

function prune() {
  try {
    const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (name.endsWith('.log') && fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { force: true });
    }
  } catch {}
}

function init() {
  dir = path.join(app.getPath('userData'), 'logs');
  fs.mkdirSync(dir, { recursive: true });
  prune();
  for (const [method, level] of [['log', 'info'], ['info', 'info'], ['warn', 'warn'], ['error', 'error']]) {
    const original = console[method].bind(console);
    console[method] = (...args) => {
      write(level, args);
      original(...args);
    };
  }
  process.on('uncaughtException', (err) => write('error', ['Uncaught exception:', err]));
  process.on('unhandledRejection', (err) => write('error', ['Unhandled rejection:', err]));
}

// The most recent `maxLines` lines across today's and earlier files.
function recent(maxLines = 300) {
  if (!dir) return '';
  try {
    const files = fs
      .readdirSync(dir)
      .filter((n) => n.endsWith('.log'))
      .sort()
      .reverse();
    let lines = [];
    for (const name of files) {
      const content = fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean);
      lines = content.concat(lines);
      if (lines.length >= maxLines) break;
    }
    return lines.slice(-maxLines).join('\n');
  } catch (err) {
    return `(Could not read logs: ${err.message})`;
  }
}

module.exports = {
  init,
  recent,
  dir: () => dir,
  info: (...args) => console.log(...args),
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args),
};
