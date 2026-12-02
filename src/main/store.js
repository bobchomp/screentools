'use strict';

// Tiny JSON settings store kept in %APPDATA%\Screen Tools\settings.json.
// Writes are atomic (temp file + rename) so a crash never leaves a half-written file.

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const DEFAULTS = {
  fade: true,
  // Library entries: { id, name, file, thumb, hash, addedAt }
  images: [],
  // Per-monitor memory, keyed by display id: { fit: 'fit' | 'fill', imageId }
  perDisplay: {},
  selectedDisplayId: null,
  windowBounds: null,
  // Last version whose "What's new" the user has seen.
  lastSeenVersion: null,
};

class Store {
  constructor() {
    this.file = path.join(app.getPath('userData'), 'settings.json');
    this.data = { ...DEFAULTS };
    this.existed = false;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.existed = true;
      if (raw && typeof raw === 'object') this.data = { ...DEFAULTS, ...raw };
    } catch {
      // First run or unreadable file: start from defaults.
    }
  }

  get(key) {
    return this.data[key];
  }

  set(key, value) {
    this.data[key] = value;
    this.save();
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error('Could not save settings:', err);
    }
  }
}

module.exports = { Store };
