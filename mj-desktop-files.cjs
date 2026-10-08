const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.json', '.csv', '.tsv', '.log', '.xml', '.yaml', '.yml',
  '.js', '.jsx', '.ts', '.tsx', '.css', '.scss', '.html', '.py', '.java',
  '.c', '.h', '.cpp', '.hpp', '.cs', '.go', '.rs', '.sql', '.ps1', '.bat',
]);
const MAX_TEXT_BYTES = 250_000;
const MAX_SEARCH_ENTRIES = 2_500;
const MAX_SEARCH_RESULTS = 100;

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function existingAncestor(candidate) {
  let current = candidate;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return current;
}

function createDesktopFileService({ roots, defaultRoot, shell, confirm, recordAudit, pushUndo }) {
  const normalizedRoots = Object.fromEntries(Object.entries(roots)
    .filter(([, value]) => typeof value === 'string' && value)
    .map(([name, value]) => [name.toLowerCase(), path.resolve(value)]));
  const allowedRoots = [...new Set(Object.values(normalizedRoots))];
  const baseRoot = path.resolve(defaultRoot || normalizedRoots.documents || allowedRoots[0]);

  function resolveSafe(input, { mustExist = true } = {}) {
    const raw = String(input || '').trim();
    if (!raw || raw.length > 1024 || raw.includes('\0')) throw new Error('A valid local path is required.');
    if (raw.startsWith('\\\\')) throw new Error('Network paths are not allowed.');

    let candidate;
    if (path.isAbsolute(raw)) {
      candidate = path.resolve(raw);
    } else {
      const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean);
      const namedRoot = normalizedRoots[String(parts[0] || '').toLowerCase()];
      candidate = path.resolve(namedRoot || baseRoot, ...(namedRoot ? parts.slice(1) : parts));
    }

    const containingRoot = allowedRoots.find(root => isInside(root, candidate));
    if (!containingRoot) throw new Error('Access is limited to Desktop, Documents, Downloads, Pictures, Music, and Videos.');
    const ancestor = existingAncestor(candidate);
    if (!ancestor) throw new Error('The path could not be verified.');
    const realAncestor = fs.realpathSync.native(ancestor);
    const realRoot = fs.realpathSync.native(containingRoot);
    if (!isInside(realRoot, realAncestor)) throw new Error('Symbolic-link paths outside approved folders are not allowed.');
    if (mustExist && !fs.existsSync(candidate)) throw new Error('The requested path does not exist.');
    return candidate;
  }

  function displayPath(value) {
    for (const [name, root] of Object.entries(normalizedRoots)) {
      if (isInside(root, value)) {
        const relative = path.relative(root, value);
        return relative ? `${name[0].toUpperCase()}${name.slice(1)}\\${relative}` : `${name[0].toUpperCase()}${name.slice(1)}`;
      }
    }
    return path.basename(value);
  }

  function requireTextFile(filePath) {
    const extension = path.extname(filePath).toLowerCase();
    if (!TEXT_EXTENSIONS.has(extension)) throw new Error('Only text, document-source, and code files are supported.');
  }

  function list(pathInput = 'Documents') {
    const directory = resolveSafe(pathInput);
    const stat = fs.statSync(directory);
    if (!stat.isDirectory()) throw new Error('The requested path is not a folder.');
    const entries = fs.readdirSync(directory, { withFileTypes: true }).slice(0, 200).map(entry => {
      const target = path.join(directory, entry.name);
      const info = fs.statSync(target);
      return {
        name: entry.name,
        type: entry.isDirectory() ? 'folder' : 'file',
        size: entry.isFile() ? info.size : null,
        modified: info.mtime.toISOString(),
        path: displayPath(target),
      };
    });
    recordAudit('list_files', { path: displayPath(directory), count: entries.length });
    return { ok: true, message: JSON.stringify(entries) };
  }

  function search(pathInput = 'Documents', query = '', extension = '') {
    const directory = resolveSafe(pathInput);
    if (!fs.statSync(directory).isDirectory()) throw new Error('The requested path is not a folder.');
    const needle = String(query || '').trim().toLowerCase();
    const wantedExtension = String(extension || '').trim().toLowerCase().replace(/^([^\.])/, '.$1');
    if (!needle && !wantedExtension) throw new Error('Provide a file name, keyword, or extension to search for.');
    const queue = [{ directory, depth: 0 }];
    const results = [];
    let inspected = 0;
    while (queue.length && inspected < MAX_SEARCH_ENTRIES && results.length < MAX_SEARCH_RESULTS) {
      const current = queue.shift();
      let entries = [];
      try { entries = fs.readdirSync(current.directory, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (++inspected > MAX_SEARCH_ENTRIES) break;
        const target = path.join(current.directory, entry.name);
        if (entry.isDirectory() && current.depth < 5) queue.push({ directory: target, depth: current.depth + 1 });
        if (!entry.isFile()) continue;
        const nameMatches = !needle || entry.name.toLowerCase().includes(needle);
        const extensionMatches = !wantedExtension || path.extname(entry.name).toLowerCase() === wantedExtension;
        if (nameMatches && extensionMatches) {
          const stat = fs.statSync(target);
          results.push({ name: entry.name, path: displayPath(target), size: stat.size, modified: stat.mtime.toISOString() });
          if (results.length >= MAX_SEARCH_RESULTS) break;
        }
      }
    }
    recordAudit('search_files', { path: displayPath(directory), query: needle, extension: wantedExtension, count: results.length });
    return { ok: true, message: JSON.stringify({ results, inspected, truncated: inspected >= MAX_SEARCH_ENTRIES }) };
  }

  function recent(pathInput = 'Documents', limit = 20) {
    const directory = resolveSafe(pathInput);
    const queue = [{ directory, depth: 0 }];
    const files = [];
    let inspected = 0;
    while (queue.length && inspected < MAX_SEARCH_ENTRIES) {
      const current = queue.shift();
      let entries = [];
      try { entries = fs.readdirSync(current.directory, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (++inspected > MAX_SEARCH_ENTRIES) break;
        const target = path.join(current.directory, entry.name);
        if (entry.isDirectory() && current.depth < 3) queue.push({ directory: target, depth: current.depth + 1 });
        else if (entry.isFile()) {
          const stat = fs.statSync(target);
          files.push({ name: entry.name, path: displayPath(target), size: stat.size, modified: stat.mtime.toISOString() });
        }
      }
    }
    files.sort((a, b) => b.modified.localeCompare(a.modified));
    const selected = files.slice(0, Math.max(1, Math.min(50, Number(limit) || 20)));
    recordAudit('recent_files', { path: displayPath(directory), count: selected.length });
    return { ok: true, message: JSON.stringify(selected) };
  }

  function stat(pathInput) {
    const target = resolveSafe(pathInput);
    const info = fs.statSync(target);
    const result = {
      path: displayPath(target),
      type: info.isDirectory() ? 'folder' : info.isFile() ? 'file' : 'other',
      size: info.isFile() ? info.size : null,
      created: info.birthtime.toISOString(),
      modified: info.mtime.toISOString(),
      extension: info.isFile() ? path.extname(target).toLowerCase() : '',
    };
    recordAudit('stat_path', { path: result.path });
    return { ok: true, message: JSON.stringify(result) };
  }

  function read(pathInput) {
    const target = resolveSafe(pathInput);
    requireTextFile(target);
    const info = fs.statSync(target);
    if (!info.isFile()) throw new Error('The requested path is not a file.');
    if (info.size > MAX_TEXT_BYTES) throw new Error('The file is too large to read safely.');
    const content = fs.readFileSync(target, 'utf8');
    recordAudit('read_file', { path: displayPath(target), characters: content.length });
    return { ok: true, message: content };
  }

  async function write(pathInput, content, overwrite = false) {
    const target = resolveSafe(pathInput, { mustExist: false });
    requireTextFile(target);
    const text = String(content ?? '');
    if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) throw new Error('The requested file content is too large.');
    const existed = fs.existsSync(target);
    if (existed && !overwrite) throw new Error('The file already exists. Set overwrite to true after the user requests replacement.');
    if (existed && fs.statSync(target).size > MAX_TEXT_BYTES) throw new Error('This existing file is too large to replace safely.');
    const allowed = await confirm({
      title: existed ? 'Allow MJ to replace this file?' : 'Allow MJ to create this file?',
      detail: `${displayPath(target)}\n\n${text.length} text characters`,
      action: existed ? 'Replace file' : 'Create file',
    });
    if (!allowed) throw new Error('The user cancelled the file operation.');
    const previous = existed && fs.statSync(target).size <= MAX_TEXT_BYTES ? fs.readFileSync(target) : null;
    const temporary = `${target}.mj-${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(temporary, text, 'utf8');
    try {
      fs.copyFileSync(temporary, target);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
    pushUndo(async () => {
      if (previous) fs.writeFileSync(target, previous);
      else if (fs.existsSync(target)) fs.unlinkSync(target);
    });
    recordAudit('write_file', { path: displayPath(target), overwrite: existed, characters: text.length });
    return { ok: true, message: `${existed ? 'Updated' : 'Created'} ${displayPath(target)}.` };
  }

  async function transfer(action, sourceInput, destinationInput, overwrite = false) {
    const source = resolveSafe(sourceInput);
    const destination = resolveSafe(destinationInput, { mustExist: false });
    if (!fs.statSync(source).isFile()) throw new Error('Only individual files are supported.');
    if (fs.existsSync(destination)) throw new Error('The destination already exists. Choose a new name so no file is overwritten.');
    const verb = action === 'copy' ? 'Copy' : action === 'rename' ? 'Rename' : 'Move';
    const allowed = await confirm({
      title: `Allow MJ to ${verb.toLowerCase()} this file?`,
      detail: `${displayPath(source)}\n→ ${displayPath(destination)}`,
      action: `${verb} file`,
    });
    if (!allowed) throw new Error('The user cancelled the file operation.');
    fs.copyFileSync(source, destination);
    if (action !== 'copy') fs.unlinkSync(source);
    pushUndo(async () => {
      if (action === 'copy') {
        if (fs.existsSync(destination)) fs.unlinkSync(destination);
      } else if (fs.existsSync(destination) && !fs.existsSync(source)) {
        fs.copyFileSync(destination, source);
        fs.unlinkSync(destination);
      }
    });
    recordAudit(`${action}_file`, { source: displayPath(source), destination: displayPath(destination) });
    const completed = action === 'copy' ? 'Copied' : action === 'rename' ? 'Renamed' : 'Moved';
    return { ok: true, message: `${completed} ${displayPath(source)} to ${displayPath(destination)}.` };
  }

  async function remove(pathInput) {
    const target = resolveSafe(pathInput);
    const allowed = await confirm({
      title: 'Move this item to the Recycle Bin?',
      detail: displayPath(target),
      action: 'Move to Recycle Bin',
    });
    if (!allowed) throw new Error('The user cancelled deletion.');
    await shell.trashItem(target);
    recordAudit('delete_file', { path: displayPath(target), recycleBin: true });
    return { ok: true, message: `Moved ${displayPath(target)} to the Recycle Bin.` };
  }

  async function open(pathInput) {
    const target = resolveSafe(pathInput);
    const error = await shell.openPath(target);
    if (error) throw new Error(error);
    recordAudit('open_path', { path: displayPath(target) });
    return { ok: true, message: `Opened ${displayPath(target)}.` };
  }

  return {
    list,
    search,
    recent,
    stat,
    read,
    write,
    copy: (source, destination, overwrite) => transfer('copy', source, destination, overwrite),
    move: (source, destination, overwrite) => transfer('move', source, destination, overwrite),
    rename: (source, destination, overwrite) => transfer('rename', source, destination, overwrite),
    remove,
    open,
    resolveSafe,
  };
}

module.exports = { createDesktopFileService, TEXT_EXTENSIONS };
