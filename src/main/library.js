'use strict';

// Image library. Every image the user adds is copied into
// %APPDATA%\Screen Tools\images so it keeps working if the original is moved or deleted.

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { app, nativeImage } = require('electron');

const EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'];
const THUMB_WIDTH = 320;

class Library {
  constructor(store) {
    this.store = store;
    this.dir = path.join(app.getPath('userData'), 'images');
    this.thumbDir = path.join(this.dir, 'thumbs');
    fs.mkdirSync(this.thumbDir, { recursive: true });
    this.prune();
  }

  list() {
    return this.store.get('images');
  }

  get(id) {
    return this.list().find((img) => img.id === id) || null;
  }

  // Drop entries whose stored copy has gone missing (e.g. someone cleared the folder).
  prune() {
    const images = this.list().filter((img) => fs.existsSync(path.join(this.dir, img.file)));
    if (images.length !== this.list().length) this.store.set('images', images);
  }

  static isSupported(filePath) {
    return EXTENSIONS.includes(path.extname(filePath).toLowerCase());
  }

  async add(filePaths) {
    const added = [];
    const skipped = [];
    for (const src of filePaths) {
      try {
        if (!Library.isSupported(src)) {
          skipped.push({ file: path.basename(src), reason: 'Unsupported file type' });
          continue;
        }
        const buf = await fsp.readFile(src);
        const hash = crypto.createHash('sha256').update(buf).digest('hex');
        const existing = this.list().find((img) => img.hash === hash);
        if (existing) {
          added.push(existing);
          continue;
        }

        const id = crypto.randomUUID();
        const ext = path.extname(src).toLowerCase();
        const file = `${id}${ext}`;
        await fsp.writeFile(path.join(this.dir, file), buf);

        // Small PNG thumbnail where Electron can decode the format; otherwise reuse the original
        // (GIF stays as-is so the thumbnail animates too).
        let thumb = file;
        if (ext !== '.gif') {
          const img = nativeImage.createFromBuffer(buf);
          if (!img.isEmpty()) {
            const { width } = img.getSize();
            const small = width > THUMB_WIDTH ? img.resize({ width: THUMB_WIDTH, quality: 'good' }) : img;
            thumb = `thumbs/${id}.png`;
            await fsp.writeFile(path.join(this.dir, thumb), small.toPNG());
          }
        }

        const entry = {
          id,
          name: path.basename(src),
          file,
          thumb,
          hash,
          addedAt: new Date().toISOString(),
        };
        this.store.set('images', [...this.list(), entry]);
        added.push(entry);
      } catch (err) {
        skipped.push({ file: path.basename(src), reason: err.message });
      }
    }
    return { added, skipped };
  }

  rename(id, name) {
    const clean = String(name || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 120);
    if (!clean) throw new Error('Give the image a name.');
    if (!this.get(id)) throw new Error('That image is no longer in the library.');
    this.store.set('images', this.list().map((img) => (img.id === id ? { ...img, name: clean } : img)));
  }

  // New order from a list of ids; anything missing from the list keeps its place at the end.
  reorder(ids) {
    const byId = new Map(this.list().map((img) => [img.id, img]));
    const ordered = ids.filter((id) => byId.has(id)).map((id) => byId.get(id));
    const rest = this.list().filter((img) => !ids.includes(img.id));
    this.store.set('images', [...ordered, ...rest]);
  }

  sort(mode) {
    const images = [...this.list()];
    if (mode === 'name') {
      images.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    } else if (mode === 'newest') {
      images.sort((a, b) => b.addedAt.localeCompare(a.addedAt));
    } else if (mode === 'oldest') {
      images.sort((a, b) => a.addedAt.localeCompare(b.addedAt));
    } else {
      throw new Error('Unknown sort order.');
    }
    this.store.set('images', images);
  }

  async remove(id) {
    const entry = this.get(id);
    if (!entry) return;
    this.store.set('images', this.list().filter((img) => img.id !== id));
    for (const rel of new Set([entry.file, entry.thumb])) {
      await fsp.rm(path.join(this.dir, rel), { force: true }).catch(() => {});
    }
  }

  // Map a path from an st-image:// URL to a file inside the library, refusing anything outside it.
  resolve(relPath) {
    const full = path.resolve(this.dir, relPath);
    if (!full.startsWith(this.dir + path.sep)) return null;
    return full;
  }

  url(relPath) {
    return `st-image://library/${relPath.split('/').map(encodeURIComponent).join('/')}`;
  }
}

module.exports = { Library };
